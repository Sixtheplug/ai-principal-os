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
/// @notice Immutable 3% OS maintenance + 3% bonding curve revenue router & sovereignty independence gate.
///         Tracks cumulative verified USD revenue (6 decimals) toward independenceTargetUsd6 (10,000 USDG on 4663).
///         Maintenance withdrawals never decrement cumulativeRevenueUsd6.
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
    uint256 public maintenanceFeeRevenueUsd6;
    uint256 public curveFeeRevenueUsd6;

    event RevenueRecorded(
        address indexed payer,
        address indexed asset,
        uint256 rawAmount,
        uint256 usd6Value,
        uint8 indexed bucket,
        uint256 cumulativeRevenueUsd6
    );
    event MaintenanceWithdrawn(address indexed to, address indexed token, uint256 amount);
    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);

    error ZeroAddress();
    error ZeroAmount();
    error InvalidBucket(uint8 bucket);
    error NotGovernance();
    error NotPendingGovernance();
    error InvalidFeedDecimals(uint8 decimals);
    error InvalidEthUsdPrice(int256 answer);
    error StaleEthUsdFeed(uint256 updatedAt, uint256 nowTs);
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

    function _recordEthRevenue(address payer, uint256 ethAmount, uint8 bucket) internal {
        (, int256 answer, , uint256 updatedAt, ) = ethUsdFeed.latestRoundData();
        if (answer <= 0) revert InvalidEthUsdPrice(answer);
        if (updatedAt == 0 || block.timestamp < updatedAt || block.timestamp - updatedAt > ETH_USD_HEARTBEAT_SEC) {
            revert StaleEthUsdFeed(updatedAt, block.timestamp);
        }

        uint256 usd6 = (ethAmount * uint256(answer)) / (10 ** (12 + ethUsdFeedDecimals));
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
    ///         Never decrements cumulativeRevenueUsd6.
    function withdrawMaintenance(address to, address token, uint256 amount) external onlyGovernance {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        if (token == address(0)) {
            (bool ok, ) = payable(to).call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            bool ok = IERC20Minimal(token).transfer(to, amount);
            if (!ok) revert TransferFailed();
        }

        emit MaintenanceWithdrawn(to, token, amount);
    }

    function independenceMet() external view returns (bool) {
        return cumulativeRevenueUsd6 >= independenceTargetUsd6;
    }

    function independenceProgressBps() external view returns (uint256) {
        uint256 bps = (cumulativeRevenueUsd6 * BPS_DENOM) / independenceTargetUsd6;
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
