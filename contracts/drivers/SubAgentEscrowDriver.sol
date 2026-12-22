// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";
import "../interfaces/IERC8004Registry.sol";

/// @title SubAgentEscrowDriver
/// @notice ERC-7579-style Sub-Agent Escrowed Delegation Driver requiring ERC-8004 identity
///         verification, scoped spend caps, session expiry, and pull-over-push claims.
contract SubAgentEscrowDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("SUBAGENT_ESCROW_V1");

    uint8 public constant ACTION_OPEN_ESCROW = 1;
    uint8 public constant ACTION_CREDIT = 2;

    struct Escrow {
        uint256 cap;
        uint256 credited;
        uint64 expiry;
        bool active;
    }

    address public immutable kernel;
    IERC8004Registry public immutable identityRegistry;
    uint16 public override maxAllocationBps;

    uint256 public totalEscrowed;
    mapping(address => Escrow) public escrows;
    mapping(address => uint256) public claimable;

    event EscrowOpened(address indexed subAgent, uint256 agentId, uint256 cap, uint64 expiry);
    event EscrowCredited(address indexed subAgent, uint256 amount, uint256 newClaimable);
    event EscrowClaimed(address indexed subAgent, uint256 amount);
    event EmergencyUnwound(uint256 remainingClaimable);

    error NotKernel();
    error UnregisteredSubAgent(address subAgent);
    error InactiveEscrow(address subAgent);
    error EscrowExpired(address subAgent, uint64 expiry);
    error CapExceeded(address subAgent, uint256 requested, uint256 remaining);
    error NothingToClaim(address subAgent);
    error InvalidAction(uint8 action);

    modifier onlyKernel() {
        if (msg.sender != kernel) revert NotKernel();
        _;
    }

    constructor(address kernel_, address identityRegistry_, uint16 maxAllocationBps_) {
        kernel = kernel_;
        identityRegistry = IERC8004Registry(identityRegistry_);
        maxAllocationBps = maxAllocationBps_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() external view override returns (uint256) {
        return totalEscrowed;
    }

    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        uint8 action = abi.decode(payload, (uint8));
        if (action == ACTION_OPEN_ESCROW) {
            (, address subAgent, uint256 cap, uint64 expiry) =
                abi.decode(payload, (uint8, address, uint256, uint64));
            uint256 agentId = identityRegistry.agentIdOf(subAgent);
            if (agentId == 0 || !identityRegistry.isActive(agentId)) {
                revert UnregisteredSubAgent(subAgent);
            }
            escrows[subAgent] = Escrow({cap: cap, credited: 0, expiry: expiry, active: true});
            emit EscrowOpened(subAgent, agentId, cap, expiry);
            return abi.encode(agentId, cap, expiry);
        } else if (action == ACTION_CREDIT) {
            (, address subAgent, uint256 amount) = abi.decode(payload, (uint8, address, uint256));
            Escrow storage e = escrows[subAgent];
            if (!e.active) revert InactiveEscrow(subAgent);
            if (block.timestamp > e.expiry) revert EscrowExpired(subAgent, e.expiry);
            uint256 remaining = e.cap - e.credited;
            if (amount > remaining) revert CapExceeded(subAgent, amount, remaining);
            e.credited += amount;
            claimable[subAgent] += amount;
            totalEscrowed += amount;
            emit EscrowCredited(subAgent, amount, claimable[subAgent]);
            return abi.encode(claimable[subAgent]);
        }
        revert InvalidAction(action);
    }

    /// @notice Pull-over-push settlement: sub-agents withdraw their own claimable credit.
    function claim() external returns (uint256 amount) {
        amount = claimable[msg.sender];
        if (amount == 0) revert NothingToClaim(msg.sender);
        claimable[msg.sender] = 0;
        totalEscrowed -= amount;
        emit EscrowClaimed(msg.sender, amount);
    }

    function emergencyUnwind() external override onlyKernel {
        emit EmergencyUnwound(totalEscrowed);
    }
}
