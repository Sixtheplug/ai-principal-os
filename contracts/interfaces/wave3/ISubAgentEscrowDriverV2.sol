// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title ISubAgentEscrowDriverV2 (PIP-01)
/// @notice Minimal Wave-3 interface for trustless agent-to-agent deliverable escrow
///         with challenge windows, dispute arbitration, and ceiling-rounded 300 bps
///         OSTreasuryRouter maintenance fee routing. Zero human admin keys.
interface ISubAgentEscrowDriverV2 {
    event EscrowCreated(
        uint256 indexed escrowId,
        uint256 indexed payerAgentId,
        uint256 indexed subAgentId,
        uint256 amountUsdg6,
        bytes32 specHash,
        uint64 challengeWindowSec,
        uint256 verifierAgentId
    );
    event DeliverableSubmitted(
        uint256 indexed escrowId,
        bytes32 outputHash,
        string artifactUri
    );
    event EscrowSettled(
        uint256 indexed escrowId,
        uint256 netToSubAgentUsdg6,
        uint256 treasuryFeeUsdg6
    );
    event DeliverableDisputed(uint256 indexed escrowId, bytes32 reasonHash);
    event DisputeResolved(uint256 indexed escrowId, bool releaseToSubAgent);

    function createEscrow(
        uint256 subAgentId,
        uint256 amountUsdg6,
        bytes32 specHash,
        uint64 challengeWindowSec,
        uint256 verifierAgentId
    ) external returns (uint256 escrowId);

    function submitDeliverable(
        uint256 escrowId,
        bytes32 outputHash,
        string calldata artifactUri
    ) external;

    function settleEscrow(uint256 escrowId) external;

    function disputeDeliverable(uint256 escrowId, bytes32 reasonHash) external;

    function resolveDispute(uint256 escrowId, bool releaseToSubAgent) external;
}
