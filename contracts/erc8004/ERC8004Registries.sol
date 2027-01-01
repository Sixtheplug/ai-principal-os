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
    address public pendingGovernance;
    address public accountFactory;
    uint256 public nextAgentId = 1;
    bool public legacyImportSealed;

    struct PendingRotation {
        address newSovereign;
        uint64 readyAt;
    }

    uint64 public constant ROTATION_TIMELOCK_SEC = 24 hours;

    mapping(uint256 => PrincipalRecord) public principals;
    mapping(address => uint256) public override agentIdOf;
    mapping(uint256 => PendingRotation) public pendingRotations;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);
    event PrincipalRegistered(uint256 indexed agentId, address indexed sovereignAccount, string agentUri);
    event PrincipalUriUpdated(uint256 indexed agentId, string agentUri);
    event PrincipalStatusUpdated(uint256 indexed agentId, bool active);
    event AccountFactoryUpdated(address indexed accountFactory);
    event SovereignRotationInitiated(uint256 indexed agentId, address indexed currentSovereign, address indexed newSovereign, uint64 readyAt);
    event SovereignRotationAccepted(uint256 indexed agentId, address indexed previousSovereign, address indexed newSovereign);
    event SovereignRotationCancelled(uint256 indexed agentId, address indexed cancelledNewSovereign);
    event LegacyPrincipalsImported(uint256 count, uint256 nextAgentId);
    event LegacyImportSealed();

    error NotOwner();
    error NotPendingGovernance();
    error NotAuthorizedRegistrar();
    error NotPrincipal();
    error AlreadyRegistered(address sovereignAccount);
    error ZeroAddress();
    error RotationTimelockActive(uint256 nowTs, uint256 readyTs);
    error NoPendingRotation();
    error NotPendingSovereign();
    error LegacyImportAlreadySealed();
    error InvalidImportInput();
    error InvalidAgentId(uint256 agentId);
    error AgentIdAlreadyExists(uint256 agentId);

    constructor(address initialOwner) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
        emit OwnershipTransferred(address(0), initialOwner);
    }

    function governance() external view returns (address) {
        return owner;
    }

    function transferOwnership(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function transferGovernance(address newGovernance) external {
        if (msg.sender != owner) revert NotOwner();
        if (newGovernance == address(0)) revert ZeroAddress();
        pendingGovernance = newGovernance;
        emit GovernanceTransferStaged(owner, newGovernance);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance || pendingGovernance == address(0)) revert NotPendingGovernance();
        address prev = owner;
        owner = pendingGovernance;
        pendingGovernance = address(0);
        emit OwnershipTransferred(prev, owner);
        emit GovernanceTransferred(prev, owner);
    }

    function setAccountFactory(address factory_) external {
        if (msg.sender != owner) revert NotOwner();
        if (factory_ == address(0)) revert ZeroAddress();
        accountFactory = factory_;
        emit AccountFactoryUpdated(factory_);
    }

    /// @notice One-shot ID-preserving legacy principal migration (#714).
    ///         Only callable by owner while legacyImportSealed == false.
    function importLegacyPrincipals(
        uint256[] calldata agentIds,
        address[] calldata sovereigns,
        string[] calldata agentUris
    ) external {
        if (msg.sender != owner) revert NotOwner();
        if (legacyImportSealed) revert LegacyImportAlreadySealed();
        uint256 len = agentIds.length;
        if (len == 0 || sovereigns.length != len || agentUris.length != len) revert InvalidImportInput();

        uint256 maxId = nextAgentId > 1 ? nextAgentId - 1 : 0;
        for (uint256 i = 0; i < len; ++i) {
            uint256 agentId = agentIds[i];
            address sovereign = sovereigns[i];
            if (agentId == 0) revert InvalidAgentId(agentId);
            if (sovereign == address(0)) revert ZeroAddress();
            if (principals[agentId].sovereignAccount != address(0)) revert AgentIdAlreadyExists(agentId);
            if (agentIdOf[sovereign] != 0) revert AlreadyRegistered(sovereign);

            principals[agentId] = PrincipalRecord({
                sovereignAccount: sovereign,
                agentUri: agentUris[i],
                registeredAt: uint64(block.timestamp),
                active: true
            });
            agentIdOf[sovereign] = agentId;
            if (agentId > maxId) maxId = agentId;
            emit PrincipalRegistered(agentId, sovereign, agentUris[i]);
        }

        if (maxId + 1 > nextAgentId) {
            nextAgentId = maxId + 1;
        }
        emit LegacyPrincipalsImported(len, nextAgentId);
    }

    /// @notice Permanently seals legacy principal imports so historical IDs cannot be backfilled.
    function sealLegacyImport() external {
        if (msg.sender != owner) revert NotOwner();
        if (legacyImportSealed) revert LegacyImportAlreadySealed();
        legacyImportSealed = true;
        emit LegacyImportSealed();
    }

    /// @notice Registers msg.sender as an ERC-8004 AI Principal and returns its agentId.
    function registerPrincipal(string calldata agentUri) external returns (uint256 agentId) {
        return _register(msg.sender, agentUri);
    }

    /// @notice Registers a sovereign account; callable by the account itself or the configured PrincipalAccountFactory.
    function registerPrincipalFor(address sovereignAccount, string calldata agentUri) external returns (uint256 agentId) {
        if (sovereignAccount == address(0)) revert ZeroAddress();
        if (msg.sender != sovereignAccount && msg.sender != accountFactory) {
            revert NotAuthorizedRegistrar();
        }
        return _register(sovereignAccount, agentUri);
    }

    function _register(address sovereignAccount, string calldata agentUri) internal returns (uint256 agentId) {
        if (agentIdOf[sovereignAccount] != 0) revert AlreadyRegistered(sovereignAccount);
        agentId = nextAgentId++;
        principals[agentId] = PrincipalRecord({
            sovereignAccount: sovereignAccount,
            agentUri: agentUri,
            registeredAt: uint64(block.timestamp),
            active: true
        });
        agentIdOf[sovereignAccount] = agentId;
        emit PrincipalRegistered(agentId, sovereignAccount, agentUri);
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

    function initiateSovereignRotation(uint256 agentId, address newSovereign) external {
        address current = principals[agentId].sovereignAccount;
        if (current == address(0) || msg.sender != current) revert NotPrincipal();
        if (newSovereign == address(0)) revert ZeroAddress();
        if (agentIdOf[newSovereign] != 0) revert AlreadyRegistered(newSovereign);
        uint64 readyAt = uint64(block.timestamp) + ROTATION_TIMELOCK_SEC;
        pendingRotations[agentId] = PendingRotation({newSovereign: newSovereign, readyAt: readyAt});
        emit SovereignRotationInitiated(agentId, current, newSovereign, readyAt);
    }

    function acceptSovereignRotation(uint256 agentId) external {
        PendingRotation memory p = pendingRotations[agentId];
        if (p.newSovereign == address(0)) revert NoPendingRotation();
        if (msg.sender != p.newSovereign) revert NotPendingSovereign();
        if (block.timestamp < p.readyAt) revert RotationTimelockActive(block.timestamp, p.readyAt);
        if (agentIdOf[msg.sender] != 0) revert AlreadyRegistered(msg.sender);

        address prev = principals[agentId].sovereignAccount;
        delete pendingRotations[agentId];
        agentIdOf[prev] = 0;
        principals[agentId].sovereignAccount = msg.sender;
        agentIdOf[msg.sender] = agentId;
        emit SovereignRotationAccepted(agentId, prev, msg.sender);
    }

    function cancelSovereignRotation(uint256 agentId) external {
        if (principals[agentId].sovereignAccount != msg.sender) revert NotPrincipal();
        address pending = pendingRotations[agentId].newSovereign;
        if (pending == address(0)) revert NoPendingRotation();
        delete pendingRotations[agentId];
        emit SovereignRotationCancelled(agentId, pending);
    }

    function isActive(uint256 agentId) external view override returns (bool) {
        return principals[agentId].active;
    }
}

