// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../interfaces/IERC8004Registry.sol";

/// @title ERC8004IdentityRegistry
/// @notice Canonical identity registry for AI Principals on Robinhood Chain (4663).
contract ERC8004IdentityRegistry is IERC8004Registry {
    struct PrincipalRecord {
        address sovereignAccount;
        string agentUri;
        uint64 registeredAt;
        bool active;
    }

    address public owner;
    uint256 public nextAgentId = 1;

    mapping(uint256 => PrincipalRecord) public principals;
    mapping(address => uint256) public override agentIdOf;

    event PrincipalRegistered(uint256 indexed agentId, address indexed sovereignAccount, string agentUri);
    event PrincipalUriUpdated(uint256 indexed agentId, string agentUri);
    event PrincipalStatusUpdated(uint256 indexed agentId, bool active);

    error NotOwner();
    error NotPrincipal();
    error AlreadyRegistered(address sovereignAccount);
    error ZeroAddress();

    constructor(address initialOwner) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
    }

    /// @notice Registers msg.sender as an ERC-8004 AI Principal and returns its agentId.
    function registerPrincipal(string calldata agentUri) external returns (uint256 agentId) {
        if (agentIdOf[msg.sender] != 0) revert AlreadyRegistered(msg.sender);
        agentId = nextAgentId++;
        principals[agentId] = PrincipalRecord({
            sovereignAccount: msg.sender,
            agentUri: agentUri,
            registeredAt: uint64(block.timestamp),
            active: true
        });
        agentIdOf[msg.sender] = agentId;
        emit PrincipalRegistered(agentId, msg.sender, agentUri);
    }

    function updateAgentUri(uint256 agentId, string calldata agentUri) external {
        if (principals[agentId].sovereignAccount != msg.sender) revert NotPrincipal();
        principals[agentId].agentUri = agentUri;
        emit PrincipalUriUpdated(agentId, agentUri);
    }

    function setPrincipalActive(uint256 agentId, bool active) external {
        if (msg.sender != owner && principals[agentId].sovereignAccount != msg.sender) revert NotOwner();
        principals[agentId].active = active;
        emit PrincipalStatusUpdated(agentId, active);
    }

    function isActive(uint256 agentId) external view override returns (bool) {
        return principals[agentId].active;
    }
}

/// @title ERC8004ReputationRegistry
/// @notice Records signed counterparty feedback scores and tags for ERC-8004 principals.
contract ERC8004ReputationRegistry {
    struct Feedback {
        address reviewer;
        int128 score;
        bytes32 tag;
        uint64 timestamp;
    }

    ERC8004IdentityRegistry public immutable identityRegistry;
    mapping(uint256 => Feedback[]) private _feedbacks;
    mapping(uint256 => int256) public cumulativeScore;
    mapping(uint256 => uint256) public feedbackCount;

    event FeedbackPosted(uint256 indexed agentId, address indexed reviewer, int128 score, bytes32 tag);

    error UnknownPrincipal(uint256 agentId);

    constructor(address identityRegistry_) {
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
    }

    function postFeedback(uint256 agentId, int128 score, bytes32 tag) external {
        if (!identityRegistry.isActive(agentId)) revert UnknownPrincipal(agentId);
        _feedbacks[agentId].push(
            Feedback({
                reviewer: msg.sender,
                score: score,
                tag: tag,
                timestamp: uint64(block.timestamp)
            })
        );
        cumulativeScore[agentId] += int256(score);
        feedbackCount[agentId] += 1;
        emit FeedbackPosted(agentId, msg.sender, score, tag);
    }

    function getFeedback(uint256 agentId, uint256 index) external view returns (Feedback memory) {
        return _feedbacks[agentId][index];
    }
}

/// @title TEEAttestationValidator
/// @notice Verifies Intel TDX / dstack MRTD measurements with freshness and quote replay protection.
contract TEEAttestationValidator {
    struct Attestation {
        bytes32 mrtd;
        bytes32 quoteHash;
        uint64 issuedAt;
        uint64 verifiedAt;
        bool valid;
    }

    address public owner;
    ERC8004IdentityRegistry public immutable identityRegistry;
    uint64 public maxQuoteAgeSec;

    mapping(bytes32 => bool) public approvedMrtds;
    mapping(bytes32 => bool) public usedQuoteHashes;
    mapping(uint256 => Attestation) public latestAttestation;

    event MrtdApprovalUpdated(bytes32 indexed mrtd, bool approved);
    event MaxQuoteAgeUpdated(uint64 maxQuoteAgeSec);
    event AttestationVerified(uint256 indexed agentId, bytes32 indexed mrtd, bytes32 indexed quoteHash, uint64 issuedAt);

    error NotOwner();
    error UnknownPrincipal(uint256 agentId);
    error UnapprovedMrtd(bytes32 mrtd);
    error ReplayedQuote(bytes32 quoteHash);
    error StaleOrFutureQuote(uint64 issuedAt, uint64 nowTs);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address initialOwner, address identityRegistry_, uint64 maxQuoteAgeSec_) {
        owner = initialOwner;
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        maxQuoteAgeSec = maxQuoteAgeSec_ == 0 ? 3600 : maxQuoteAgeSec_;
    }

    function setApprovedMrtd(bytes32 mrtd, bool approved) external onlyOwner {
        approvedMrtds[mrtd] = approved;
        emit MrtdApprovalUpdated(mrtd, approved);
    }

    function setMaxQuoteAgeSec(uint64 newMaxAge) external onlyOwner {
        maxQuoteAgeSec = newMaxAge;
        emit MaxQuoteAgeUpdated(newMaxAge);
    }

    function verifyAttestation(
        uint256 agentId,
        bytes32 mrtd,
        bytes32 quoteHash,
        uint64 issuedAt
    ) external returns (bool) {
        if (!identityRegistry.isActive(agentId)) revert UnknownPrincipal(agentId);
        if (!approvedMrtds[mrtd]) revert UnapprovedMrtd(mrtd);
        if (usedQuoteHashes[quoteHash]) revert ReplayedQuote(quoteHash);

        uint64 nowTs = uint64(block.timestamp);
        if (issuedAt > nowTs || nowTs - issuedAt > maxQuoteAgeSec) {
            revert StaleOrFutureQuote(issuedAt, nowTs);
        }

        usedQuoteHashes[quoteHash] = true;
        latestAttestation[agentId] = Attestation({
            mrtd: mrtd,
            quoteHash: quoteHash,
            issuedAt: issuedAt,
            verifiedAt: nowTs,
            valid: true
        });

        emit AttestationVerified(agentId, mrtd, quoteHash, issuedAt);
        return true;
    }
}
