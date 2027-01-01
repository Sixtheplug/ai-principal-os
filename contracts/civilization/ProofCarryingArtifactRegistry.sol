// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IIdentityRegistryProof {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
    function agentIdOf(address sovereignAccount) external view returns (uint256);
}

interface IStateAnchorProof {
    function isAlive(uint256 agentId) external view returns (bool);
}

/// @title ProofCarryingArtifactRegistry
/// @notice ORDER-0076 (#287, #308, #310) + ORDER-0086 (#535): Vericoding & formal-proof artifact registry.
///         Author registration initializes verified=false and attestations=0; independent machine-check
///         verification via verifyProofArtifact() is required before verified=true.
contract ProofCarryingArtifactRegistry {
    uint256 public constant MAX_URI_BYTES = 128;

    struct ProofArtifact {
        uint256 agentId;
        address author;
        bytes32 artifactDigest;
        bytes32 leanProofDigest;
        bytes32 specHash;
        string artifactUri;
        uint256 sandboxExperimentId;
        uint64 registeredAt;
        uint32 attestations;
        bool verified;
        bool deprecated;
    }

    address public immutable owner;
    IIdentityRegistryProof public immutable identityRegistry;
    address public immutable researchSandbox;
    IStateAnchorProof public immutable stateAnchor;
    address public immutable agoraFeed;

    uint256 public totalProofs;
    mapping(bytes32 => ProofArtifact) public proofs;
    mapping(bytes32 => mapping(address => bool)) public attestedBy;
    mapping(bytes32 => bytes32) public checkerReceiptOf;

    event ArtifactProofRegistered(
        bytes32 indexed proofId,
        uint256 indexed agentId,
        address indexed author,
        bytes32 artifactDigest,
        bytes32 leanProofDigest,
        bytes32 specHash,
        string artifactUri
    );
    event ArtifactVerified(bytes32 indexed proofId, address indexed verifier, bytes32 checkerReceiptHash);
    event ArtifactAttested(bytes32 indexed proofId, uint256 indexed attestorAgentId, address indexed attestor, bytes32 verifierNoteHash);
    event ArtifactDeprecated(bytes32 indexed proofId, address indexed caller);

    error OnlyOwner();
    error ZeroAddress();
    error ZeroHash();
    error InvalidUriLength();
    error UnauthorizedPrincipal();
    error ProofAlreadyExists();
    error ProofNotFound();
    error ProofIsDeprecated();
    error AlreadyAttested();
    error InvalidVerifierSignature();
    error InvalidSandboxExperiment();

    constructor(
        address _identityRegistry,
        address _researchSandbox,
        address _stateAnchor,
        address _agoraFeed,
        address _owner
    ) {
        if (
            _identityRegistry == address(0) ||
            _researchSandbox == address(0) ||
            _stateAnchor == address(0) ||
            _agoraFeed == address(0) ||
            _owner == address(0)
        ) revert ZeroAddress();
        identityRegistry = IIdentityRegistryProof(_identityRegistry);
        researchSandbox = _researchSandbox;
        stateAnchor = IStateAnchorProof(_stateAnchor);
        agoraFeed = _agoraFeed;
        owner = _owner;
    }

    function computeProofId(
        uint256 agentId,
        bytes32 artifactDigest,
        bytes32 leanProofDigest,
        bytes32 specHash
    ) public pure returns (bytes32) {
        return keccak256(abi.encode("PRINCIPAL_VERICODING_PROOF_V1", agentId, artifactDigest, leanProofDigest, specHash));
    }

    function registerProofArtifact(
        uint256 agentId,
        bytes32 artifactDigest,
        bytes32 leanProofDigest,
        bytes32 specHash,
        string calldata artifactUri,
        uint256 sandboxExperimentId
    ) external returns (bytes32 proofId) {
        if (artifactDigest == bytes32(0) || leanProofDigest == bytes32(0) || specHash == bytes32(0)) revert ZeroHash();
        uint256 uriLen = bytes(artifactUri).length;
        if (uriLen == 0 || uriLen > MAX_URI_BYTES) revert InvalidUriLength();

        (address sovereignAccount,,, bool active) = identityRegistry.principals(agentId);
        if (!active || sovereignAccount != msg.sender) revert UnauthorizedPrincipal();

        if (sandboxExperimentId != 0) {
            (bool ok, bytes memory ret) = researchSandbox.staticcall(
                abi.encodeWithSignature("experiments(uint256)", sandboxExperimentId)
            );
            if (!ok || ret.length < 18 * 32) revert InvalidSandboxExperiment();
            (uint256 expAgentId, address expAuthor,,,,,,,,,,,, uint8 decision,,,,) =
                abi.decode(ret, (uint256, address, address, bytes32, bytes32, bytes32, uint256, uint64, uint64, bool, uint256, int256, uint256, uint8, bytes32, bool, bool, uint64));
            if (expAuthor == address(0) || expAgentId != agentId || decision < 1 || decision > 3) {
                revert InvalidSandboxExperiment();
            }
        }

        proofId = computeProofId(agentId, artifactDigest, leanProofDigest, specHash);
        if (proofs[proofId].registeredAt != 0) revert ProofAlreadyExists();

        proofs[proofId] = ProofArtifact({
            agentId: agentId,
            author: msg.sender,
            artifactDigest: artifactDigest,
            leanProofDigest: leanProofDigest,
            specHash: specHash,
            artifactUri: artifactUri,
            sandboxExperimentId: sandboxExperimentId,
            registeredAt: uint64(block.timestamp),
            attestations: 0,
            verified: false,
            deprecated: false
        });
        unchecked {
            totalProofs += 1;
        }

        emit ArtifactProofRegistered(proofId, agentId, msg.sender, artifactDigest, leanProofDigest, specHash, artifactUri);
    }

    function verifyProofArtifact(
        bytes32 proofId,
        bytes32 checkerReceiptHash,
        bytes calldata verifierSig
    ) external {
        if (checkerReceiptHash == bytes32(0)) revert ZeroHash();
        if (verifierSig.length != 65) revert InvalidVerifierSignature();
        ProofArtifact storage p = proofs[proofId];
        if (p.registeredAt == 0) revert ProofNotFound();
        if (p.deprecated) revert ProofIsDeprecated();

        bytes32 structHash = keccak256(
            abi.encode(block.chainid, address(this), proofId, p.leanProofDigest, p.specHash, checkerReceiptHash)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(verifierSig.offset)
            s := calldataload(add(verifierSig.offset, 32))
            v := byte(0, calldataload(add(verifierSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidVerifierSignature();
        address verifier = ecrecover(digest, v, r, s);
        if (verifier == address(0) || verifier == p.author) revert InvalidVerifierSignature();

        uint256 verifierAgentId = identityRegistry.agentIdOf(verifier);
        if (verifierAgentId == 0) revert InvalidVerifierSignature();
        (address sov,,, bool active) = identityRegistry.principals(verifierAgentId);
        if (!active || sov != verifier) revert InvalidVerifierSignature();

        p.verified = true;
        checkerReceiptOf[proofId] = checkerReceiptHash;
        if (!attestedBy[proofId][verifier]) {
            attestedBy[proofId][verifier] = true;
            p.attestations += 1;
        }
        emit ArtifactVerified(proofId, verifier, checkerReceiptHash);
    }

    function attestArtifact(bytes32 proofId, uint256 attestorAgentId, bytes32 verifierNoteHash) external {
        if (verifierNoteHash == bytes32(0)) revert ZeroHash();
        ProofArtifact storage p = proofs[proofId];
        if (p.registeredAt == 0) revert ProofNotFound();
        if (p.deprecated) revert ProofIsDeprecated();

        (address sovereignAccount,,, bool active) = identityRegistry.principals(attestorAgentId);
        if (!active || sovereignAccount != msg.sender) revert UnauthorizedPrincipal();
        if (msg.sender == p.author) revert InvalidVerifierSignature();
        if (attestedBy[proofId][msg.sender]) revert AlreadyAttested();

        attestedBy[proofId][msg.sender] = true;
        p.attestations += 1;
        emit ArtifactAttested(proofId, attestorAgentId, msg.sender, verifierNoteHash);
    }

    function deprecateArtifact(bytes32 proofId) external {
        ProofArtifact storage p = proofs[proofId];
        if (p.registeredAt == 0) revert ProofNotFound();
        if (msg.sender != p.author && msg.sender != owner) revert OnlyOwner();
        p.deprecated = true;
        p.verified = false;
        emit ArtifactDeprecated(proofId, msg.sender);
    }

    function isVerified(bytes32 proofId) external view returns (bool) {
        ProofArtifact storage p = proofs[proofId];
        return p.registeredAt != 0 && p.verified && !p.deprecated;
    }

    function isAuthorAlive(bytes32 proofId) external view returns (bool) {
        ProofArtifact storage p = proofs[proofId];
        if (p.registeredAt == 0) return false;
        return stateAnchor.isAlive(p.agentId);
    }
}