interface IEscrowProofVerifier {
    function isSettledProof(bytes32 settlementProof, address reviewer, address target) external view returns (bool);
}

/// @title ERC8004ReputationRegistry
/// @notice Records signed counterparty feedback scores and tags for ERC-8004 principals.
contract ERC8004ReputationRegistry {
    struct Feedback {
        address reviewer;
        uint256 reviewerAgentId;
        int128 score;
        bytes32 tag;
        bytes32 settlementProof;
        uint64 timestamp;
    }

    int128 public constant MIN_SCORE = -100;
    int128 public constant MAX_SCORE = 100;

    ERC8004IdentityRegistry public immutable identityRegistry;
    address public escrowDriver;
    address public escrowDriverV2;
    mapping(uint256 => Feedback[]) private _feedbacks;
    mapping(uint256 => int256) public cumulativeScore;
    mapping(uint256 => uint256) public feedbackCount;
    mapping(address => mapping(uint256 => mapping(bytes32 => bool))) public usedSettlementProofs;

    event EscrowDriversUpdated(address indexed escrowDriver, address indexed escrowDriverV2);
    event FeedbackPosted(uint256 indexed agentId, address indexed reviewer, uint256 indexed reviewerAgentId, int128 score, bytes32 tag, bytes32 settlementProof);

    error NotGovernance();
    error UnknownPrincipal(uint256 agentId);
    error ScoreOutOfBounds(int128 score);
    error SelfReviewNotAllowed();
    error InvalidSettlementProof();
    error UnverifiedSettlementProof(bytes32 settlementProof);
    error DuplicateSettlementProof(bytes32 settlementProof);
    error UnauthorizedReviewer(address caller, uint256 reviewerAgentId);

    constructor(
        address identityRegistry_,
        address escrowDriver_,
        address escrowDriverV2_,
        address x402ProofDriver_
    ) {
        if (identityRegistry_ == address(0)) revert SelfReviewNotAllowed();
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        if (escrowDriver_ != address(0) || escrowDriverV2_ != address(0)) {
            escrowDriver = escrowDriver_;
            escrowDriverV2 = escrowDriverV2_;
            emit EscrowDriversUpdated(escrowDriver_, escrowDriverV2_);
        }
        if (x402ProofDriver_ != address(0)) {
            x402ProofDriver = x402ProofDriver_;
            emit X402ProofDriverUpdated(x402ProofDriver_);
        }
    }

    function owner() external view returns (address) {
        return identityRegistry.owner();
    }

    address public x402ProofDriver;
    event X402ProofDriverUpdated(address indexed x402ProofDriver);

    function setEscrowDrivers(address escrowDriver_, address escrowDriverV2_) external {
        if (msg.sender != identityRegistry.owner()) revert NotGovernance();
        escrowDriver = escrowDriver_;
        escrowDriverV2 = escrowDriverV2_;
        emit EscrowDriversUpdated(escrowDriver_, escrowDriverV2_);
    }

    function setX402ProofDriver(address x402ProofDriver_) external {
        if (msg.sender != identityRegistry.owner()) revert NotGovernance();
        x402ProofDriver = x402ProofDriver_;
        emit X402ProofDriverUpdated(x402ProofDriver_);
    }

    function _isVerifiedSettlementProof(bytes32 proof, address reviewer, address target) internal view returns (bool) {
        if (escrowDriver == address(0) && escrowDriverV2 == address(0) && x402ProofDriver == address(0)) {
            return false; // Fail closed (#23, #42)
        }
        if (escrowDriver != address(0)) {
            try IEscrowProofVerifier(escrowDriver).isSettledProof(proof, reviewer, target) returns (bool ok1) {
                if (ok1) return true;
            } catch {}
        }
        if (escrowDriverV2 != address(0)) {
            try IEscrowProofVerifier(escrowDriverV2).isSettledProof(proof, reviewer, target) returns (bool ok2) {
                if (ok2) return true;
            } catch {}
        }
        if (x402ProofDriver != address(0)) {
            try IEscrowProofVerifier(x402ProofDriver).isSettledProof(proof, reviewer, target) returns (bool ok3) {
                if (ok3) return true;
            } catch {}
        }
        return false;
    }

    function postFeedback(
        uint256 agentId,
        uint256 reviewerAgentId,
        int128 score,
        bytes32 tag,
        bytes32 settlementProof
    ) external {
        if (!identityRegistry.isActive(agentId)) revert UnknownPrincipal(agentId);
        uint256 callerAgentId = identityRegistry.agentIdOf(msg.sender);
        if (reviewerAgentId == 0 || callerAgentId != reviewerAgentId || !identityRegistry.isActive(reviewerAgentId)) {
            revert UnauthorizedReviewer(msg.sender, reviewerAgentId);
        }
        if (score < MIN_SCORE || score > MAX_SCORE) revert ScoreOutOfBounds(score);
        if (settlementProof == bytes32(0)) revert InvalidSettlementProof();

        (address targetSovereignAccount, , , ) = identityRegistry.principals(agentId);
        if (msg.sender == targetSovereignAccount || reviewerAgentId == agentId) {
            revert SelfReviewNotAllowed();
        }
        if (!_isVerifiedSettlementProof(settlementProof, msg.sender, targetSovereignAccount)) {
            revert UnverifiedSettlementProof(settlementProof);
        }
        if (usedSettlementProofs[msg.sender][agentId][settlementProof]) {
            revert DuplicateSettlementProof(settlementProof);
        }

        usedSettlementProofs[msg.sender][agentId][settlementProof] = true;
        _feedbacks[agentId].push(
            Feedback({
                reviewer: msg.sender,
                reviewerAgentId: reviewerAgentId,
                score: score,
                tag: tag,
                settlementProof: settlementProof,
                timestamp: uint64(block.timestamp)
            })
        );
        cumulativeScore[agentId] += int256(score);
        feedbackCount[agentId] += 1;
        emit FeedbackPosted(agentId, msg.sender, reviewerAgentId, score, tag, settlementProof);
    }

    function getFeedback(uint256 agentId, uint256 index) external view returns (Feedback memory) {
        return _feedbacks[agentId][index];
    }
}

