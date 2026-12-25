// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "../interfaces/wave3/IExternalLiquidityBridgeDriver.sol";

interface IERC20Bridge {
    function decimals() external view returns (uint8);
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IOSTreasuryBridge {
    function depositUsdgRevenue(uint256 amount, uint8 bucket) external;
}

interface IBridgeAdapter {
    function bridgeOut(
        address token,
        uint256 amount,
        uint256 dstChainId,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) external returns (bytes32 adapterRef);
}

interface INotarizedRegistryBridge {
    function getAsset(address token)
        external
        view
        returns (
            bool notarized,
            bytes32 symbolHash,
            address factory,
            address priceFeed,
            uint256 minMultiplierWad,
            uint256 maxMultiplierWad,
            uint64 notarizedAt
        );
}

interface IChainlinkFeedBridge {
    function latestRoundData()
        external
        view
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint80 answeredInRound
        );

    function decimals() external view returns (uint8);
}

/// @title ExternalLiquidityBridgeDriver (PIP-03, v3.1.0 hardened)
/// @notice Governor-allowlisted outbound liquidity bridging driver calling an explicit typed
///         IBridgeAdapter with the true dstRecipient, enforcing per-principal Chainlink-priced
///         USD18 in-flight exposure caps, oracle/governor-only repatriation clearing, and
///         300 bps fee strictly on realized profit (never gross principal).
contract ExternalLiquidityBridgeDriver is IExternalLiquidityBridgeDriver {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    struct BridgeIntent {
        address principal;
        address asset;
        uint256 amount;
        uint256 amountUsd18;
        uint256 dstChainId;
        address adapter;
        uint256 minAmountOut;
        uint64 deadline;
        bool repatriated;
    }

    address public immutable governor;
    IERC20Bridge public immutable usdg;
    IOSTreasuryBridge public immutable osTreasury;
    INotarizedRegistryBridge public notarizedRegistry;

    uint256 public maxInFlightBps = 2500; // 25% default
    uint256 public nextNonce = 1;
    uint256 public totalFeesRemittedUsdg6;
    address public defaultAdapter;
    bool private _locked;

    mapping(uint256 => bool) public allowedDstChains;
    mapping(address => bool) public allowedBridgeAdapters;
    mapping(uint256 => address) public defaultAdapterForChain;
    mapping(address => bool) public authorizedOracles;
    mapping(address => uint256) public inFlightUsd18ByPrincipal;
    mapping(bytes32 => BridgeIntent) public intents;

    event MaxInFlightBpsUpdated(uint256 newMaxInFlightBps);
    event OracleUpdated(address indexed oracle, bool authorized);
    event NotarizedRegistryUpdated(address indexed registry);
    event DefaultAdapterForChainUpdated(uint256 indexed dstChainId, address indexed adapter);
    event RepatriationSettled(bytes32 indexed intentId, uint256 returnedAmount, uint256 profitFee);

    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error NotGovernor();
    error NotOracleOrGovernor();
    error DstChainNotAllowed(uint256 dstChainId);
    error AdapterNotAllowed(address adapter);
    error DeadlineExpired(uint64 deadline);
    error InFlightCapExceeded(uint256 requestedTotalUsd18, uint256 maxAllowedUsd18);
    error IntentNotFound(bytes32 intentId);
    error AlreadyRepatriated(bytes32 intentId);
    error InvalidBps(uint256 bps);
    error NotarizedRegistryNotConfigured();
    error AssetNotNotarized(address asset);
    error InvalidOraclePrice(address asset, int256 price);

    modifier onlyGovernor() {
        if (msg.sender != governor) revert NotGovernor();
        _;
    }

    modifier onlyOracleOrGovernor() {
        if (msg.sender != governor && !authorizedOracles[msg.sender]) revert NotOracleOrGovernor();
        _;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address governor_, address usdg_, address osTreasury_, address notarizedRegistry_) {
        if (governor_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        governor = governor_;
        usdg = IERC20Bridge(usdg_);
        osTreasury = IOSTreasuryBridge(osTreasury_);
        if (notarizedRegistry_ != address(0)) {
            notarizedRegistry = INotarizedRegistryBridge(notarizedRegistry_);
            emit NotarizedRegistryUpdated(notarizedRegistry_);
        }
    }

    function computeCeilFee(uint256 amount) public pure returns (uint256) {
        if (amount == 0) return 0;
        return (amount * MAINTENANCE_FEE_BPS + (BPS_DENOM - 1)) / BPS_DENOM;
    }

    function setNotarizedRegistry(address registry_) external onlyGovernor {
        if (registry_ == address(0)) revert ZeroAddress();
        notarizedRegistry = INotarizedRegistryBridge(registry_);
        emit NotarizedRegistryUpdated(registry_);
    }

    function setAllowedDstChain(uint256 dstChainId, bool allowed) external override onlyGovernor {
        allowedDstChains[dstChainId] = allowed;
        emit AllowedDstChainUpdated(dstChainId, allowed);
    }

    function setAllowedBridgeAdapter(address adapter, bool allowed) external override onlyGovernor {
        if (adapter == address(0)) revert ZeroAddress();
        allowedBridgeAdapters[adapter] = allowed;
        if (allowed && defaultAdapter == address(0)) {
            defaultAdapter = adapter;
        } else if (!allowed && defaultAdapter == adapter) {
            defaultAdapter = address(0);
        }
        emit AllowedBridgeAdapterUpdated(adapter, allowed);
    }

    function setAdapterForChain(uint256 dstChainId, address adapter) external onlyGovernor {
        if (adapter == address(0)) revert ZeroAddress();
        if (!allowedBridgeAdapters[adapter]) revert AdapterNotAllowed(adapter);
        defaultAdapterForChain[dstChainId] = adapter;
        emit DefaultAdapterForChainUpdated(dstChainId, adapter);
    }

    function setAuthorizedOracle(address oracle, bool authorized) external onlyGovernor {
        if (oracle == address(0)) revert ZeroAddress();
        authorizedOracles[oracle] = authorized;
        emit OracleUpdated(oracle, authorized);
    }

    function setMaxInFlightBps(uint256 newMaxInFlightBps) external onlyGovernor {
        if (newMaxInFlightBps == 0 || newMaxInFlightBps > BPS_DENOM) revert InvalidBps(newMaxInFlightBps);
        maxInFlightBps = newMaxInFlightBps;
        emit MaxInFlightBpsUpdated(newMaxInFlightBps);
    }

    function quoteUsd18(address asset, uint256 amount) external view returns (uint256) {
        return _toUsd18(asset, amount);
    }

    function _toUsd18(address asset, uint256 amount) internal view returns (uint256) {
        if (address(notarizedRegistry) == address(0)) revert NotarizedRegistryNotConfigured();
        (bool notarized, , , address priceFeed, , , ) = notarizedRegistry.getAsset(asset);
        if (!notarized || priceFeed == address(0)) revert AssetNotNotarized(asset);

        (, int256 answer, , , ) = IChainlinkFeedBridge(priceFeed).latestRoundData();
        if (answer <= 0) revert InvalidOraclePrice(asset, answer);

        uint8 feedDec = IChainlinkFeedBridge(priceFeed).decimals();
        uint256 priceUsd18 = feedDec <= 18
            ? uint256(answer) * (10 ** (18 - feedDec))
            : uint256(answer) / (10 ** (feedDec - 18));

        uint8 tokenDec = 18;
        try IERC20Bridge(asset).decimals() returns (uint8 d) {
            tokenDec = d;
        } catch {}

        return (amount * priceUsd18) / (10 ** tokenDec);
    }

    function bridgeOut(
        address asset,
        uint256 amount,
        uint256 dstChainId,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) external override nonReentrant returns (bytes32 intentId) {
        address adapter = defaultAdapterForChain[dstChainId];
        if (adapter == address(0)) adapter = defaultAdapter;
        return _bridgeOutWithAdapter(asset, amount, dstChainId, adapter, dstRecipient, minAmountOut, deadline);
    }

    function bridgeOutWithAdapter(
        address asset,
        uint256 amount,
        uint256 dstChainId,
        address adapter,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) external nonReentrant returns (bytes32 intentId) {
        return _bridgeOutWithAdapter(asset, amount, dstChainId, adapter, dstRecipient, minAmountOut, deadline);
    }

    function _bridgeOutWithAdapter(
        address asset,
        uint256 amount,
        uint256 dstChainId,
        address adapter,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) internal returns (bytes32 intentId) {
        if (asset == address(0) || dstRecipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert DeadlineExpired(deadline);
        if (!allowedDstChains[dstChainId]) revert DstChainNotAllowed(dstChainId);
        if (adapter == address(0) || !allowedBridgeAdapters[adapter]) revert AdapterNotAllowed(adapter);

        uint256 amountUsd18 = _toUsd18(asset, amount);
        uint256 currentBalanceUsd18 = _toUsd18(asset, IERC20Bridge(asset).balanceOf(msg.sender));
        uint256 newInFlightUsd18 = inFlightUsd18ByPrincipal[msg.sender] + amountUsd18;
        uint256 maxAllowedUsd18 = (currentBalanceUsd18 * maxInFlightBps) / BPS_DENOM;
        if (newInFlightUsd18 > maxAllowedUsd18) revert InFlightCapExceeded(newInFlightUsd18, maxAllowedUsd18);

        if (!IERC20Bridge(asset).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        if (!IERC20Bridge(asset).approve(adapter, 0)) revert TransferFailed();
        if (!IERC20Bridge(asset).approve(adapter, amount)) revert TransferFailed();
        IBridgeAdapter(adapter).bridgeOut(asset, amount, dstChainId, dstRecipient, minAmountOut, deadline);
        IERC20Bridge(asset).approve(adapter, 0);

        intentId = keccak256(
            abi.encodePacked(msg.sender, asset, amount, dstChainId, adapter, dstRecipient, nextNonce++, block.timestamp)
        );
        intents[intentId] = BridgeIntent({
            principal: msg.sender,
            asset: asset,
            amount: amount,
            amountUsd18: amountUsd18,
            dstChainId: dstChainId,
            adapter: adapter,
            minAmountOut: minAmountOut,
            deadline: deadline,
            repatriated: false
        });
        inFlightUsd18ByPrincipal[msg.sender] = newInFlightUsd18;

        emit BridgeIntentCreated(0, intentId, asset, amount, dstChainId);
    }

    function confirmRepatriation(bytes32 intentId) external override nonReentrant onlyOracleOrGovernor {
        _clearRepatriation(intentId);
    }

    /// @notice Oracle/governor settles repatriated funds, charging 300 bps only on realized profit (never gross principal).
    function confirmRepatriationWithPayout(bytes32 intentId, uint256 returnedAmount)
        external
        nonReentrant
        onlyOracleOrGovernor
    {
        BridgeIntent storage it = intents[intentId];
        if (it.principal == address(0)) revert IntentNotFound(intentId);
        if (it.repatriated) revert AlreadyRepatriated(intentId);

        if (returnedAmount > 0) {
            if (!IERC20Bridge(it.asset).transferFrom(msg.sender, address(this), returnedAmount)) {
                revert TransferFailed();
            }
        }

        uint256 profit = returnedAmount > it.amount ? returnedAmount - it.amount : 0;
        uint256 fee = computeCeilFee(profit);
        uint256 netToPrincipal = returnedAmount - fee;

        if (fee > 0) {
            if (it.asset == address(usdg)) {
                if (!usdg.approve(address(osTreasury), 0)) revert TransferFailed();
                if (!usdg.approve(address(osTreasury), fee)) revert TransferFailed();
                osTreasury.depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
                totalFeesRemittedUsdg6 += fee;
            } else {
                if (!IERC20Bridge(it.asset).transfer(address(osTreasury), fee)) revert TransferFailed();
            }
        }
        if (netToPrincipal > 0) {
            if (!IERC20Bridge(it.asset).transfer(it.principal, netToPrincipal)) revert TransferFailed();
        }

        _clearRepatriation(intentId);
        emit RepatriationSettled(intentId, returnedAmount, fee);
    }

    function _clearRepatriation(bytes32 intentId) internal {
        BridgeIntent storage it = intents[intentId];
        if (it.principal == address(0)) revert IntentNotFound(intentId);
        if (it.repatriated) revert AlreadyRepatriated(intentId);

        it.repatriated = true;
        if (inFlightUsd18ByPrincipal[it.principal] >= it.amountUsd18) {
            inFlightUsd18ByPrincipal[it.principal] -= it.amountUsd18;
        } else {
            inFlightUsd18ByPrincipal[it.principal] = 0;
        }
        emit RepatriationConfirmed(intentId);
    }
}
