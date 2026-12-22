// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @notice Arbitrum Nitro ArbSys precompile at 0x0000000000000000000000000000000000000064.
///         On Robinhood Chain (4663), block.number returns an L1 block estimate;
///         use arbBlockNumber() for L2 per-block rate limits.
interface IArbSys {
    function arbBlockNumber() external view returns (uint256);
    function arbChainID() external view returns (uint256);
}