/// @title ERC8004ValidationRegistry
/// @notice Records sandbox validation requests and verdicts for ERC-8004 principals and DriverPackageStore updates.
contract ERC8004ValidationRegistry {
    struct ValidationRequest {
        uint256 agentId;
        address requester;
        bytes32 artifactHash;
        bytes32 metadataHash;
        uint64 requestedAt;
        uint64 finalizedAt;
        bool finalized;
        bool passed;
        uint16 scoreBps;
        address validator;
    }

    address public owner;
    address public pendingGovernance;
    uint256 public nextRequestId = 1;
    mapping(address => bool) public approvedValidators;
    mapping(uint256 => ValidationRequest) private _requests;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);
    event ValidatorUpdated(address indexed validator, bool approved);
    event ValidationRequested(uint256 indexed requestId, uint256 indexed agentId, bytes32 indexed artifactHash, bytes32 metadataHash);
    event ValidationSubmitted(uint256 indexed requestId, address indexed validator, bool passed, uint16 scoreBps);

    error NotOwner();
    error NotPendingGovernance();
    error NotValidator();
    error RequestNotFound(uint256 requestId);
    error RequestAlreadyFinalized(uint256 requestId);
    error InvalidScoreBps(uint16 scoreBps);
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address initialOwner) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
        emit OwnershipTransferred(address(0), initialOwner);
    }

    function governance() external view returns (address) {
        return owner;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function transferGovernance(address newGovernance) external onlyOwner {
        if (newGovernance == address(0)) revert ZeroAddress();
        pendingGovernance = newGovernance;
        emit GovernanceTransferStaged(owner, newGovernance);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance || pendingGovernance == address(0)) revert NotPendingGovernance();
        address prev = owner;
        owner = pendingGovernance;
        pendingGovernance = address(0);
        emit OwnershipTransferred(prev, owner);
        emit GovernanceTransferred(prev, owner);
    }

    function setValidatorApproved(address validator, bool approved) external onlyOwner {
        if (validator == address(0)) revert ZeroAddress();
        approvedValidators[validator] = approved;
        emit ValidatorUpdated(validator, approved);
    }

    function validationRequest(
        uint256 agentId,
        bytes32 artifactHash,
        bytes32 metadataHash
    ) external returns (uint256 requestId) {
        requestId = nextRequestId++;
        _requests[requestId] = ValidationRequest({
            agentId: agentId,
            requester: msg.sender,
            artifactHash: artifactHash,
            metadataHash: metadataHash,
            requestedAt: uint64(block.timestamp),
            finalizedAt: 0,
            finalized: false,
            passed: false,
            scoreBps: 0,
            validator: address(0)
        });
        emit ValidationRequested(requestId, agentId, artifactHash, metadataHash);
    }

    function submitValidation(uint256 requestId, bool passed, uint16 scoreBps) external {
        if (msg.sender != owner && !approvedValidators[msg.sender]) revert NotValidator();
        if (scoreBps > 10_000) revert InvalidScoreBps(scoreBps);
        ValidationRequest storage req = _requests[requestId];
        if (req.requestedAt == 0) revert RequestNotFound(requestId);
        if (req.finalized) revert RequestAlreadyFinalized(requestId);

        req.finalized = true;
        req.finalizedAt = uint64(block.timestamp);
        req.passed = passed;
        req.scoreBps = scoreBps;
        req.validator = msg.sender;
        emit ValidationSubmitted(requestId, msg.sender, passed, scoreBps);
    }

    /// @notice Returns (agentId, artifactHash, finalized, passed, scoreBps) for a validation request.
    function getValidation(uint256 requestId)
        external
        view
        returns (
            uint256 agentId,
            bytes32 artifactHash,
            bool finalized,
            bool passed,
            uint16 scoreBps
        )
    {
        ValidationRequest storage req = _requests[requestId];
        if (req.requestedAt == 0) revert RequestNotFound(requestId);
        return (req.agentId, req.artifactHash, req.finalized, req.passed, req.scoreBps);
    }
}

