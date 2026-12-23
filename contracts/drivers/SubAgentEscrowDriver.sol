// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";
import "../interfaces/IERC8004Registry.sol";
import "../interfaces/IMaintenanceFee.sol";

/// @title SubAgentEscrowDriver
/// @notice ERC-7579-style Sub-Agent Escrowed Delegation Driver requiring ERC-8004 identity
///         verification, scoped spend caps, session expiry, pull-over-push claims, and
///         atomic 300 bps (3%) maintenance fee remittance to OSTreasuryRouter on USDG payouts.
contract SubAgentEscrowDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("SUBAGENT_ESCROW_V1");

    uint8 public constant ACTION_OPEN_ESCROW = 1;
    uint8 public constant ACTION_CREDIT = 2;
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    struct Escrow {
        uint256 cap;
        uint256 credited;
        uint64 expiry;
        bool active;
    }

    address public immutable kernel;
    IERC8004Registry public immutable identityRegistry;
    address public immutable usdg;
    address public immutable osTreasury;
    uint16 public override maxAllocationBps;

    uint256 public totalEscrowed;
    uint256 public totalFeesRemittedUsdg;
    bool private _locked;

    mapping(address => Escrow) public escrows;
    mapping(address => uint256) public claimable;
    mapping(address => uint256) public fundedClaimableUsdg;

    event EscrowOpened(address indexed subAgent, uint256 agentId, uint256 cap, uint64 expiry);
    event EscrowCredited(address indexed subAgent, uint256 amount, uint256 newClaimable);
    event EscrowClaimed(address indexed subAgent, uint256 amount);
    event EscrowUsdgFunded(address indexed payer, address indexed subAgent, uint256 usdgAmount);
    event EscrowUsdgPaid(address indexed subAgent, uint256 grossUsdg, uint256 feeUsdg, uint256 netUsdg);
    event MaintenanceFeeRemitted(address indexed account, uint256 feeUsdg, uint256 profitOrPayoutUsdg);
    event EmergencyUnwound(uint256 remainingClaimable);

    error NotKernel();
    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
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

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(
        address kernel_,
        address identityRegistry_,
        address usdg_,
        address osTreasury_,
        uint16 maxAllocationBps_
    ) {
        if (kernel_ == address(0) || identityRegistry_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        kernel = kernel_;
        identityRegistry = IERC8004Registry(identityRegistry_);
        usdg = usdg_;
        osTreasury = osTreasury_;
        maxAllocationBps = maxAllocationBps_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() external view override returns (uint256) {
        return totalEscrowed;
    }

    /// @notice Escrows canonical USDG task payout for an active ERC-8004 sub-agent.
    function fundEscrowUsdg(address subAgent, uint256 usdgAmount) external nonReentrant {
        if (usdgAmount == 0) revert ZeroAmount();
        uint256 agentId = identityRegistry.agentIdOf(subAgent);
        if (agentId == 0 || !identityRegistry.isActive(agentId)) {
            revert UnregisteredSubAgent(subAgent);
        }

        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), usdgAmount)) revert TransferFailed();
        uint256 received = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;
        if (received != usdgAmount) revert TransferFailed();

        fundedClaimableUsdg[subAgent] += usdgAmount;
        emit EscrowUsdgFunded(msg.sender, subAgent, usdgAmount);
    }

    /// @notice Pull-over-push USDG claim: atomically remits 3% to OSTreasuryRouter and sends 97% to msg.sender.
    function claimUsdg() external nonReentrant returns (uint256 netPayout, uint256 fee) {
        uint256 payout = fundedClaimableUsdg[msg.sender];
        if (payout == 0) revert NothingToClaim(msg.sender);
        fundedClaimableUsdg[msg.sender] = 0;

        fee = (payout * MAINTENANCE_FEE_BPS) / BPS_DENOM;
        netPayout = payout - fee;

        _remitMaintenanceFee(msg.sender, fee, payout);
        if (netPayout > 0) {
            if (!IERC20Settlement(usdg).transfer(msg.sender, netPayout)) revert TransferFailed();
        }
        emit EscrowUsdgPaid(msg.sender, payout, fee, netPayout);
    }

    /// @notice Direct single-tx USDG payout settlement: remits 3% to OSTreasuryRouter and 97% to recipient.
    function releasePayoutUsdg(address recipient, uint256 usdgAmount) external nonReentrant returns (uint256 netPayout, uint256 fee) {
        if (usdgAmount == 0) revert ZeroAmount();
        uint256 agentId = identityRegistry.agentIdOf(recipient);
        if (agentId == 0 || !identityRegistry.isActive(agentId)) {
            revert UnregisteredSubAgent(recipient);
        }

        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), usdgAmount)) revert TransferFailed();
        uint256 received = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;
        if (received != usdgAmount) revert TransferFailed();

        fee = (usdgAmount * MAINTENANCE_FEE_BPS) / BPS_DENOM;
        netPayout = usdgAmount - fee;

        _remitMaintenanceFee(recipient, fee, usdgAmount);
        if (netPayout > 0) {
            if (!IERC20Settlement(usdg).transfer(recipient, netPayout)) revert TransferFailed();
        }
        emit EscrowUsdgPaid(recipient, usdgAmount, fee, netPayout);
    }

    function _remitMaintenanceFee(address account, uint256 fee, uint256 profitOrPayout) internal {
        if (fee == 0) return;
        if (!IERC20Settlement(usdg).approve(osTreasury, fee)) revert TransferFailed();
        IOSTreasuryRemitter(osTreasury).depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
        IERC20Settlement(usdg).approve(osTreasury, 0);
        totalFeesRemittedUsdg += fee;
        emit MaintenanceFeeRemitted(account, fee, profitOrPayout);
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
