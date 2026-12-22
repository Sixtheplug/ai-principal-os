// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/ICapitalDriver.sol";
import "../interfaces/IERC8056.sol";
import "../interfaces/IChainlinkGuards.sol";
import "../NotarizedRegistry.sol";

/// @title UniswapStockSwapDriver
/// @notice ERC-7579-style Stock Token Swap Driver enforcing Gatekeeper notarization,
///         Chainlink oraclePaused() == false, heartbeat freshness, ERC-8056 uiMultiplier()
///         normalization, and max oracle slippage bounds.
contract UniswapStockSwapDriver is ICapitalDriver {
    bytes32 public constant DRIVER_ID = keccak256("UNISWAP_STOCK_SWAP_V1");
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant WAD = 1e18;

    address public immutable kernel;
    NotarizedRegistry public immutable gatekeeper;
    uint16 public override maxAllocationBps;
    uint16 public maxOracleSlippageBps;
    uint32 public oracleHeartbeatSec;
    uint256 public notionalUsd18;
    bool public paused;

    event SwapCheckedAndRecorded(
        address indexed token,
        uint256 normalizedPriceUsd18,
        uint256 executionPriceUsd18,
        uint256 slippageBps,
        uint256 notionalUsd18
    );
    event EmergencyUnwound(uint256 clearedNotionalUsd18);

    error NotKernel();
    error DriverPaused();
    error OraclePaused(address feed);
    error OracleStale(address feed, uint256 updatedAt);
    error InvalidOraclePrice(address feed, int256 answer);
    error SlippageExceeded(uint256 actualBps, uint256 maxBps);

    modifier onlyKernel() {
        if (msg.sender != kernel) revert NotKernel();
        _;
    }

    constructor(
        address kernel_,
        address gatekeeper_,
        uint16 maxAllocationBps_,
        uint16 maxOracleSlippageBps_,
        uint32 oracleHeartbeatSec_
    ) {
        kernel = kernel_;
        gatekeeper = NotarizedRegistry(gatekeeper_);
        maxAllocationBps = maxAllocationBps_;
        maxOracleSlippageBps = maxOracleSlippageBps_;
        oracleHeartbeatSec = oracleHeartbeatSec_ == 0 ? 3600 : oracleHeartbeatSec_;
    }

    function driverId() external pure override returns (bytes32) {
        return DRIVER_ID;
    }

    function trackedValueUsd() external view override returns (uint256) {
        return notionalUsd18;
    }

    /// @notice Payload: (address token, uint256 executionPriceUsd18, uint256 tradeNotionalUsd18).
    function executeAction(bytes calldata payload) external override onlyKernel returns (bytes memory) {
        if (paused) revert DriverPaused();
        (address token, uint256 executionPriceUsd18, uint256 tradeNotionalUsd18) =
            abi.decode(payload, (address, uint256, uint256));

        // 1. Gatekeeper anti-spoofing check
        NotarizedRegistry.NotarizedAsset memory info = gatekeeper.assertNotarizedAsset(token);

        // 2. ERC-8056 multiplier bound check
        uint256 multiplierWad = IERC8056StockToken(token).uiMultiplier();
        gatekeeper.assertMultiplierInBounds(token, multiplierWad);

        // 3. Oracle pause & freshness guard
        IStockTokenPriceFeed feed = IStockTokenPriceFeed(info.priceFeed);
        if (feed.oraclePaused()) revert OraclePaused(info.priceFeed);
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        if (answer <= 0) revert InvalidOraclePrice(info.priceFeed, answer);
        if (updatedAt == 0 || block.timestamp > updatedAt + oracleHeartbeatSec) {
            revert OracleStale(info.priceFeed, updatedAt);
        }

        // 4. Normalize oracle price to 1e18 USD via feed decimals and uiMultiplier
        uint8 dec = feed.decimals();
        uint256 rawPriceUsd18 = dec <= 18
            ? uint256(answer) * (10 ** (18 - dec))
            : uint256(answer) / (10 ** (dec - 18));
        uint256 normalizedPriceUsd18 = (rawPriceUsd18 * multiplierWad) / WAD;

        // 5. Slippage bound check against normalized oracle price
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