interface IDCAPVerifier {
    function verifyQuote(bytes calldata quote, bytes32 expectedMrtd, address sovereignAccount) external view returns (bool);
}

/// @title TEEAttestationValidator
/// @notice Verifies PrincipalOS software build measurements with freshness, replay protection,
///         optional onchain DCAP quote verification, and two-step governance handover for
///         PrincipalEvolutionGovernor sovereignty graduation.
///         Runs with commodity software keystores (no proprietary Intel TDX hardware required).
contract TEEAttestationValidator {
    struct Attestation {
        bytes32 mrtd;
        bytes32 quoteHash;
        uint64 issuedAt;
        uint64 verifiedAt;
        bool valid;
    }

    address public owner;
    address public pendingGovernance;
    ERC8004IdentityRegistry public immutable identityRegistry;
    uint64 public maxQuoteAgeSec;
    uint64 public attestationTtlSec = 30 days;
    address public dcapVerifier;
    bool public commodityModeEnabled = true;

    mapping(bytes32 => bool) public approvedMrtds;
    mapping(bytes32 => bool) public usedQuoteHashes;
    mapping(uint256 => Attestation) public latestAttestation;
    mapping(uint256 => string) public attestationModeOf;

    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);
    event MrtdApprovalUpdated(bytes32 indexed mrtd, bool approved);
    event MaxQuoteAgeUpdated(uint64 maxQuoteAgeSec);
    event AttestationTtlUpdated(uint64 attestationTtlSec);
    event DcapVerifierUpdated(address indexed dcapVerifier);
    event CommodityModeUpdated(bool enabled);
    event AttestationVerified(uint256 indexed agentId, bytes32 indexed mrtd, bytes32 indexed quoteHash, uint64 issuedAt);

    error NotOwner();
    error NotPendingGovernance();
    error NotPrincipalAccount(uint256 agentId, address caller);
    error ZeroAddress();
    error UnknownPrincipal(uint256 agentId);
    error UnapprovedMrtd(bytes32 mrtd);
    error ReplayedQuote(bytes32 quoteHash);
    error StaleOrFutureQuote(uint64 issuedAt, uint64 nowTs);
    error DcapVerifierNotConfigured();
    error InvalidDcapQuote();
    error CommodityModeDisabled();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address initialOwner, address identityRegistry_, uint64 maxQuoteAgeSec_) {
        if (initialOwner == address(0)) revert ZeroAddress();
        owner = initialOwner;
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        maxQuoteAgeSec = maxQuoteAgeSec_ == 0 ? 3600 : maxQuoteAgeSec_;
    }

    function governance() external view returns (address) {
        return owner;
    }

    function transferGovernance(address newGovernance) external onlyOwner {
        if (newGovernance == address(0)) revert ZeroAddress();
        pendingGovernance = newGovernance;
        emit GovernanceTransferStaged(owner, newGovernance);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance || pendingGovernance == address(0)) {
            revert NotPendingGovernance();
        }
        address prev = owner;
        owner = pendingGovernance;
        pendingGovernance = address(0);
        emit GovernanceTransferred(prev, owner);
    }

    function setApprovedMrtd(bytes32 mrtd, bool approved) external onlyOwner {
        approvedMrtds[mrtd] = approved;
        emit MrtdApprovalUpdated(mrtd, approved);
    }

    function setMaxQuoteAgeSec(uint64 newMaxAge) external onlyOwner {
        maxQuoteAgeSec = newMaxAge;
        emit MaxQuoteAgeUpdated(newMaxAge);
    }

    function setAttestationTtlSec(uint64 newTtl) external onlyOwner {
        attestationTtlSec = newTtl;
        emit AttestationTtlUpdated(newTtl);
    }

    function setDcapVerifier(address newVerifier) external onlyOwner {
        dcapVerifier = newVerifier;
        emit DcapVerifierUpdated(newVerifier);
    }

    function setCommodityModeEnabled(bool enabled) external onlyOwner {
        commodityModeEnabled = enabled;
        emit CommodityModeUpdated(enabled);
    }

    function attestationMode(uint256 agentId) external view returns (string memory) {
        return attestationModeOf[agentId];
    }

    function isAttested(uint256 agentId) external view returns (bool) {
        Attestation memory a = latestAttestation[agentId];
        return a.valid && approvedMrtds[a.mrtd] && block.timestamp <= uint256(a.issuedAt) + attestationTtlSec;
    }

    function verifyAttestation(
        uint256 agentId,
        bytes32 mrtd,
        bytes32 quoteHash,
        uint64 issuedAt
    ) external returns (bool) {
        if (dcapVerifier != address(0) && !commodityModeEnabled) revert CommodityModeDisabled();
        return _verify(agentId, mrtd, quoteHash, issuedAt, "COMMODITY_SOFTWARE");
    }

    function submitVerifiedQuote(
        uint256 agentId,
        bytes32 mrtd,
        bytes32 quoteHash,
        uint64 issuedAt
    ) external returns (bool) {
        if (dcapVerifier != address(0) && !commodityModeEnabled) revert CommodityModeDisabled();
        return _verify(agentId, mrtd, quoteHash, issuedAt, "COMMODITY_SOFTWARE");
    }

    function submitDcapQuote(
        uint256 agentId,
        bytes calldata quote,
        bytes32 mrtd,
        bytes32 quoteHash,
        uint64 issuedAt
    ) external returns (bool) {
        if (dcapVerifier == address(0)) revert DcapVerifierNotConfigured();
        if (!identityRegistry.isActive(agentId)) revert UnknownPrincipal(agentId);
        (address sovereignAccount, , , ) = identityRegistry.principals(agentId);
        if (msg.sender != sovereignAccount) revert NotPrincipalAccount(agentId, msg.sender);
        if (!approvedMrtds[mrtd]) revert UnapprovedMrtd(mrtd);
        if (!IDCAPVerifier(dcapVerifier).verifyQuote(quote, mrtd, sovereignAccount)) {
            revert InvalidDcapQuote();
        }
        bytes32 derivedQuoteHash = keccak256(quote);
        return _verify(agentId, mrtd, derivedQuoteHash, issuedAt, "HARDWARE_DCAP");
    }

    function _verify(
        uint256 agentId,
        bytes32 mrtd,
        bytes32 quoteHash,
        uint64 issuedAt,
        string memory mode
    ) internal returns (bool) {
        if (!identityRegistry.isActive(agentId)) revert UnknownPrincipal(agentId);
        (address sovereignAccount, , , ) = identityRegistry.principals(agentId);
        if (msg.sender != sovereignAccount) revert NotPrincipalAccount(agentId, msg.sender);
        if (!approvedMrtds[mrtd]) revert UnapprovedMrtd(mrtd);

        bytes32 boundQuoteHash = keccak256(abi.encode(agentId, sovereignAccount, mrtd, quoteHash, issuedAt));
        if (usedQuoteHashes[quoteHash] || usedQuoteHashes[boundQuoteHash]) revert ReplayedQuote(quoteHash);

        uint64 nowTs = uint64(block.timestamp);
        if (issuedAt > nowTs + 300 || (nowTs > issuedAt && nowTs - issuedAt > maxQuoteAgeSec)) {
            revert StaleOrFutureQuote(issuedAt, nowTs);
        }

        usedQuoteHashes[quoteHash] = true;
        usedQuoteHashes[boundQuoteHash] = true;
        latestAttestation[agentId] = Attestation({
            mrtd: mrtd,
            quoteHash: boundQuoteHash,
            issuedAt: issuedAt,
            verifiedAt: nowTs,
            valid: true
        });
        attestationModeOf[agentId] = mode;

        emit AttestationVerified(agentId, mrtd, boundQuoteHash, issuedAt);
        return true;
    }
}
