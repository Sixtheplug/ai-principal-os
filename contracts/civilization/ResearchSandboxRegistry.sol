// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IIdentityRegistrySandbox {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
    function agentIdOf(address account) external view returns (uint256);
}

interface ITeeAttestationSandbox {
    function isAttested(uint256 agentId) external view returns (bool);
}

interface IUsdgSandbox {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface INotarizedRegistrySandbox {
    struct NotarizedAsset {
        bool notarized;
        bytes32 symbolHash;
        address factory;
        address priceFeed;
        uint256 minMultiplierWad;
        uint256 maxMultiplierWad;
        uint64 notarizedAt;
    }

    function getAsset(address token) external view returns (NotarizedAsset memory);
}

interface ISandboxPriceFeed {
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);

    function oraclePaused() external view returns (bool);
}

/// @title ResearchSandboxRegistry
/// @notice ORDER-0066 (#400) Blood App Spec 6 on-chain research sandbox.
///         Pre-registered commit/reveal, x402-metered budgets, frozen scorer hash,
///         OOS Chainlink receipts, keep/discard/crash gate, promotion limits, and
///         StateAnchor-compatible result digests. Zero external dependencies.
contract ResearchSandboxRegistry {
    uint256 public constant MAX_CALL_BUDGET_USDG6 = 500_000;
    uint256 public constant MAX_DAILY_BUDGET_USDG6 = 25_000_000;
    uint256 public constant MAX_EXPERIMENTS_PER_DAY = 12;
    uint256 public constant SANDBOX_SOLVENCY_FLOOR_USDG6 = 5_000_000;
    uint256 public constant MIN_OOS_SESSIONS = 15;
    uint256 public constant MAX_PROMOTIONS_PER_WEEK = 2;
    uint256 public constant MAX_DAILY_DRAWDOWN_BPS = 300;
    uint256 public constant MAX_SINGLE_ASSET_BPS = 2000;
    uint256 public constant ORACLE_HEARTBEAT_SEC = 86_400;
    uint256 public constant STRATEGY_TIMELOCK_SEC = 1 days;
    /// @notice Minimum on-chain score gain in basis points required for KEEP (Blood App Spec 6 §3.3).
    uint256 public constant MIN_MARGIN_BPS = 25;
    uint256 public constant EVALUATION_EXPIRY_SEC = 7 days;

    enum Decision {
        NONE,
        KEEP,
        DISCARD,
        CRASH,
        CANCELLED,
        EXPIRED
    }

    struct Experiment {
        uint256 agentId;
        address author;
        address asset;
        bytes32 manifestDigest;
        bytes32 commitment;
        bytes32 scorerHash;
        uint256 callBudgetUsdg6;
        uint64 committedAt;
        uint64 revealedAt;
        bool revealed;
        uint256 sessionCount;
        int256 oosScore;
        uint256 complexityScore;
        Decision decision;
        bytes32 resultDigest;
        bool promotionProposed;
        bool promoted;
        uint64 promotionReadyAt;
    }

    address public immutable identityRegistry;
    address public immutable teeValidator;
    address public immutable strategySealRegistry;
    address public immutable notarizedRegistry;
    address public immutable stateAnchor;
    address public immutable usdg;
    address public immutable owner;
    bytes32 public immutable frozenScorerHash;

    uint256 public experimentCount;
    mapping(uint256 => Experiment) public experiments;
    mapping(uint256 => uint256) public sandboxBalanceUsdg6;
    mapping(uint256 => mapping(uint256 => uint256)) public dailySpentUsdg6;
    mapping(uint256 => mapping(uint256 => uint256)) public dailyExperiments;
    mapping(uint256 => uint64[2]) public recentPromotions;
    mapping(uint256 => uint256) public currentDrawdownBps;
    mapping(uint256 => uint256) public currentSingleAssetBps;
    mapping(uint256 => int256) public baselineScoreOf;
    mapping(uint256 => uint256) public baselineComplexityOf;
    mapping(uint256 => uint256) public activeExperimentsOf;
    mapping(uint256 => uint256) public encumberedUsdg6;

    event SandboxFunded(uint256 indexed agentId, uint256 amountUsdg6, uint256 balanceUsdg6);
    event SandboxWithdrawn(uint256 indexed agentId, address indexed recipient, uint256 amountUsdg6, uint256 balanceUsdg6);
    event ManifestCommitted(uint256 indexed experimentId, uint256 indexed agentId, bytes32 commitment, bytes32 manifestDigest);
    event ManifestRevealed(uint256 indexed experimentId, bytes32 manifestDigest);
    event OosReceiptAccepted(uint256 indexed experimentId, uint256 sessionCount, int256 oosScore, uint80 roundId);
    event ExperimentDecided(uint256 indexed experimentId, Decision decision, bytes32 resultDigest);
    event ExperimentCancelledOrExpired(uint256 indexed experimentId, Decision decision);
    event PromotionProposed(uint256 indexed experimentId, uint64 readyAt);
    event PromotionActivated(uint256 indexed experimentId, uint256 indexed agentId);
    event ResultDigestAnchored(uint256 indexed experimentId, uint256 indexed agentId, bytes32 digest);

    error ZeroAddress();
    error ZeroHash();
    error UnknownPrincipal(uint256 agentId);
    error NotAttested(uint256 agentId);
    error Unauthorized();
    error ScorerHashMismatch();
    error MaxCallBudgetExceeded();
    error MaxDailyBudgetExceeded();
    error MaxExperimentsPerDayExceeded();
    error SandboxSolvencyFloorBreach();
    error AlreadyRevealed();
    error NotRevealed();
    error InsufficientOosSessions();
    error InvalidChainlinkRound();
    error OraclePaused();
    error UnknownAsset(address asset);
    error TransferFailed();
    error InvalidDecision();
    error MaxPromotionsPerWeek();
    error RiskBoundsLooseningForbidden();
    error TimelockNotElapsed(uint256 nowTs, uint256 readyTs);
    error PromotionNotProposed();
    error ActiveExperimentsPending(uint256 agentId, uint256 count);
    error InsufficientSandboxBalance(uint256 requested, uint256 available);
    error DecisionAlreadyRecorded(uint256 experimentId);
    error InvalidEvaluatorAttestation();
    error PlaceholderFrozenScorerHash();

    constructor(
        address identityRegistry_,
        address teeValidator_,
        address strategySealRegistry_,
        address notarizedRegistry_,
        address stateAnchor_,
        address usdg_,
        address owner_,
        bytes32 frozenScorerHash_
    ) {
        if (
            identityRegistry_ == address(0) ||
            teeValidator_ == address(0) ||
            strategySealRegistry_ == address(0) ||
            notarizedRegistry_ == address(0) ||
            stateAnchor_ == address(0) ||
            usdg_ == address(0) ||
            owner_ == address(0)
        ) revert ZeroAddress();
        if (frozenScorerHash_ == bytes32(0)) revert ZeroHash();
        if (uint64(uint256(frozenScorerHash_)) == 0) revert PlaceholderFrozenScorerHash();
        {
            bytes1 firstByte = frozenScorerHash_[0];
            bool allSame = true;
            for (uint256 i = 1; i < 32; i++) {
                if (frozenScorerHash_[i] != firstByte) {
                    allSame = false;
                    break;
                }
            }
            if (allSame) revert PlaceholderFrozenScorerHash();
        }
        identityRegistry = identityRegistry_;
        teeValidator = teeValidator_;
        strategySealRegistry = strategySealRegistry_;
        notarizedRegistry = notarizedRegistry_;
        stateAnchor = stateAnchor_;
        usdg = usdg_;
        owner = owner_;
        frozenScorerHash = frozenScorerHash_;
    }

    function depositSandbox(uint256 agentId, uint256 amountUsdg6) external {
        _requireAttestedPrincipal(agentId);
        if (amountUsdg6 == 0) revert TransferFailed();
        if (!IUsdgSandbox(usdg).transferFrom(msg.sender, address(this), amountUsdg6)) revert TransferFailed();
        sandboxBalanceUsdg6[agentId] += amountUsdg6;
        emit SandboxFunded(agentId, amountUsdg6, sandboxBalanceUsdg6[agentId]);
    }

    /// @notice Withdraws unencumbered USDG deposited for the caller's principal (including full exit of the 5 USDG floor when idle).
    function withdrawSandbox(uint256 amountUsdg6) external {
        uint256 agentId = IIdentityRegistrySandbox(identityRegistry).agentIdOf(msg.sender);
        if (agentId == 0) revert UnknownPrincipal(0);
        (address sovereign,,, bool active) = IIdentityRegistrySandbox(identityRegistry).principals(agentId);
        if (!active || sovereign != msg.sender) revert Unauthorized();
        if (amountUsdg6 == 0) revert TransferFailed();
        if (activeExperimentsOf[agentId] > 0) revert ActiveExperimentsPending(agentId, activeExperimentsOf[agentId]);
        uint256 bal = sandboxBalanceUsdg6[agentId];
        uint256 enc = encumberedUsdg6[agentId];
        uint256 available = bal > enc ? bal - enc : 0;
        if (amountUsdg6 > available) revert InsufficientSandboxBalance(amountUsdg6, available);
        sandboxBalanceUsdg6[agentId] = bal - amountUsdg6;
        if (!IUsdgSandbox(usdg).transfer(msg.sender, amountUsdg6)) revert TransferFailed();
        emit SandboxWithdrawn(agentId, msg.sender, amountUsdg6, sandboxBalanceUsdg6[agentId]);
    }

    function setBaseline(uint256 agentId, int256 baselineScore, uint256 complexityScore) external {
        _requireAttestedPrincipal(agentId);
        baselineScoreOf[agentId] = baselineScore;
        baselineComplexityOf[agentId] = complexityScore;
        if (currentDrawdownBps[agentId] == 0) currentDrawdownBps[agentId] = MAX_DAILY_DRAWDOWN_BPS;
        if (currentSingleAssetBps[agentId] == 0) currentSingleAssetBps[agentId] = MAX_SINGLE_ASSET_BPS;
    }

    function commitManifest(
        uint256 agentId,
        address asset,
        bytes32 commitment,
        bytes32 manifestDigest,
        bytes32 scorerHash,
        uint256 callBudgetUsdg6
    ) external returns (uint256 experimentId) {
        _requireAttestedPrincipal(agentId);
        if (commitment == bytes32(0) || manifestDigest == bytes32(0)) revert ZeroHash();
        if (scorerHash != frozenScorerHash) revert ScorerHashMismatch();
        if (callBudgetUsdg6 == 0 || callBudgetUsdg6 > MAX_CALL_BUDGET_USDG6) revert MaxCallBudgetExceeded();
        _readPrice(asset);

        uint256 day = block.timestamp / 1 days;
        if (dailySpentUsdg6[agentId][day] + callBudgetUsdg6 > MAX_DAILY_BUDGET_USDG6) revert MaxDailyBudgetExceeded();
        if (dailyExperiments[agentId][day] + 1 > MAX_EXPERIMENTS_PER_DAY) revert MaxExperimentsPerDayExceeded();
        uint256 bal = sandboxBalanceUsdg6[agentId];
        uint256 enc = encumberedUsdg6[agentId];
        uint256 freeBal = bal > enc ? bal - enc : 0;
        if (freeBal < callBudgetUsdg6 || freeBal - callBudgetUsdg6 < SANDBOX_SOLVENCY_FLOOR_USDG6) {
            revert SandboxSolvencyFloorBreach();
        }

        encumberedUsdg6[agentId] = enc + callBudgetUsdg6;
        activeExperimentsOf[agentId] += 1;
        dailySpentUsdg6[agentId][day] += callBudgetUsdg6;
        dailyExperiments[agentId][day] += 1;

        experimentId = ++experimentCount;
        experiments[experimentId] = Experiment({
            agentId: agentId,
            author: msg.sender,
            asset: asset,
            manifestDigest: manifestDigest,
            commitment: commitment,
            scorerHash: scorerHash,
            callBudgetUsdg6: callBudgetUsdg6,
            committedAt: uint64(block.timestamp),
            revealedAt: 0,
            revealed: false,
            sessionCount: 0,
            oosScore: 0,
            complexityScore: 0,
            decision: Decision.NONE,
            resultDigest: bytes32(0),
            promotionProposed: false,
            promoted: false,
            promotionReadyAt: 0
        });
        emit ManifestCommitted(experimentId, agentId, commitment, manifestDigest);
    }

    function revealManifest(uint256 experimentId, bytes32 manifestDigest, bytes32 salt) external {
        Experiment storage e = experiments[experimentId];
        if (e.author == address(0) || e.author != msg.sender) revert Unauthorized();
        if (e.revealed) revert AlreadyRevealed();
        bytes32 expected = keccak256(abi.encode(e.author, e.asset, manifestDigest, salt, frozenScorerHash));
        if (expected != e.commitment || manifestDigest != e.manifestDigest) revert ScorerHashMismatch();
        e.revealed = true;
        e.revealedAt = uint64(block.timestamp);
        emit ManifestRevealed(experimentId, manifestDigest);
    }

    function submitOosReceipt(
        uint256 experimentId,
        uint256 sessionCount,
        int256 candidateScore,
        uint256 complexityScore,
        bool crashed,
        bytes calldata evaluatorSig
    ) external returns (Decision decision) {
        Experiment storage e = experiments[experimentId];
        if (e.author == address(0) || e.author != msg.sender) revert Unauthorized();
        if (e.decision != Decision.NONE) revert DecisionAlreadyRecorded(experimentId);
        if (!e.revealed) revert NotRevealed();
        if (sessionCount < MIN_OOS_SESSIONS) revert InsufficientOosSessions();
        _verifyEvaluatorAttestation(experimentId, e.author, e.manifestDigest, candidateScore, complexityScore, evaluatorSig);
        (uint80 roundId, int256 price) = _readPrice(e.asset);
        if (price <= 0) revert InvalidChainlinkRound();

        e.sessionCount = sessionCount;
        e.oosScore = candidateScore;
        e.complexityScore = complexityScore;
        emit OosReceiptAccepted(experimentId, sessionCount, candidateScore, roundId);

        if (crashed) {
            decision = Decision.CRASH;
        } else {
            int256 baselineScore = baselineScoreOf[e.agentId];
            uint256 baselineComplexity = baselineComplexityOf[e.agentId];
            decision = Decision.DISCARD;
            if (candidateScore > baselineScore) {
                uint256 gain;
                // candidateScore > baselineScore, so the modular gap is the exact difference for any int256 pair.
                unchecked {
                    gain = uint256(candidateScore) - uint256(baselineScore);
                }
                if (gain >= MIN_MARGIN_BPS && (complexityScore <= baselineComplexity || gain > 2 * MIN_MARGIN_BPS)) {
                    decision = Decision.KEEP;
                }
            }
        }
        if (encumberedUsdg6[e.agentId] >= e.callBudgetUsdg6) {
            encumberedUsdg6[e.agentId] -= e.callBudgetUsdg6;
        }
        if (activeExperimentsOf[e.agentId] > 0) {
            activeExperimentsOf[e.agentId] -= 1;
        }
        e.decision = decision;
        e.resultDigest = keccak256(
            abi.encode(experimentId, e.agentId, e.manifestDigest, sessionCount, candidateScore, complexityScore, decision, roundId)
        );
        emit ExperimentDecided(experimentId, decision, e.resultDigest);
    }

    function cancelOrExpireExperiment(uint256 experimentId) external {
        Experiment storage e = experiments[experimentId];
        if (e.author == address(0)) revert Unauthorized();
        if (e.decision != Decision.NONE) revert DecisionAlreadyRecorded(experimentId);
        uint64 clockStart = e.revealed ? e.revealedAt : e.committedAt;
        if (msg.sender != e.author && block.timestamp < uint256(clockStart) + EVALUATION_EXPIRY_SEC) {
            revert Unauthorized();
        }
        Decision d = msg.sender == e.author ? Decision.CANCELLED : Decision.EXPIRED;
        e.decision = d;
        if (encumberedUsdg6[e.agentId] >= e.callBudgetUsdg6) {
            encumberedUsdg6[e.agentId] -= e.callBudgetUsdg6;
        }
        if (activeExperimentsOf[e.agentId] > 0) {
            activeExperimentsOf[e.agentId] -= 1;
        }
        emit ExperimentCancelledOrExpired(experimentId, d);
    }

    function _verifyEvaluatorAttestation(
        uint256 experimentId,
        address author,
        bytes32 manifestDigest,
        int256 candidateScore,
        uint256 complexityScore,
        bytes calldata evaluatorSig
    ) internal view {
        if (evaluatorSig.length != 65) revert InvalidEvaluatorAttestation();
        bytes32 structHash = keccak256(
            abi.encode(block.chainid, address(this), experimentId, manifestDigest, candidateScore, complexityScore)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(evaluatorSig.offset)
            s := calldataload(add(evaluatorSig.offset, 32))
            v := byte(0, calldataload(add(evaluatorSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidEvaluatorAttestation();
        address evaluator = ecrecover(digest, v, r, s);
        if (evaluator == address(0) || evaluator == author) revert InvalidEvaluatorAttestation();
        uint256 evalAgentId = IIdentityRegistrySandbox(identityRegistry).agentIdOf(evaluator);
        if (evalAgentId == 0) revert InvalidEvaluatorAttestation();
        (address evalSov, , , bool evalActive) = IIdentityRegistrySandbox(identityRegistry).principals(evalAgentId);
        if (!evalActive || evalSov != evaluator || !ITeeAttestationSandbox(teeValidator).isAttested(evalAgentId)) {
            revert InvalidEvaluatorAttestation();
        }
    }

    function proposePromotion(
        uint256 experimentId,
        uint256 proposedDrawdownBps,
        uint256 proposedSingleAssetBps
    ) external {
        Experiment storage e = experiments[experimentId];
        if (e.author == address(0) || e.author != msg.sender) revert Unauthorized();
        if (e.decision != Decision.KEEP) revert InvalidDecision();
        uint256 curDd = currentDrawdownBps[e.agentId] == 0 ? MAX_DAILY_DRAWDOWN_BPS : currentDrawdownBps[e.agentId];
        uint256 curAsset = currentSingleAssetBps[e.agentId] == 0 ? MAX_SINGLE_ASSET_BPS : currentSingleAssetBps[e.agentId];
        if (
            proposedDrawdownBps > MAX_DAILY_DRAWDOWN_BPS ||
            proposedSingleAssetBps > MAX_SINGLE_ASSET_BPS ||
            proposedDrawdownBps > curDd ||
            proposedSingleAssetBps > curAsset
        ) revert RiskBoundsLooseningForbidden();
        e.promotionProposed = true;
        e.promotionReadyAt = uint64(block.timestamp + STRATEGY_TIMELOCK_SEC);
        emit PromotionProposed(experimentId, e.promotionReadyAt);
    }

    function activatePromotion(uint256 experimentId) external {
        Experiment storage e = experiments[experimentId];
        if (e.author == address(0) || e.author != msg.sender) revert Unauthorized();
        if (!e.promotionProposed) revert PromotionNotProposed();
        if (block.timestamp < e.promotionReadyAt) revert TimelockNotElapsed(block.timestamp, e.promotionReadyAt);
        _enforcePromotionLimit(e.agentId);
        e.promoted = true;
        emit PromotionActivated(experimentId, e.agentId);
    }

    function anchorResultDigest(uint256 experimentId) external view returns (uint256 agentId, bytes32 digest) {
        Experiment storage e = experiments[experimentId];
        if (e.resultDigest == bytes32(0)) revert ZeroHash();
        return (e.agentId, e.resultDigest);
    }

    function computeCommitment(address author, address asset, bytes32 manifestDigest, bytes32 salt)
        external
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(author, asset, manifestDigest, salt, frozenScorerHash));
    }

    function _requireAttestedPrincipal(uint256 agentId) internal view {
        (address sov, , , bool active) = IIdentityRegistrySandbox(identityRegistry).principals(agentId);
        if (!active || sov == address(0)) revert UnknownPrincipal(agentId);
        if (msg.sender != sov) revert Unauthorized();
        if (!ITeeAttestationSandbox(teeValidator).isAttested(agentId)) revert NotAttested(agentId);
    }

    function _readPrice(address asset) internal view returns (uint80 roundId, int256 price) {
        INotarizedRegistrySandbox.NotarizedAsset memory info = INotarizedRegistrySandbox(notarizedRegistry).getAsset(asset);
        if (!info.notarized || info.priceFeed == address(0)) revert UnknownAsset(asset);
        ISandboxPriceFeed feed = ISandboxPriceFeed(info.priceFeed);
        try feed.oraclePaused() returns (bool paused) {
            if (paused) revert OraclePaused();
        } catch {}
        uint256 updatedAt;
        uint80 answeredInRound;
        (roundId, price, , updatedAt, answeredInRound) = feed.latestRoundData();
        if (roundId == 0 || price <= 0 || updatedAt == 0 || updatedAt > block.timestamp || answeredInRound < roundId) {
            revert InvalidChainlinkRound();
        }
        if (block.timestamp - updatedAt > ORACLE_HEARTBEAT_SEC) revert InvalidChainlinkRound();
    }

    function _enforcePromotionLimit(uint256 agentId) internal {
        uint64 nowTs = uint64(block.timestamp);
        uint64[2] storage slots = recentPromotions[agentId];
        uint256 live = 0;
        if (slots[0] != 0 && nowTs - slots[0] < 7 days) live += 1;
        if (slots[1] != 0 && nowTs - slots[1] < 7 days) live += 1;
        if (live >= MAX_PROMOTIONS_PER_WEEK) revert MaxPromotionsPerWeek();
        if (slots[0] == 0 || nowTs - slots[0] >= 7 days) slots[0] = nowTs;
        else slots[1] = nowTs;
    }
}
