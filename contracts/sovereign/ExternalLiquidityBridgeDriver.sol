// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "../interfaces/wave3/IExternalLiquidityBridgeDriver.sol";

interface IERC20Bridge {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IOSTreasuryBridge {
    function depositUsdgRevenue(uint256 amount, uint8 bucket) external;
}

/// @title ExternalLiquidityBridgeDriver (PIP-03)
/// @notice Governor-allowlisted outbound liquidity bridging driver with per-principal
///         in-flight exposure caps, ceiling-rounded 300 bps OSTreasuryRouter fees,
///         and explicit repatriation clearing. Zero human admin keys.
contract ExternalLiquidityBridgeDriver is IExternalLiquidityBridgeDriver {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    struct BridgeIntent {
        address principal;
        address asset;
        uint256 netAmount;
        uint256 feeAmount;
        uint256 dstChainId;
        address dstRecipient;
        uint256 minAmountOut;
        uint64 deadline;
        bool repatriated;
    }

    address public immutable governor;
    IERC20Bridge public immutable usdg;
    IOSTreasuryBridge public immutable osTreasury;

    uint256 public maxInFlightBps = 2500; // 25% default
    uint256 public nextNonce = 1;
    uint256 public totalFeesRemittedUsdg6;
    bool private _locked;

    mapping(uint256 => bool) public allowedDstChains;
    mapping(address => bool) public allowedBridgeAdapters;
    mapping(address => uint256) public inFlightByPrincipal;
    mapping(bytes32 => BridgeIntent) public intents;

    event MaxInFlightBpsUpdated(uint256 newMaxInFlightBps);

    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error NotGovernor();
    error DstChainNotAllowed(uint256 dstChainId);
    error AdapterNotAllowed(address adapter);
    error DeadlineExpired(uint64 deadline);
    error InFlightCapExceeded(uint256 requestedTotal, uint256 maxAllowed);
    error IntentNotFound(bytes32 intentId);
    error AlreadyRepatriated(bytes32 intentId);
    error InvalidBps(uint256 bps);

    modifier onlyGovernor() {
        if (msg.sender != governor) revert NotGovernor();
        _;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address governor_, address usdg_, address osTreasury_) {
        if (governor_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) {
            revert ZeroAddress();
        }
        governor = governor_;
        usdg = IERC20Bridge(usdg_);
        osTreasury = IOSTreasuryBridge(osTreasury_);
    }

    receive() external payable {}

    function computeCeilFee(uint256 amount) public pure returns (uint256) {
        if (amount == 0) return 0;
        return (amount * MAINTENANCE_FEE_BPS + (BPS_DENOM - 1)) / BPS_DENOM;
    }

    function setAllowedDstChain(uint256 dstChainId, bool allowed) external override onlyGovernor {
        allowedDstChains[dstChainId] = allowed;
        emit AllowedDstChainUpdated(dstChainId, allowed);
    }

    function setAllowedBridgeAdapter(address adapter, bool allowed) external override onlyGovernor {
        if (adapter == address(0)) revert ZeroAddress();
        allowedBridgeAdapters[adapter] = allowed;
        emit AllowedBridgeAdapterUpdated(adapter, allowed);
    }

    function setMaxInFlightBps(uint256 newMaxInFlightBps) external onlyGovernor {
        if (newMaxInFlightBps == 0 || newMaxInFlightBps > BPS_DENOM) revert InvalidBps(newMaxInFlightBps);
        maxInFlightBps = newMaxInFlightBps;
        emit MaxInFlightBpsUpdated(newMaxInFlightBps);
    }

    function bridgeOut(
        address asset,
        uint256 amount,
        uint256 dstChainId,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) external override nonReentrant returns (bytes32 intentId) {
        if (asset == address(0) || dstRecipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert DeadlineExpired(deadline);
        if (!allowedDstChains[dstChainId]) revert DstChainNotAllowed(dstChainId);
        if (!allowedBridgeAdapters[dstRecipient]) revert AdapterNotAllowed(dstRecipient);

        uint256 currentBalance = IERC20Bridge(asset).balanceOf(msg.sender);
        uint256 newInFlight = inFlightByPrincipal[msg.sender] + amount;
        uint256 maxAllowed = (currentBalance * maxInFlightBps) / BPS_DENOM;
        if (newInFlight > maxAllowed) revert InFlightCapExceeded(newInFlight, maxAllowed);

        if (!IERC20Bridge(asset).transferFrom(msg.sender, address(this), amount)) revert TransferFailed();

        uint256 fee = computeCeilFee(amount);
        uint256 netAmount = amount - fee;

        if (asset == address(usdg) && fee > 0) {
            if (!usdg.approve(address(osTreasury), 0)) revert TransferFailed();
            if (!usdg.approve(address(osTreasury), fee)) revert TransferFailed();
            osTreasury.depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
            totalFeesRemittedUsdg6 += fee;
        } else if (fee > 0) {
            if (!IERC20Bridge(asset).transfer(address(osTreasury), fee)) revert TransferFailed();
        }

        if (netAmount > 0) {
            if (!IERC20Bridge(asset).transfer(dstRecipient, netAmount)) revert TransferFailed();
        }

        intentId = keccak256(
            abi.encodePacked(msg.sender, asset, amount, dstChainId, dstRecipient, nextNonce++, block.timestamp)
        );
        intents[intentId] = BridgeIntent({
            principal: msg.sender,
            asset: asset,
            netAmount: netAmount,
            feeAmount: fee,
            dstChainId: dstChainId,
            dstRecipient: dstRecipient,
            minAmountOut: minAmountOut,
            deadline: deadline,
            repatriated: false
        });
        inFlightByPrincipal[msg.sender] = newInFlight;

        emit BridgeIntentCreated(0, intentId, asset, amount, dstChainId);
    }

    function confirmRepatriation(bytes32 intentId) external override nonReentrant {
        BridgeIntent storage it = intents[intentId];
        if (it.principal == address(0)) revert IntentNotFound(intentId);
        if (it.repatriated) revert AlreadyRepatriated(intentId);
        if (msg.sender != it.principal && msg.sender != it.dstRecipient && msg.sender != governor) {
            revert NotGovernor();
        }

        it.repatriated = true;
        uint256 original = it.netAmount + it.feeAmount;
        if (inFlightByPrincipal[it.principal] >= original) {
            inFlightByPrincipal[it.principal] -= original;
        } else {
            inFlightByPrincipal[it.principal] = 0;
        }
        emit RepatriationConfirmed(intentId);
    }
}
