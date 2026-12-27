// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";
import "../interfaces/IMaintenanceFee.sol";
import "../interfaces/IPrincipalKernelFactory.sol";

/// @title MorphoYieldDriver
/// @notice ERC-7579-style Capital Driver for idle USDG yield in ERC-4626 Morpho vaults (steakUSDGv2).
///         Enforces 100% direct Principal custody of vault shares and atomically remits 300 bps (3%)
///         of realized USDG yield to OSTreasuryRouter (0% on principal or losses).
contract MorphoYieldDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("MORPHO_YIELD_V1");
    uint8 public constant ACTION_DEPOSIT = 1;
    uint8 public constant ACTION_WITHDRAW = 2;
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    address public immutable kernel;
    address public immutable vault;
    address public immutable usdg;
    address public immutable osTreasury;
    address public primaryFactory;
    address public fallbackFactory;
    uint16 public override maxAllocationBps;
    uint256 public maxSingleDepositUsd18;
    uint256 public depositedUsd18;
    uint256 public totalFeesRemittedUsdg;
    bool public paused;
    bool private _locked;

    mapping(address => uint256) public principalDeposited;
    mapping(address => uint256) public sharesTracked;

    event KernelFactoriesUpdated(address indexed primaryFactory, address indexed fallbackFactory);
    event YieldDeposited(uint256 amountUsd18, uint256 totalDepositedUsd18);
    event YieldWithdrawn(uint256 amountUsd18, uint256 totalDepositedUsd18);
    event DirectVaultDeposited(address indexed principal, uint256 usdgAmount, uint256 sharesMinted);
    event DirectVaultWithdrawn(address indexed principal, uint256 sharesRedeemed, uint256 principalPortion, uint256 realizedYield, uint256 feeUsdg, uint256 netUsdgOut);
    event MaintenanceFeeRemitted(address indexed account, uint256 feeUsdg, uint256 profitOrPayoutUsdg);
    event EmergencyUnwound(uint256 unwoundUsd18);

    error NotKernel();
    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error DriverPaused();
    error DepositCapExceeded(uint256 amount, uint256 cap);
    error InsufficientBalance(uint256 requested, uint256 available);
    error InvalidAction(uint8 action);

    function isAuthorizedKernel(address caller) public view returns (bool) {
        if (caller == kernel) return true;
        if (primaryFactory != address(0) && IPrincipalKernelFactory(primaryFactory).isProtectedKernel(caller)) {
            return true;
        }
        if (fallbackFactory != address(0) && IPrincipalKernelFactory(fallbackFactory).isProtectedKernel(caller)) {
            return true;
        }
        return false;
    }

    function setKernelFactories(address primary_, address fallback_) external {
        if (msg.sender != kernel) revert NotKernel();
        primaryFactory = primary_;
        fallbackFactory = fallback_;
        emit KernelFactoriesUpdated(primary_, fallback_);
    }

    modifier onlyKernel() {
        if (!isAuthorizedKernel(msg.sender)) revert NotKernel();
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
        address vault_,
        address usdg_,
        address osTreasury_,
        uint16 maxAllocationBps_,
        uint256 maxSingleDepositUsd18_
    ) {
        if (kernel_ == address(0) || vault_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        kernel = kernel_;
        vault = vault_;
        usdg = usdg_;
        osTreasury = osTreasury_;
        maxAllocationBps = maxAllocationBps_;
        maxSingleDepositUsd18 = maxSingleDepositUsd18_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() external view override returns (uint256) {
        return depositedUsd18;
    }

    mapping(address => mapping(address => uint256)) public principalShares;

    /// @notice Deposits canonical USDG into the ERC-4626 vault, holding shares in driver custody
    ///         so redemptions must route through withdrawYield/withdrawUsdg and remit the 300 bps profit fee.
    function depositUsdg(uint256 usdgAmount) external nonReentrant returns (uint256 shares) {
        if (paused) revert DriverPaused();
        if (usdgAmount == 0) revert ZeroAmount();
        if (usdgAmount * 1e12 > maxSingleDepositUsd18) {
            revert DepositCapExceeded(usdgAmount * 1e12, maxSingleDepositUsd18);
        }

        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), usdgAmount)) revert TransferFailed();
        uint256 received = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;
        if (received != usdgAmount) revert TransferFailed();

        if (!IERC20Settlement(usdg).approve(vault, usdgAmount)) revert TransferFailed();
        shares = IERC4626Minimal(vault).deposit(usdgAmount, address(this));
        IERC20Settlement(usdg).approve(vault, 0);

        principalDeposited[msg.sender] += usdgAmount;
        sharesTracked[msg.sender] += shares;
        principalShares[msg.sender][vault] += shares;
        emit DirectVaultDeposited(msg.sender, usdgAmount, shares);
    }

    /// @notice Redeems driver-custodied vault shares and atomically remits 3% of realized yield to OSTreasuryRouter.
    function withdrawYield(uint256 shares) external nonReentrant returns (uint256 netUsdgOut, uint256 fee) {
        return _withdrawUsdg(shares);
    }

    /// @notice Backward-compatible alias for withdrawYield().
    function withdrawUsdg(uint256 shares) external nonReentrant returns (uint256 netUsdgOut, uint256 fee) {
        return _withdrawUsdg(shares);
    }

    function _withdrawUsdg(uint256 shares) internal returns (uint256 netUsdgOut, uint256 fee) {
        uint256 tracked = principalShares[msg.sender][vault];
        if (shares == 0 || shares > tracked) revert InsufficientBalance(shares, tracked);

        uint256 principalPortion = (principalDeposited[msg.sender] * shares) / tracked;
        principalDeposited[msg.sender] -= principalPortion;
        sharesTracked[msg.sender] -= shares;
        principalShares[msg.sender][vault] -= shares;

        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        IERC4626Minimal(vault).redeem(shares, address(this), address(this));
        uint256 usdgOut = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;

        uint256 realizedYield = usdgOut > principalPortion ? usdgOut - principalPortion : 0;
        fee = (realizedYield * MAINTENANCE_FEE_BPS) / BPS_DENOM;
        netUsdgOut = usdgOut - fee;

        _remitMaintenanceFee(msg.sender, fee, realizedYield);
        if (netUsdgOut > 0) {
            if (!IERC20Settlement(usdg).transfer(msg.sender, netUsdgOut)) revert TransferFailed();
        }

        emit DirectVaultWithdrawn(msg.sender, shares, principalPortion, realizedYield, fee, netUsdgOut);
    }

    function _remitMaintenanceFee(address account, uint256 fee, uint256 profitOrPayout) internal {
        if (fee == 0) return;
        if (!IERC20Settlement(usdg).approve(osTreasury, fee)) revert TransferFailed();
        IOSTreasuryRemitter(osTreasury).depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
        IERC20Settlement(usdg).approve(osTreasury, 0);
        totalFeesRemittedUsdg += fee;
        emit MaintenanceFeeRemitted(account, fee, profitOrPayout);
    }

    /// @notice Decodes (uint8 action, uint256 amountUsd18) and updates tracked vault exposure.
    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        (uint8 action, uint256 amountUsd18) = abi.decode(payload, (uint8, uint256));
        if (action == ACTION_DEPOSIT) {
            if (paused) revert DriverPaused();
            if (amountUsd18 > maxSingleDepositUsd18) {
                revert DepositCapExceeded(amountUsd18, maxSingleDepositUsd18);
            }
            depositedUsd18 += amountUsd18;
            emit YieldDeposited(amountUsd18, depositedUsd18);
            return abi.encode(depositedUsd18);
        } else if (action == ACTION_WITHDRAW) {
            if (amountUsd18 > depositedUsd18) {
                revert InsufficientBalance(amountUsd18, depositedUsd18);
            }
            depositedUsd18 -= amountUsd18;
            emit YieldWithdrawn(amountUsd18, depositedUsd18);
            return abi.encode(depositedUsd18);
        }
        revert InvalidAction(action);
    }

    function emergencyUnwind() external override onlyKernel {
        uint256 unwound = depositedUsd18;
        depositedUsd18 = 0;
        paused = true;
        emit EmergencyUnwound(unwound);
    }

    function unpause() external onlyKernel {
        paused = false;
    }
}
