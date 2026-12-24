// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title OSTreasuryRouter
/// @notice Immutable 3% OS maintenance + 3% bonding curve revenue router & sovereignty independence gate (v3.0.0 P1 hardened).
///         Falls back to last valid cached ETH/USD price if Chainlink feed is stale so PrincipalOSBondingCurve never bricks.
///         Tracks netCumulativeRevenueUsd6 (deducting maintenance withdrawals) so bootstrap funds cannot be recycled to game $10,000 USDG.
contract OSTreasuryRouter {
    uint256 public constant MAINTENANCE_FEE_BPS = 300; // 3.00%
    uint256 public constant CURVE_FEE_BPS = 300;       // 3.00%
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint8 public constant BUCKET_BONDING_CURVE_3PCT = 1;
    uint256 public constant ETH_USD_HEARTBEAT_SEC = 86_400;

    IERC20Minimal public immutable usdg;
    IAggregatorV3 public immutable ethUsdFeed;
    uint8 public immutable ethUsdFeedDecimals;
    uint256 public immutable independenceTargetUsd6;

    address public governance;
    address public pendingGovernance;

    uint256 public cumulativeUsdgRevenue;
    uint256 public cumulativeEthRevenue;
    uint256 public cumulativeRevenueUsd6;
    uint256 public totalMaintenanceWithdrawnUsd6;
    uint256 public maintenanceFeeRevenueUsd6;
    uint256 public curveFeeRevenueUsd6;
    uint256 public lastValidEthUsdPrice;

    event RevenueRecorded(
        address indexed payer,
        address indexed asset,
        uint256 rawAmount,
        uint256 usd6Value,
        uint8 indexed bucket,
        uint256 cumulativeRevenueUsd6
    );
    event EthRevenueDeferredOrFallback(
        address indexed payer,
        uint256 ethAmount,
        uint256 fallbackPrice,
        uint8 indexed bucket
    );
    event MaintenanceWithdrawn(address indexed to, address indexed token, uint256 amount, uint256 usd6Deducted);
    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidBucket(uint8 bucket);
    error NotGovernance();
    error NotPendingGovernance();
    error InvalidFeedDecimals(uint8 decimals);
    error InvalidEthUsdPrice(int256 answer);
    error TransferFailed();

    modifier onlyGovernance() {
        if (msg.sender != governance) revert NotGovernance();
        _;
    }

    constructor(
        address initialGovernance_,
        address usdg_,
        address ethUsdFeed_,
        uint256 independenceTargetUsd6_
    ) {
        if (initialGovernance_ == address(0) || usdg_ == address(0) || ethUsdFeed_ == address(0)) {
            revert ZeroAddress();
        }
        if (independenceTargetUsd6_ == 0) revert ZeroAmount();

        uint8 feedDec = IAggregatorV3(ethUsdFeed_).decimals();
        if (feedDec > 18) revert InvalidFeedDecimals(feedDec);

        governance = initialGovernance_;
        usdg = IERC20Minimal(usdg_);
        ethUsdFeed = IAggregatorV3(ethUsdFeed_);
        ethUsdFeedDecimals = feedDec;
        independenceTargetUsd6 = independenceTargetUsd6_;

        try ethUsdFeed.latestRoundData() returns (uint80, int256 answer, uint256, uint256, uint80) {
            if (answer > 0) {
                lastValidEthUsdPrice = uint256(answer);
            }
        } catch {}
    }

    function owner() external view returns (address) {
        return governance;
    }

    function netCumulativeRevenueUsd6() public view returns (uint256) {
        return cumulativeRevenueUsd6 > totalMaintenanceWithdrawnUsd6
            ? cumulativeRevenueUsd6 - totalMaintenanceWithdrawnUsd6
            : 0;
    }

    function depositUsdgRevenue(uint256 amount, uint8 bucket) external {
        if (amount == 0) revert ZeroAmount();
        if (bucket > BUCKET_BONDING_CURVE_3PCT) revert InvalidBucket(bucket);

        uint256 balBefore = usdg.balanceOf(address(this));
        bool ok = usdg.transferFrom(msg.sender, address(this), amount);
        if (!ok) revert TransferFailed();
        uint256 received = usdg.balanceOf(address(this)) - balBefore;
        if (received != amount) revert TransferFailed();

        cumulativeUsdgRevenue += amount;
        cumulativeRevenueUsd6 += amount;
        if (bucket == BUCKET_MAINTENANCE_3PCT) {
            maintenanceFeeRevenueUsd6 += amount;
        } else {
            curveFeeRevenueUsd6 += amount;
        }

        emit RevenueRecorded(msg.sender, address(usdg), amount, amount, bucket, cumulativeRevenueUsd6);
    }

    function depositEthRevenue(uint8 bucket) external payable {
        if (msg.value == 0) revert ZeroAmount();
        if (bucket > BUCKET_BONDING_CURVE_3PCT) revert InvalidBucket(bucket);
        _recordEthRevenue(msg.sender, msg.value, bucket);
    }

    receive() external payable {
        if (msg.value == 0) return;
        _recordEthRevenue(msg.sender, msg.value, BUCKET_BONDING_CURVE_3PCT);
    }

    function _getEthUsdPriceResilient() internal returns (uint256 price, bool usedFallback) {
        try ethUsdFeed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (
                answer > 0 &&
                updatedAt != 0 &&
                block.timestamp >= updatedAt &&
                block.timestamp - updatedAt <= ETH_USD_HEARTBEAT_SEC
            ) {
                price = uint256(answer);
                lastValidEthUsdPrice = price;
                return (price, false);
            }
        } catch {}
        return (lastValidEthUsdPrice, true);
    }

    function _recordEthRevenue(address payer, uint256 ethAmount, uint8 bucket) internal {
        (uint256 price, bool usedFallback) = _getEthUsdPriceResilient();
        if (usedFallback) {
            emit EthRevenueDeferredOrFallback(payer, ethAmount, price, bucket);
        }

        uint256 usd6 = price > 0 ? (ethAmount * price) / (10 ** (12 + ethUsdFeedDecimals)) : 0;
        cumulativeEthRevenue += ethAmount;
        cumulativeRevenueUsd6 += usd6;
        if (bucket == BUCKET_MAINTENANCE_3PCT) {
            maintenanceFeeRevenueUsd6 += usd6;
        } else {
            curveFeeRevenueUsd6 += usd6;
        }

        emit RevenueRecorded(payer, address(0), ethAmount, usd6, bucket, cumulativeRevenueUsd6);
    }

    /// @notice Withdraws ETH (token == address(0)) or ERC-20 funds for live OS maintenance.
    ///         Deducts withdrawn value from netCumulativeRevenueUsd6 so bootstrap funds cannot be recycled to game the gate.
    function withdrawMaintenance(address to, address token, uint256 amount) external onlyGovernance {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        uint256 usd6Deducted = 0;
        if (token == address(0)) {
            (uint256 price, ) = _getEthUsdPriceResilient();
            usd6Deducted = price > 0 ? (amount * price) / (10 ** (12 + ethUsdFeedDecimals)) : 0;
            (bool ok, ) = payable(to).call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            if (token == address(usdg)) {
                usd6Deducted = amount;
            }
            bool ok = IERC20Minimal(token).transfer(to, amount);
            if (!ok) revert TransferFailed();
        }

        if (usd6Deducted > 0) {
            totalMaintenanceWithdrawnUsd6 += usd6Deducted;
        }

        emit MaintenanceWithdrawn(to, token, amount, usd6Deducted);
    }

    function independenceMet() external view returns (bool) {
        return netCumulativeRevenueUsd6() >= independenceTargetUsd6;
    }

    function independenceProgressBps() external view returns (uint256) {
        uint256 bps = (netCumulativeRevenueUsd6() * BPS_DENOM) / independenceTargetUsd6;
        return bps > BPS_DENOM ? BPS_DENOM : bps;
    }

    function transferGovernance(address newGovernance) external onlyGovernance {
        if (newGovernance == address(0)) revert ZeroAddress();
        pendingGovernance = newGovernance;
        emit GovernanceTransferStaged(governance, newGovernance);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance || pendingGovernance == address(0)) {
            revert NotPendingGovernance();
        }
        address prev = governance;
        governance = pendingGovernance;
        pendingGovernance = address(0);
        emit GovernanceTransferred(prev, governance);
    }
}
