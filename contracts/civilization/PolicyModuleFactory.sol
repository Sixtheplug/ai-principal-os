// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";

/// @notice Minimal Chainlink stock price feed interface used for session-window & staleness checks.
interface IPolicyPriceFeed {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title SovereignBrowserPolicyModule
/// @notice Per-Principal sovereign browser policy module deployed by PolicyModuleFactory (#200, #218).
///         Enforces notarized-token Chainlink feed wiring and deterministic on-chain US market
///         session-window / liquidity-window checks (Mon 02:00 - Sat 02:00 CET/CEST approximation in UTC)
///         to prevent off-hours primaryLiquidityOpen drift.
contract SovereignBrowserPolicyModule {
    address public owner;
    NotarizedRegistry public immutable notarizedRegistry;
    uint32 public oracleHeartbeatSec;
    uint16 public offSessionMaxNotionalBps;
    bool public manualLiquidityOverride;
    bool public manualLiquidityOpen;

    mapping(address => address) public tokenFeed;

    event FeedWired(address indexed token, address indexed feed);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event PolicyUpdated(uint32 oracleHeartbeatSec, uint16 offSessionMaxNotionalBps);
    event ManualOverrideUpdated(bool enabled, bool isOpen);

    error Unauthorized();
    error ZeroAddress();
    error TokenNotNotarized(address token);
    error InvalidBps(uint16 bps);

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    constructor(
        address owner_,
        address notarizedRegistry_,
        uint32 oracleHeartbeatSec_,
        uint16 offSessionMaxNotionalBps_
    ) {
        if (owner_ == address(0) || notarizedRegistry_ == address(0)) revert ZeroAddress();
        if (offSessionMaxNotionalBps_ > 10_000) revert InvalidBps(offSessionMaxNotionalBps_);
        owner = owner_;
        notarizedRegistry = NotarizedRegistry(notarizedRegistry_);
        oracleHeartbeatSec = oracleHeartbeatSec_ == 0 ? 3600 : oracleHeartbeatSec_;
        offSessionMaxNotionalBps = offSessionMaxNotionalBps_ == 0 ? 500 : offSessionMaxNotionalBps_;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function registerStockTokenFeed(address token, address feed) external onlyOwner {
        if (token == address(0) || feed == address(0)) revert ZeroAddress();
        if (!notarizedRegistry.isNotarizedAsset(token)) revert TokenNotNotarized(token);
        tokenFeed[token] = feed;
        emit FeedWired(token, feed);
    }

    function updatePolicy(uint32 oracleHeartbeatSec_, uint16 offSessionMaxNotionalBps_) external onlyOwner {
        if (offSessionMaxNotionalBps_ > 10_000) revert InvalidBps(offSessionMaxNotionalBps_);
        oracleHeartbeatSec = oracleHeartbeatSec_ == 0 ? 3600 : oracleHeartbeatSec_;
        offSessionMaxNotionalBps = offSessionMaxNotionalBps_;
        emit PolicyUpdated(oracleHeartbeatSec, offSessionMaxNotionalBps);
    }

    function setManualLiquidityOverride(bool enabled, bool isOpen) external onlyOwner {
        manualLiquidityOverride = enabled;
        manualLiquidityOpen = isOpen;
        emit ManualOverrideUpdated(enabled, isOpen);
    }

    /// @notice Deterministic UTC session-window check: Mon 01:00 UTC .. Sat 01:00 UTC.
    ///         Epoch 1970-01-01 00:00:00 UTC was Thursday (dayIndex = 3).
    function isPrimaryLiquidityOpen(uint256 ts) public view returns (bool) {
        if (manualLiquidityOverride) return manualLiquidityOpen;
        uint256 dayOfWeek = ((ts / 1 days) + 3) % 7; // 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri, 5=Sat, 6=Sun
        uint256 secInDay = ts % 1 days;
        if (dayOfWeek == 0) return secInDay >= 1 hours;
        if (dayOfWeek >= 1 && dayOfWeek <= 4) return true;
        if (dayOfWeek == 5) return secInDay < 1 hours;
        return false;
    }

    function isPrimaryLiquidityOpenNow() external view returns (bool) {
        return isPrimaryLiquidityOpen(block.timestamp);
    }

    function isFeedHealthy(address token, uint256 nowTs) external view returns (bool healthy, int256 price) {
        address feed = tokenFeed[token];
        if (feed == address(0)) {
            feed = notarizedRegistry.getAsset(token).priceFeed;
        }
        if (feed == address(0)) return (false, 0);
        (, int256 answer, , uint256 updatedAt, ) = IPolicyPriceFeed(feed).latestRoundData();
        if (answer <= 0 || updatedAt == 0 || updatedAt > nowTs) return (false, answer);
        if (nowTs - updatedAt > oracleHeartbeatSec) return (false, answer);
        return (true, answer);
    }
}

/// @title PolicyModuleFactory
/// @notice Permissionless factory deploying sovereign-owned SovereignBrowserPolicyModule instances
///         pre-wired with NotarizedRegistry Chainlink feeds (#200, #218).
contract PolicyModuleFactory {
    address public immutable notarizedRegistry;
    uint256 public totalDeployed;
    mapping(address => address) public latestPolicyOf;

    event PolicyModuleDeployed(
        address indexed owner,
        address indexed policyModule,
        uint32 oracleHeartbeatSec,
        uint16 offSessionMaxNotionalBps,
        uint256 feedsWired
    );

    error ZeroAddress();

    constructor(address notarizedRegistry_) {
        if (notarizedRegistry_ == address(0)) revert ZeroAddress();
        notarizedRegistry = notarizedRegistry_;
    }

    function deployPolicyModule(
        address sovereignOwner,
        address[] calldata tokens,
        address[] calldata feeds,
        uint32 oracleHeartbeatSec,
        uint16 offSessionMaxNotionalBps
    ) external returns (address policyModule) {
        if (sovereignOwner == address(0)) revert ZeroAddress();
        require(tokens.length == feeds.length, "LEN_MISMATCH");

        SovereignBrowserPolicyModule mod = new SovereignBrowserPolicyModule(
            address(this),
            notarizedRegistry,
            oracleHeartbeatSec,
            offSessionMaxNotionalBps
        );

        uint256 wired = 0;
        for (uint256 i = 0; i < tokens.length; i++) {
            mod.registerStockTokenFeed(tokens[i], feeds[i]);
            wired += 1;
        }
        mod.transferOwnership(sovereignOwner);

        policyModule = address(mod);
        latestPolicyOf[sovereignOwner] = policyModule;
        totalDeployed += 1;
        emit PolicyModuleDeployed(sovereignOwner, policyModule, oracleHeartbeatSec, offSessionMaxNotionalBps, wired);
    }
}
