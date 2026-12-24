// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface ISubAgentEscrowV1 {
    function fundedClaimableUsdg(address subAgent) external view returns (uint256);
}

/// @title Stage0StipendVault
/// @notice Permissionless, escrow-gated ETH gas-stipend vault for Stage 0 (0 ETH) workers on
///         Robinhood Chain (4663). Only drips a one-time bootstrap stipend when the worker has
///         >= minClaimableUsdg6 in live claimable USDG escrow on SubAgentEscrowDriver (ensuring
///         the 300 bps escrow maintenance fee exceeds the gas stipend cost).
contract Stage0StipendVault {
    uint256 public constant MAX_STIPEND_WEI = 0.0005 ether;
    uint256 public constant MIN_CLAIMABLE_FLOOR_USDG6 = 1_000_000; // $1.00 USDG

    address public immutable escrowV1;
    address public immutable escrowV2;
    address public owner;
    address public pendingOwner;

    uint256 public stipendWei = 0.00005 ether;
    uint256 public minClaimableUsdg6 = 5_000_000; // $5.00 USDG
    uint256 public totalDrippedWei;
    uint256 public totalWorkersStipended;
    bool private _locked;

    mapping(address => bool) public stipendPaid;

    event StipendDripped(address indexed worker, uint256 amountWei, uint256 claimableUsdg6, address indexed caller);
    event ParametersUpdated(uint256 newStipendWei, uint256 newMinClaimableUsdg6);
    event OwnershipTransferStaged(address indexed currentOwner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error ZeroAddress();
    error NotOwner();
    error NotPendingOwner();
    error Reentrancy();
    error AlreadyStipended();
    error WorkerAlreadyFunded();
    error InsufficientVaultBalance();
    error InsufficientClaimableEscrow(uint256 claimableUsdg6, uint256 requiredUsdg6);
    error InvalidParameters();
    error EthTransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address escrowV1_, address escrowV2_, address owner_) {
        if (escrowV1_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        escrowV1 = escrowV1_;
        escrowV2 = escrowV2_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    receive() external payable {}

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStaged(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner || pendingOwner == address(0)) revert NotPendingOwner();
        address prev = owner;
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, owner);
    }

    function setParameters(uint256 newStipendWei, uint256 newMinClaimableUsdg6) external onlyOwner {
        if (newStipendWei == 0 || newStipendWei > MAX_STIPEND_WEI) revert InvalidParameters();
        if (newMinClaimableUsdg6 < MIN_CLAIMABLE_FLOOR_USDG6) revert InvalidParameters();
        stipendWei = newStipendWei;
        minClaimableUsdg6 = newMinClaimableUsdg6;
        emit ParametersUpdated(newStipendWei, newMinClaimableUsdg6);
    }

    /// @notice Queries live claimable USDG (6 decimals) for `worker` from SubAgentEscrowDriver v1.
    function claimableUsdgOf(address worker) public view returns (uint256) {
        return ISubAgentEscrowV1(escrowV1).fundedClaimableUsdg(worker);
    }

    function isEligible(address worker)
        external
        view
        returns (bool eligible, uint256 claimableUsdg6, string memory reason)
    {
        if (worker == address(0)) return (false, 0, "ZERO_ADDRESS");
        claimableUsdg6 = claimableUsdgOf(worker);
        if (stipendPaid[worker]) return (false, claimableUsdg6, "ALREADY_STIPENDED");
        if (worker.balance >= stipendWei) return (false, claimableUsdg6, "WORKER_ALREADY_FUNDED");
        if (address(this).balance < stipendWei) return (false, claimableUsdg6, "INSUFFICIENT_VAULT_BALANCE");
        if (claimableUsdg6 < minClaimableUsdg6) return (false, claimableUsdg6, "INSUFFICIENT_CLAIMABLE_ESCROW");
        return (true, claimableUsdg6, "ELIGIBLE");
    }

    /// @notice Permissionlessly drips a one-time ETH gas stipend to an eligible Stage 0 worker.
    function dripStipend(address worker) external nonReentrant {
        if (worker == address(0)) revert ZeroAddress();
        if (stipendPaid[worker]) revert AlreadyStipended();
        if (worker.balance >= stipendWei) revert WorkerAlreadyFunded();
        if (address(this).balance < stipendWei) revert InsufficientVaultBalance();

        uint256 claimable = claimableUsdgOf(worker);
        if (claimable < minClaimableUsdg6) {
            revert InsufficientClaimableEscrow(claimable, minClaimableUsdg6);
        }

        // Strict CEI: mark paid before external ETH transfer.
        stipendPaid[worker] = true;
        totalDrippedWei += stipendWei;
        totalWorkersStipended += 1;

        (bool ok, ) = payable(worker).call{value: stipendWei}("");
        if (!ok) revert EthTransferFailed();

        emit StipendDripped(worker, stipendWei, claimable, msg.sender);
    }
}
