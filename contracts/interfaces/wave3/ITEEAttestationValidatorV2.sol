// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title ITEEAttestationValidatorV2 (PIP-02)
/// @notice Minimal Wave-3 interface adding onchain Intel TDX / DCAP and AMD SEV-SNP
///         attestation verification alongside legacy commodity-runtime cutoffs.
///         Preserves isAttested(uint256) verbatim for full downstream compatibility.
interface ITEEAttestationValidatorV2 {
    event TdxQuoteVerified(uint256 indexed agentId, bytes32 indexed measurement);
    event SevSnpReportVerified(uint256 indexed agentId, bytes32 indexed measurement);
    event MeasurementApprovalUpdated(bytes32 indexed measurement, bool approved);
    event LegacyQuoteCutoffUpdated(uint64 cutoffTimestamp);

    function isAttested(uint256 agentId) external view returns (bool);

    function verifyTdxQuote(
        uint256 agentId,
        bytes calldata rawQuote,
        bytes calldata dcapCollateral
    ) external;

    function verifySevSnpReport(
        uint256 agentId,
        bytes calldata report,
        bytes calldata vcekCertChain
    ) external;

    function setApprovedMeasurement(bytes32 measurement, bool approved) external;

    function setLegacyQuoteCutoff(uint64 cutoffTimestamp) external;
}
