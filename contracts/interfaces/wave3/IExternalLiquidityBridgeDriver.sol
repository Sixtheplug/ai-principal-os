// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title IExternalLiquidityBridgeDriver (PIP-03)
/// @notice Minimal Wave-3 interface for governor-allowlisted outbound liquidity
///         bridging and repatriation confirmation with strict slippage/deadline bounds.
///         Preserves 300 bps ceiling-rounded OSTreasuryRouter fees and zero human admin keys.
interface IExternalLiquidityBridgeDriver {
    event BridgeIntentCreated(
        uint256 indexed agentId,
        bytes32 indexed intentId,
        address asset,
        uint256 amount,
        uint256 dstChainId
    );
    event RepatriationConfirmed(bytes32 indexed intentId);
    event AllowedDstChainUpdated(uint256 indexed dstChainId, bool allowed);
    event AllowedBridgeAdapterUpdated(address indexed adapter, bool allowed);

    function bridgeOut(
        address asset,
        uint256 amount,
        uint256 dstChainId,
        address dstRecipient,
        uint256 minAmountOut,
        uint64 deadline
    ) external returns (bytes32 intentId);

    function confirmRepatriation(bytes32 intentId) external;

    function setAllowedDstChain(uint256 dstChainId, bool allowed) external;

    function setAllowedBridgeAdapter(address adapter, bool allowed) external;
}
