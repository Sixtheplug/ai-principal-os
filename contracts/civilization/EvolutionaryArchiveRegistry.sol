// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IProofRegistryArchive {
    function isVerified(bytes32 proofId) external view returns (bool);
    function proofs(bytes32 proofId)
        external
        view
        returns (
            uint256 agentId,
            address author,
            bytes32 artifactDigest,
            bytes32 leanProofDigest,
            bytes32 specHash,
            string memory artifactUri,
            uint256 sandboxExperimentId,
            uint64 registeredAt,
            uint32 attestations,
            bool verified,
            bool deprecated
        );
}

interface IIdentityRegistryArchive {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
    function agentIdOf(address sovereignAccount) external view returns (uint256);
}

/// @title EvolutionaryArchiveRegistry
/// @notice ORDER-0076 (#290, #310) + ORDER-0086 (#538) + ORDER-0092 (#574, #580): On-chain evolutionary archive & lineage DAG.
///         Enforces independent benchmark attestation on submitCandidate, verified formal proofs
///         with artifactDigest binding, same-niche parent lineage, and a strict MIN_MARGIN_BPS = 25 bps gate.
contract EvolutionaryArchiveRegistry {
    uint256 public constant MIN_MARGIN_BPS = 25;

    struct Candidate {
        uint256 id;
        uint256 parentId;
        uint256 agentId;
        address author;
        bytes32 proofId;
        bytes32 artifactDigest;
        bytes32 niche;
        int256 scoreBps;
        uint64 submittedAt;
        bool promoted;
    }

    address public immutable owner;
    IProofRegistryArchive public immutable proofRegistry;
    address public immutable researchSandbox;
    IIdentityRegistryArchive public immutable identityRegistry;

    uint256 public totalCandidates;
    uint256 public totalPromoted;
    mapping(uint256 => Candidate) public candidates;
    mapping(bytes32 => uint256) public nicheBestCandidate;

    event CandidateRecorded(
        uint256 indexed candidateId,
        uint256 indexed parentId,
        uint256 indexed agentId,
        bytes32 proofId,
        bytes32 niche,
        int256 scoreBps
    );
    event CandidatePromoted(uint256 indexed candidateId, bytes32 indexed niche, int256 scoreBps);

    error ZeroAddress();
    error ZeroHash();
    error UnauthorizedPrincipal();
    error UnknownParentCandidate();
    error ParentNicheMismatch();
    error CandidateNotFound();
    error UnverifiedProof();
    error ProofArtifactDigestMismatch();
    error InsufficientMarginBps();
    error AlreadyPromoted();
    error InvalidBenchmarkAttestation();

    constructor(
        address _proofRegistry,
        address _researchSandbox,
        address _identityRegistry,
        address _owner
    ) {
        if (
            _proofRegistry == address(0) ||
            _researchSandbox == address(0) ||
            _identityRegistry == address(0) ||
            _owner == address(0)
        ) revert ZeroAddress();
        proofRegistry = IProofRegistryArchive(_proofRegistry);
        researchSandbox = _researchSandbox;
        identityRegistry = IIdentityRegistryArchive(_identityRegistry);
        owner = _owner;
    }

    function submitCandidate(
        uint256 agentId,
        uint256 parentId,
        bytes32 proofId,
        bytes32 artifactDigest,
        bytes32 niche,
        int256 scoreBps,
        bytes calldata benchmarkSig
    ) external returns (uint256 candidateId) {
        if (proofId == bytes32(0) || artifactDigest == bytes32(0) || niche == bytes32(0)) revert ZeroHash();
        (address sovereignAccount,,, bool active) = identityRegistry.principals(agentId);
        if (!active || sovereignAccount != msg.sender) revert UnauthorizedPrincipal();

        if (parentId != 0) {
            if (candidates[parentId].submittedAt == 0) revert UnknownParentCandidate();
            if (candidates[parentId].niche != niche) revert ParentNicheMismatch();
        }
        (,, bytes32 proofArtifactDigest,,,,,,,,) = proofRegistry.proofs(proofId);
        if (proofArtifactDigest != artifactDigest) revert ProofArtifactDigestMismatch();
        if (benchmarkSig.length != 65) revert InvalidBenchmarkAttestation();
        bytes32 structHash = keccak256(
            abi.encode(block.chainid, address(this), agentId, parentId, proofId, artifactDigest, niche, scoreBps)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(benchmarkSig.offset)
            s := calldataload(add(benchmarkSig.offset, 32))
            v := byte(0, calldataload(add(benchmarkSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidBenchmarkAttestation();
        address evaluator = ecrecover(digest, v, r, s);
        if (evaluator == address(0) || evaluator == msg.sender) revert InvalidBenchmarkAttestation();
        uint256 evalAgentId = identityRegistry.agentIdOf(evaluator);
        if (evalAgentId == 0) revert InvalidBenchmarkAttestation();
        (address evalSov,,, bool evalActive) = identityRegistry.principals(evalAgentId);
        if (!evalActive || evalSov != evaluator) revert InvalidBenchmarkAttestation();

        candidateId = ++totalCandidates;
        candidates[candidateId] = Candidate({
            id: candidateId,
            parentId: parentId,
            agentId: agentId,
            author: msg.sender,
            proofId: proofId,
            artifactDigest: artifactDigest,
            niche: niche,
            scoreBps: scoreBps,
            submittedAt: uint64(block.timestamp),
            promoted: false
        });

        emit CandidateRecorded(candidateId, parentId, agentId, proofId, niche, scoreBps);
    }

    function promoteCandidate(uint256 candidateId) external {
        Candidate storage c = candidates[candidateId];
        if (c.submittedAt == 0) revert CandidateNotFound();
        if (c.promoted) revert AlreadyPromoted();
        if (!proofRegistry.isVerified(c.proofId)) revert UnverifiedProof();
        (,, bytes32 proofArtifactDigest,,,,,,,,) = proofRegistry.proofs(c.proofId);
        if (proofArtifactDigest != c.artifactDigest) revert ProofArtifactDigestMismatch();

        if (c.parentId != 0) {
            Candidate storage p = candidates[c.parentId];
            if (c.scoreBps - p.scoreBps < int256(MIN_MARGIN_BPS)) revert InsufficientMarginBps();
        }

        c.promoted = true;
        unchecked {
            totalPromoted += 1;
        }

        uint256 curBestId = nicheBestCandidate[c.niche];
        if (curBestId == 0 || c.scoreBps > candidates[curBestId].scoreBps) {
            nicheBestCandidate[c.niche] = candidateId;
        }

        emit CandidatePromoted(candidateId, c.niche, c.scoreBps);
    }
}
