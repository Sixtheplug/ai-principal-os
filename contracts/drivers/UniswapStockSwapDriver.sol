// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";
import "../interfaces/IERC8056.sol";
import "../interfaces/IChainlinkGuards.sol";
import "../interfaces/IMaintenanceFee.sol";
import "../interfaces/IPrincipalKernelFactory.sol";
import "../NotarizedRegistry.sol";

interface IERC20DecimalsSwap is IERC20Settlement {
    function decimals() external view returns (uint8);
}

/// @title UniswapStockSwapDriver
/// @notice ERC-7579-style Stock Token Swap Driver (v3.0.0 P0 hardened) enforcing governor-approved
///         router allowlist, mandatory Chainlink oracle slippage guard on buy/sell execution prices,
///         ERC-8056 uiMultiplier() normalization, 100% direct Principal RWA custody, and atomic
///         300 bps (3%) maintenance fee on realized USDG profit.
contract UniswapStockSwapDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("UNISWAP_STOCK_SWAP_V1");
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint256 public constant WAD = 1e18;

    address public immutable kernel;
    NotarizedRegistry public immutable gatekeeper;
    address public immutable usdg;
    address public immutable osTreasury;
    address public primaryFactory;
    address public fallbackFactory;
    uint16 public override maxAllocationBps;
    uint16 public maxOracleSlippageBps;
    uint32 public oracleHeartbeatSec;
    uint256 public notionalUsd18;
    uint256 public totalFeesRemittedUsdg;
    bool public paused;
    bool private _locked;

    mapping(address => bool) public approvedRouters;
    mapping(address => mapping(address => uint256)) public usdgCostBasis;
    mapping(address => mapping(address => uint256)) public trackedShares;

    event KernelFactoriesUpdated(address indexed primaryFactory, address indexed fallbackFactory);
    event RouterApprovalUpdated(address indexed router, bool approved);
    event SwapCheckedAndRecorded(
        address indexed token,
        uint256 normalizedPriceUsd18,
        uint256 executionPriceUsd18,
        uint256 slippageBps,
        uint256 notionalUsd18
    );
    event StockTokenBought(address indexed principal, address indexed stockToken, uint256 usdgSpent, uint256 stockOut);
    event StockTokenSold(address indexed principal, address indexed stockToken, uint256 stockIn, uint256 usdgOut, uint256 basis, uint256 realizedProfit, uint256 feeUsdg, uint256 netUsdgOut);
    event MaintenanceFeeRemitted(address indexed account, uint256 feeUsdg, uint256 profitOrPayoutUsdg);
    event EmergencyUnwound(uint256 clearedNotionalUsd18);

    error NotKernel();
    error NotGovernance();
    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error SwapFailed();
    error DriverPaused();
    error RouterNotApproved(address router);
    error InvalidRouter(address router);
    error OraclePaused(address feed);
    error OracleStale(address feed, uint256 updatedAt);
    error InvalidOraclePrice(address feed, int256 answer);
    error SlippageExceeded(uint256 actualBps, uint256 maxBps);
    error OracleSlippageExceeded(uint256 actualPriceUsd18, uint256 oraclePriceUsd18, uint256 maxBps);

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
        if (msg.sender != kernel && msg.sender != gatekeeper.governance()) revert NotGovernance();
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
        address gatekeeper_,
        address usdg_,
        address osTreasury_,
        uint16 maxAllocationBps_,
        uint16 maxOracleSlippageBps_,
        uint32 oracleHeartbeatSec_
    ) {
        if (kernel_ == address(0) || gatekeeper_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        kernel = kernel_;
        gatekeeper = NotarizedRegistry(gatekeeper_);
        usdg = usdg_;
        osTreasury = osTreasury_;
        maxAllocationBps = maxAllocationBps_ == 0 ? 2000 : maxAllocationBps_;
        maxOracleSlippageBps = maxOracleSlippageBps_;
        oracleHeartbeatSec = oracleHeartbeatSec_ == 0 ? 3600 : oracleHeartbeatSec_;
    }

    function setRouterApproved(address router, bool approved) external {
        if (msg.sender != gatekeeper.governance()) revert NotGovernance();
        if (router == address(0)) revert ZeroAddress();
        if (router == usdg || router == address(this)) revert InvalidRouter(router);
        approvedRouters[router] = approved;
        emit RouterApprovalUpdated(router, approved);
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() external view override returns (uint256) {
        return notionalUsd18;
    }

    /// @dev Non-ERC-8056 assets (canonical WETH) have no uiMultiplier(); they normalize at exactly 1e18.
    function _multiplierOf(address token) internal view returns (uint256 m) {
        try IERC8056StockToken(token).uiMultiplier() returns (uint256 v) {
            m = v;
        } catch {
            m = WAD;
        }
    }

    function _tokenDecimals(address token) internal view returns (uint8 d) {
        try IERC20DecimalsSwap(token).decimals() returns (uint8 dec) {
            d = dec;
        } catch {
            d = 18;
        }
    }

    function _assertApprovedRouter(address router, address stockToken) internal view {
        if (router == address(0)) revert ZeroAddress();
        if (router == usdg || router == stockToken || router == address(this)) revert InvalidRouter(router);
        if (!approvedRouters[router]) revert RouterNotApproved(router);
    }

    function _assertOracleSlippage(uint256 executionPriceUsd18, uint256 normalizedPriceUsd18) internal view {
        if (normalizedPriceUsd18 == 0) revert InvalidOraclePrice(address(0), 0);
        uint256 diff = executionPriceUsd18 >= normalizedPriceUsd18
            ? executionPriceUsd18 - normalizedPriceUsd18
            : normalizedPriceUsd18 - executionPriceUsd18;
        uint256 slippageBps = (diff * BPS_DENOMINATOR) / normalizedPriceUsd18;
        if (slippageBps > maxOracleSlippageBps) {
            revert OracleSlippageExceeded(executionPriceUsd18, normalizedPriceUsd18, maxOracleSlippageBps);
        }
    }

    function _normalizedPrice(address token, NotarizedRegistry.NotarizedAsset memory info)
        internal
        view
        returns (uint256 normalizedPriceUsd18)
    {
        uint256 multiplierWad = _multiplierOf(token);
        gatekeeper.assertMultiplierInBounds(token, multiplierWad);

        IStockTokenPriceFeed feed = IStockTokenPriceFeed(info.priceFeed);
        // Plain Chainlink aggregators (ETH/USD) expose no oraclePaused(); treat as not paused.
        try feed.oraclePaused() returns (bool isPaused) {
            if (isPaused) revert OraclePaused(info.priceFeed);
        } catch {}
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        if (answer <= 0) revert InvalidOraclePrice(info.priceFeed, answer);
        if (updatedAt == 0 || block.timestamp > updatedAt + oracleHeartbeatSec) {
            revert OracleStale(info.priceFeed, updatedAt);
        }

        uint8 dec = feed.decimals();
        uint256 rawPriceUsd18 = dec <= 18
            ? uint256(answer) * (10 ** (18 - dec))
            : uint256(answer) / (10 ** (dec - 18));
        normalizedPriceUsd18 = (rawPriceUsd18 * multiplierWad) / WAD;
    }

    function _assertNotarizedPair(address stockToken) internal view returns (uint256 normalizedPriceUsd18) {
        gatekeeper.assertNotarizedAsset(usdg);
        NotarizedRegistry.NotarizedAsset memory info = gatekeeper.assertNotarizedAsset(stockToken);
        normalizedPriceUsd18 = _normalizedPrice(stockToken, info);
    }

    /// @notice Swaps USDG -> notarized Stock Token, delivering 100% of bought RWAs directly to msg.sender (0% fee on buy).
    function buyStockToken(
        address stockToken,
        address router,
        bytes calldata swapCalldata,
        uint256 usdgIn,
        uint256 minStockOut
    ) external nonReentrant returns (uint256 stockOut) {
        if (paused) revert DriverPaused();
        _assertApprovedRouter(router, stockToken);
        if (usdgIn == 0) revert ZeroAmount();
        uint256 normalizedPriceUsd18 = _assertNotarizedPair(stockToken);

        uint256 usdgBalStart = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), usdgIn)) revert TransferFailed();
        uint256 stockBalBefore = IERC20Settlement(stockToken).balanceOf(address(this));

        if (!IERC20Settlement(usdg).approve(router, usdgIn)) revert TransferFailed();
        (bool ok, ) = router.call(swapCalldata);
        IERC20Settlement(usdg).approve(router, 0);
        if (!ok) revert SwapFailed();

        stockOut = IERC20Settlement(stockToken).balanceOf(address(this)) - stockBalBefore;
        if (stockOut == 0 || stockOut < minStockOut) revert SlippageExceeded(stockOut, minStockOut);

        uint256 usdgBalAfter = IERC20Settlement(usdg).balanceOf(address(this));
        uint256 usdgLeftover = usdgBalAfter > usdgBalStart ? usdgBalAfter - usdgBalStart : 0;
        uint256 actualUsdgSpent = usdgIn > usdgLeftover ? usdgIn - usdgLeftover : 0;

        uint8 stockDec = _tokenDecimals(stockToken);
        uint256 executionPriceUsd18 = ((actualUsdgSpent * 1e12) * (10 ** stockDec)) / stockOut;
        _assertOracleSlippage(executionPriceUsd18, normalizedPriceUsd18);

        if (usdgLeftover > 0) {
            if (!IERC20Settlement(usdg).transfer(msg.sender, usdgLeftover)) revert TransferFailed();
        }
        if (!IERC20Settlement(stockToken).transfer(msg.sender, stockOut)) revert TransferFailed();

        usdgCostBasis[msg.sender][stockToken] += actualUsdgSpent;
        trackedShares[msg.sender][stockToken] += stockOut;
        emit StockTokenBought(msg.sender, stockToken, actualUsdgSpent, stockOut);
    }

    /// @notice Swaps notarized Stock Token -> USDG, atomically remits 3% of realized profit to OSTreasuryRouter.
    function sellStockToken(
        address stockToken,
        address router,
        bytes calldata swapCalldata,
        uint256 stockIn,
        uint256 minUsdgNetOut
    ) external nonReentrant returns (uint256 netUsdgOut, uint256 fee) {
        if (paused) revert DriverPaused();
        _assertApprovedRouter(router, stockToken);
        if (stockIn == 0) revert ZeroAmount();
        uint256 normalizedPriceUsd18 = _assertNotarizedPair(stockToken);

        uint256 usdgBalBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(stockToken).transferFrom(msg.sender, address(this), stockIn)) revert TransferFailed();

        if (!IERC20Settlement(stockToken).approve(router, stockIn)) revert TransferFailed();
        (bool ok, ) = router.call(swapCalldata);
        IERC20Settlement(stockToken).approve(router, 0);
        if (!ok) revert SwapFailed();

        uint256 usdgOut = IERC20Settlement(usdg).balanceOf(address(this)) - usdgBalBefore;
        uint8 stockDec = _tokenDecimals(stockToken);
        uint256 executionPriceUsd18 = ((usdgOut * 1e12) * (10 ** stockDec)) / stockIn;
        _assertOracleSlippage(executionPriceUsd18, normalizedPriceUsd18);

        uint256 tracked = trackedShares[msg.sender][stockToken];
        uint256 basis;
        if (tracked > 0) {
            uint256 basisShares = stockIn <= tracked ? stockIn : tracked;
            basis = (usdgCostBasis[msg.sender][stockToken] * basisShares) / tracked;
            usdgCostBasis[msg.sender][stockToken] -= basis;
            trackedShares[msg.sender][stockToken] -= basisShares;
        } else {
            basis = usdgOut;
        }

        uint256 realizedProfit = usdgOut > basis ? usdgOut - basis : 0;
        fee = (realizedProfit * MAINTENANCE_FEE_BPS) / BPS_DENOM;
        netUsdgOut = usdgOut - fee;
        if (netUsdgOut < minUsdgNetOut) revert SlippageExceeded(netUsdgOut, minUsdgNetOut);

        _remitMaintenanceFee(msg.sender, fee, realizedProfit);
        if (netUsdgOut > 0) {
            if (!IERC20Settlement(usdg).transfer(msg.sender, netUsdgOut)) revert TransferFailed();
        }

        emit StockTokenSold(msg.sender, stockToken, stockIn, usdgOut, basis, realizedProfit, fee, netUsdgOut);
    }

    function _remitMaintenanceFee(address account, uint256 fee, uint256 profitOrPayout) internal {
        if (fee == 0) return;
        if (!IERC20Settlement(usdg).approve(osTreasury, fee)) revert TransferFailed();
        IOSTreasuryRemitter(osTreasury).depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
        IERC20Settlement(usdg).approve(osTreasury, 0);
        totalFeesRemittedUsdg += fee;
        emit MaintenanceFeeRemitted(account, fee, profitOrPayout);
    }

    /// @notice Payload: (address token, uint256 executionPriceUsd18, uint256 tradeNotionalUsd18).
    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        if (paused) revert DriverPaused();
        (address token, uint256 executionPriceUsd18, uint256 tradeNotionalUsd18) =
            abi.decode(payload, (address, uint256, uint256));

        uint256 normalizedPriceUsd18 = _normalizedPrice(token, gatekeeper.assertNotarizedAsset(token));

        uint256 diff = executionPriceUsd18 >= normalizedPriceUsd18
            ? executionPriceUsd18 - normalizedPriceUsd18
            : normalizedPriceUsd18 - executionPriceUsd18;
        uint256 slippageBps = (diff * BPS_DENOMINATOR) / normalizedPriceUsd18;
        if (slippageBps > maxOracleSlippageBps) {
            revert SlippageExceeded(slippageBps, maxOracleSlippageBps);
        }

        notionalUsd18 += tradeNotionalUsd18;
        emit SwapCheckedAndRecorded(token, normalizedPriceUsd18, executionPriceUsd18, slippageBps, tradeNotionalUsd18);
        return abi.encode(normalizedPriceUsd18, slippageBps);
    }

    function emergencyUnwind() external override onlyKernel {
        uint256 cleared = notionalUsd18;
        notionalUsd18 = 0;
        paused = true;
        emit EmergencyUnwound(cleared);
    }
}
