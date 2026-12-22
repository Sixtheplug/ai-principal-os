// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface ISequencerUptimeFeed {
    /// @notice Returns (roundId, answer [0=UP, 1=DOWN], startedAt, updatedAt, answeredInRound).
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
}

interface IStockTokenPriceFeed {
    function decimals() external view returns (uint8);
    /// @notice Advisory corporate-action pause flag (NOT enforced onchain by feed; kernel must check).
    function oraclePaused() external view returns (bool);
    /// @notice Returns multiplier-adjusted token price (already includes ERC-8056 uiMultiplier).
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
}

/// @notice Chainlink Data Streams Verifier on Robinhood Chain (0xcE73c8ad08CBDEaCa6078BF0627C8fe0a9a536E7).
interface IDataStreamsVerifier {
    function verify(bytes calldata payload, bytes calldata parameterPayload)
        external
        payable
        returns (bytes memory verifierResponse);
}
