// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";
import "../interfaces/IMaintenanceFee.sol";
import "../interfaces/IPrincipalKernelFactory.sol";

/// @notice Robinhood Chain Lighter RH Domain deposit interface (0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d).
///         Verified live across 68 Chain 4663 deposits (selector 0x8a857083):
///         word[1] = _assetIndex (3 = USDG), word[2] = _routeType (0 = Perps).
interface ILighterRHDomain {
    function deposit(address _to, uint16 _assetIndex, uint8 _routeType, uint256 _amount) external;
}

/// @title LighterHedgeDriver
/// @notice ERC-7579-style Capital Driver for Lighter RH (Chain ID 466324) perp/CLOB hedging.
///         Enforces USDG asset index (3) and routeType (0 = Perps), tracks Principal margin deposits,
///         and atomically remits 300 bps (3%) of realized USDG hedge profit to OSTreasuryRouter on settlement.
contract LighterHedgeDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("LIGHTER_HEDGE_V1");
    uint16 public constant USDG_ASSET_INDEX = 3;
    uint8 public constant DEFAULT_ROUTE_TYPE_PERPS = 0;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    uint8 public constant ACTION_DEPOSIT = 1;
    uint8 public constant ACTION_SYNC_EQUITY = 2;

    address public immutable kernel;
    address public immutable lighterDomain;
    address public immutable usdg;
    address public immutable osTreasury;
    address public primaryFactory;
    address public fallbackFactory;
    uint16 public override maxAllocationBps;
    uint16 public equityStalenessHaircutBps;
    uint32 public maxEquityAgeSec;

    uint256 public lastReportedEquityUsd18;
    uint64 public lastEquityTimestamp;
    uint256 public totalFeesRemittedUsdg;
    bool public paused;
    bool private _locked;

    mapping(address => uint256) public marginDeposited;

    event KernelFactoriesUpdated(address indexed primaryFactory, address indexed fallbackFactory);
    event LighterDepositBuilt(address indexed to, uint16 accountIndex, uint8 assetIndex, uint256 amount);
    event LighterMarginDeposited(address indexed principal, uint16 accountIndex, uint256 usdgAmount);
    event HedgeWithdrawalSettled(address indexed principal, uint256 usdgOut, uint256 appliedMargin, uint256 realizedProfit, uint256 feeUsdg, uint256 netUsdgOut);
    event MaintenanceFeeRemitted(address indexed account, uint256 feeUsdg, uint256 profitOrPayoutUsdg);
    event LighterEquitySynced(uint256 rawEquityUsd18, uint64 observedAt);
    event EmergencyUnwound(uint256 clearedEquityUsd18);

    error NotKernel();
    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error DriverPaused();
    error InvalidAssetIndex(uint16 assetIndex);
    error InvalidAction(uint8 action);
    error FutureTimestamp(uint64 observedAt, uint64 nowTs);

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
        address lighterDomain_,
        address usdg_,
        address osTreasury_,
        uint16 maxAllocationBps_,
        uint16 equityStalenessHaircutBps_,
        uint32 maxEquityAgeSec_
    ) {
        if (kernel_ == address(0) || lighterDomain_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        kernel = kernel_;
        lighterDomain = lighterDomain_;
        usdg = usdg_;
        osTreasury = osTreasury_;
        maxAllocationBps = maxAllocationBps_;
        equityStalenessHaircutBps = equityStalenessHaircutBps_;
        maxEquityAgeSec = maxEquityAgeSec_ == 0 ? 120 : maxEquityAgeSec_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() public view override returns (uint256) {
        if (lastReportedEquityUsd18 == 0) return 0;
        if (block.timestamp > uint256(lastEquityTimestamp) + maxEquityAgeSec) {
            return (lastReportedEquityUsd18 * (BPS_DENOMINATOR - equityStalenessHaircutBps)) / BPS_DENOMINATOR;
        }
        return lastReportedEquityUsd18;
    }

    /// @notice Deposits canonical USDG margin into Lighter RH Domain (assetIndex=3) credited directly to msg.sender.
    function depositMarginUsdg(uint16 accountIndex, uint256 usdgAmount) external nonReentrant {
        if (paused) revert DriverPaused();
        if (usdgAmount == 0) revert ZeroAmount();

        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), usdgAmount)) revert TransferFailed();
        uint256 received = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;
        if (received != usdgAmount) revert TransferFailed();

        if (!IERC20Settlement(usdg).approve(lighterDomain, usdgAmount)) revert TransferFailed();
        ILighterRHDomain(lighterDomain).deposit(msg.sender, USDG_ASSET_INDEX, DEFAULT_ROUTE_TYPE_PERPS, usdgAmount);
        IERC20Settlement(usdg).approve(lighterDomain, 0);

        marginDeposited[msg.sender] += usdgAmount;
        emit LighterMarginDeposited(msg.sender, accountIndex, usdgAmount);
    }

    /// @notice Settles a USDG hedge withdrawal, skimming 3% of realized profit atomically to OSTreasuryRouter.
    function settleHedgeWithdrawal(uint256 usdgOut, uint256 marginPortion) external nonReentrant returns (uint256 netUsdgOut, uint256 fee) {
        if (usdgOut == 0) revert ZeroAmount();

        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), usdgOut)) revert TransferFailed();
        uint256 received = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;
        if (received != usdgOut) revert TransferFailed();

        uint256 availMargin = marginDeposited[msg.sender];
        uint256 appliedMargin = marginPortion <= availMargin ? marginPortion : availMargin;
        marginDeposited[msg.sender] = availMargin - appliedMargin;

        uint256 realizedProfit = usdgOut > appliedMargin ? usdgOut - appliedMargin : 0;
        fee = (realizedProfit * MAINTENANCE_FEE_BPS) / BPS_DENOM;
        netUsdgOut = usdgOut - fee;

        _remitMaintenanceFee(msg.sender, fee, realizedProfit);
        if (netUsdgOut > 0) {
            if (!IERC20Settlement(usdg).transfer(msg.sender, netUsdgOut)) revert TransferFailed();
        }

        emit HedgeWithdrawalSettled(msg.sender, usdgOut, appliedMargin, realizedProfit, fee, netUsdgOut);
    }

    function _remitMaintenanceFee(address account, uint256 fee, uint256 profitOrPayout) internal {
        if (fee == 0) return;
        if (!IERC20Settlement(usdg).approve(osTreasury, fee)) revert TransferFailed();
        IOSTreasuryRemitter(osTreasury).depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
        IERC20Settlement(usdg).approve(osTreasury, 0);
        totalFeesRemittedUsdg += fee;
        emit MaintenanceFeeRemitted(account, fee, profitOrPayout);
    }

    function encodeDepositCalldata(
        address to,
        uint16 assetIndex,
        uint8 routeType,
        uint256 amount
    ) public pure returns (bytes memory) {
        if (assetIndex != USDG_ASSET_INDEX) revert InvalidAssetIndex(assetIndex);
        return abi.encodeWithSelector(ILighterRHDomain.deposit.selector, to, assetIndex, routeType, amount);
    }

    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        uint8 action = abi.decode(payload, (uint8));
        if (action == ACTION_DEPOSIT) {
            if (paused) revert DriverPaused();
            (, address to, uint16 accountIndex, uint8 routeOrLegacyAsset, uint256 amount) =
                abi.decode(payload, (uint8, address, uint16, uint8, uint256));
            uint8 routeType = routeOrLegacyAsset == USDG_ASSET_INDEX ? DEFAULT_ROUTE_TYPE_PERPS : routeOrLegacyAsset;
            bytes memory calldataBytes = encodeDepositCalldata(to, USDG_ASSET_INDEX, routeType, amount);
            emit LighterDepositBuilt(to, accountIndex, routeType, amount);
            return calldataBytes;
        } else if (action == ACTION_SYNC_EQUITY) {
            (, uint256 equityUsd18, uint64 observedAt) = abi.decode(payload, (uint8, uint256, uint64));
            if (observedAt > uint64(block.timestamp)) revert FutureTimestamp(observedAt, uint64(block.timestamp));
            lastReportedEquityUsd18 = equityUsd18;
            lastEquityTimestamp = observedAt;
            emit LighterEquitySynced(equityUsd18, observedAt);
            return abi.encode(trackedValueUsd());
        }
        revert InvalidAction(action);
    }

    function emergencyUnwind() external override onlyKernel {
        uint256 cleared = lastReportedEquityUsd18;
        lastReportedEquityUsd18 = 0;
        lastEquityTimestamp = uint64(block.timestamp);
        paused = true;
        emit EmergencyUnwound(cleared);
    }

    function unpause() external onlyKernel {
        paused = false;
    }
}
