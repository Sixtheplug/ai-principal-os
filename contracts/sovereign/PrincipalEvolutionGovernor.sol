// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";
import "../erc8004/ERC8004Registries.sol";
import "../interfaces/IERC8056.sol";
import "../interfaces/IChainlinkGuards.sol";
import "../interfaces/IMaintenanceFee.sol";
import "./PrincipalAccountFactory.sol";

interface IOSTreasuryRouter {
    function independenceMet() external view returns (bool);
    function owner() external view returns (address);
    function governance() external view returns (address);
    function pendingGovernance() external view returns (address);
    function acceptGovernance() external;
}

interface IERC20Decimals is IERC20Settlement {
    function decimals() external view returns (uint8);
}

/// @title PrincipalEvolutionGovernor
/// @notice Capital-weighted, Sybil-proof self-governance for PrincipalOS (v3.0.0 P0 hardened).
///         Enforces caller authentication, trustless on-chain NAV & time-gated solvency epochs,
///         post-vote execution timelock, Constitutional Custody Firewall, OSTreasuryRouter revenue
///         gate, and explicit owner()/governance() verification upon sovereignty graduation.
contract PrincipalEvolutionGovernor {
    uint256 public constant WAD = 1e18;
    uint64 public constant EPOCH_DURATION = 1 days;

    struct Proposal {
        uint256 proposerAgentId;
        address target;
        bytes callData;
        bytes32 descriptionHash;
        uint64 createdAt;
        uint64 votingEndsAt;
        uint256 forVotes;
        uint256 againstVotes;
        bool executed;
    }

    PrincipalAccountFactory public immutable factory;
    NotarizedRegistry public immutable gatekeeper;
    TEEAttestationValidator public immutable teeValidator;
    ERC8004IdentityRegistry public immutable identityRegistry;
    IOSTreasuryRouter public immutable osTreasury;

    address public bootstrapGuardian;
    address public ethUsdFeed;
    uint256 public minNavUsd18 = 1e18;
    uint32 public oracleHeartbeatSec = 3600;
    uint64 public executionDelaySec = 1 days;
    bool public sovereigntyGraduated;
    uint256 public executedProposals;
    uint256 public nextProposalId = 1;

    uint64 public immutable votingPeriodSec;
    uint256 public immutable quorumWeight;
    uint256 public immutable minPrincipalsForGraduation;
    uint256 public immutable minExecutedForGraduation;

    mapping(uint256 => uint256) public verifiedNavUsd18;
    mapping(uint256 => uint64) public lastTelemetrySyncAt;
    mapping(uint256 => uint64) public lastVerifiedNavAt;
    mapping(uint256 => uint256) public activeSolvencyEpochs;
    mapping(uint256 => uint64) public lastEpochTickAt;
    mapping(uint256 => Proposal) private _proposals;
    mapping(uint256 => mapping(uint256 => bool)) public hasVoted;
    mapping(uint256 => mapping(uint256 => uint256)) public proposalWeightSnapshot;

    uint256 public constant TELEMETRY_FRESHNESS_SEC = 7 days;
    uint256 public constant MAX_STALE_NAV_AGE_SEC = 7 days;
    uint64 public constant MAX_CRISIS_LEASE_SEC = 7 days;

    struct CrisisLease {
        bytes32 scopeHash;
        uint64 expiresAt;
        bool active;
    }

    mapping(address => CrisisLease) public crisisLeases;
    mapping(uint256 => bool) public telemetryOracleStale;

    error StaleOracleTelemetry();
    error StaleTelemetrySnapshot(uint256 agentId);
    error InvalidCrisisLeaseDuration();

    event TelemetrySynced(uint256 indexed agentId, uint256 navUsd18, uint256 solvencyEpochs);
    event TelemetryStaleFallback(uint256 indexed agentId, uint256 retainedNavUsd18);
    event CrisisLeaseGranted(address indexed coordinator, bytes32 indexed scopeHash, uint64 expiresAt);
    event CrisisLeaseRevoked(address indexed coordinator, bytes32 indexed scopeHash);
    event ProposalCreated(uint256 indexed proposalId, uint256 indexed proposerAgentId, address indexed target, bytes32 descriptionHash);
    event VoteCast(uint256 indexed proposalId, uint256 indexed voterAgentId, bool support, uint256 weight);
    event ProposalExecuted(uint256 indexed proposalId, address indexed target);
    event SovereigntyGraduated(address indexed burnedGuardian, uint256 totalSpawned, uint256 executedProposals);
    event EthUsdFeedUpdated(address indexed feed);
    event MinNavUpdated(uint256 minNavUsd18);
    event ExecutionDelayUpdated(uint64 executionDelaySec);
    event OracleHeartbeatUpdated(uint32 heartbeatSec);

    error ZeroAddress();
    error UnauthorizedPrincipal();
    error CustodyFirewallViolation(address target);
    error ZeroVotingWeight(uint256 agentId);
    error AlreadyVoted(uint256 proposalId, uint256 agentId);
    error ProposalNotFound(uint256 proposalId);
    error VotingEnded(uint256 proposalId);
    error VotingActive(uint256 proposalId);
    error TimelockActive(uint256 proposalId, uint64 readyAt);
    error ProposalAlreadyExecuted(uint256 proposalId);
    error ProposalDefeated(uint256 proposalId, uint256 forVotes, uint256 againstVotes);
    error QuorumNotMet(uint256 proposalId, uint256 forVotes, uint256 quorum);
    error ExecutionFailed(uint256 proposalId);
    error AlreadyGraduated();
    error HandoverIncomplete();
    error GraduationCriteriaUnmet(uint256 principals, uint256 executed);
    error OnlyGovernanceOrGuardian();

    modifier onlyAuthorizedPrincipal(uint256 agentId) {
        address acct = factory.principalAccountOf(agentId);
        (address sov, , , ) = identityRegistry.principals(agentId);
        if (msg.sender == address(0) || (msg.sender != acct && msg.sender != sov)) {
            revert UnauthorizedPrincipal();
        }
        _;
    }

    modifier onlyGovOrGuardian() {
        if (msg.sender != address(this) && (bootstrapGuardian == address(0) || msg.sender != bootstrapGuardian)) {
            revert OnlyGovernanceOrGuardian();
        }
        _;
    }

    constructor(
        address bootstrapGuardian_,
        address factory_,
        address gatekeeper_,
        address teeValidator_,
        address identityRegistry_,
        address osTreasury_,
        uint64 votingPeriodSec_,
        uint256 quorumWeight_,
        uint256 minPrincipalsForGraduation_,
        uint256 minExecutedForGraduation_
    ) {
        if (
            factory_ == address(0) ||
            gatekeeper_ == address(0) ||
            teeValidator_ == address(0) ||
            identityRegistry_ == address(0) ||
            osTreasury_ == address(0)
        ) revert ZeroAddress();

        bootstrapGuardian = bootstrapGuardian_;
        factory = PrincipalAccountFactory(factory_);
        gatekeeper = NotarizedRegistry(gatekeeper_);
        teeValidator = TEEAttestationValidator(teeValidator_);
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        osTreasury = IOSTreasuryRouter(osTreasury_);
        votingPeriodSec = votingPeriodSec_ == 0 ? 1 days : votingPeriodSec_;
        quorumWeight = quorumWeight_;
        minPrincipalsForGraduation = minPrincipalsForGraduation_;
        minExecutedForGraduation = minExecutedForGraduation_;
    }

    function setEthUsdFeed(address feed) external onlyGovOrGuardian {
        ethUsdFeed = feed;
        emit EthUsdFeedUpdated(feed);
    }

    function setMinNavUsd18(uint256 minNav) external onlyGovOrGuardian {
        minNavUsd18 = minNav;
        emit MinNavUpdated(minNav);
    }

    function setExecutionDelaySec(uint64 delaySec) external onlyGovOrGuardian {
        executionDelaySec = delaySec;
        emit ExecutionDelayUpdated(delaySec);
    }

    function setOracleHeartbeatSec(uint32 heartbeatSec) external onlyGovOrGuardian {
        oracleHeartbeatSec = heartbeatSec == 0 ? 3600 : heartbeatSec;
        emit OracleHeartbeatUpdated(oracleHeartbeatSec);
    }

    function grantCrisisLease(address coordinator, bytes32 scopeHash, uint64 durationSec) external onlyGovOrGuardian {
        if (coordinator == address(0)) revert ZeroAddress();
        if (durationSec == 0 || durationSec > MAX_CRISIS_LEASE_SEC) revert InvalidCrisisLeaseDuration();
        uint64 expiresAt = uint64(block.timestamp) + durationSec;
        crisisLeases[coordinator] = CrisisLease({scopeHash: scopeHash, expiresAt: expiresAt, active: true});
        emit CrisisLeaseGranted(coordinator, scopeHash, expiresAt);
    }

    function revokeCrisisLease(address coordinator) external onlyGovOrGuardian {
        CrisisLease storage lease = crisisLeases[coordinator];
        bytes32 scopeHash = lease.scopeHash;
        lease.active = false;
        lease.expiresAt = 0;
        emit CrisisLeaseRevoked(coordinator, scopeHash);
    }

    function isCrisisLeaseActive(address coordinator, bytes32 scopeHash) external view returns (bool) {
        CrisisLease memory lease = crisisLeases[coordinator];
        return lease.active && lease.scopeHash == scopeHash && block.timestamp < lease.expiresAt;
    }

    /// @notice Trustlessly derives navUsd18 on-chain from notarized asset balances + Chainlink feeds
    ///         (plus native ETH via ethUsdFeed) and ticks solvencyEpochs at most +1 per EPOCH_DURATION.
    ///         #620: If an oracle feed is stale/paused and prior verifiedNavUsd18 exists, retains prior NAV
    ///         and updates lastTelemetrySyncAt rather than zeroing earned governance weight.
    function syncPrincipalTelemetry(uint256 agentId) external returns (uint256 navUsd18, uint256 epochs) {
        address acct = factory.principalAccountOf(agentId);
        (address sov, , , ) = identityRegistry.principals(agentId);
        if (acct == address(0) && sov == address(0)) revert UnauthorizedPrincipal();

        bool hadStaleOrPaused;
        (navUsd18, hadStaleOrPaused) = _computeOnchainNavUsd18WithStatus(acct, sov);
        if (hadStaleOrPaused) {
            uint256 priorNav = verifiedNavUsd18[agentId];
            uint64 verifiedAt = lastVerifiedNavAt[agentId];
            if (priorNav == 0 || verifiedAt == 0 || block.timestamp > uint256(verifiedAt) + MAX_STALE_NAV_AGE_SEC) {
                revert StaleOracleTelemetry();
            }
            navUsd18 = priorNav;
            telemetryOracleStale[agentId] = true;
            lastTelemetrySyncAt[agentId] = uint64(block.timestamp);
            emit TelemetryStaleFallback(agentId, priorNav);
            return (navUsd18, activeSolvencyEpochs[agentId]);
        }

        telemetryOracleStale[agentId] = false;
        verifiedNavUsd18[agentId] = navUsd18;
        lastTelemetrySyncAt[agentId] = uint64(block.timestamp);
        lastVerifiedNavAt[agentId] = uint64(block.timestamp);

        epochs = activeSolvencyEpochs[agentId];
        if (navUsd18 >= minNavUsd18 && teeValidator.isAttested(agentId)) {
            uint64 lastTick = lastEpochTickAt[agentId];
            if (lastTick == 0 || block.timestamp >= uint256(lastTick) + EPOCH_DURATION) {
                epochs += 1;
                activeSolvencyEpochs[agentId] = epochs;
                lastEpochTickAt[agentId] = uint64(block.timestamp);
            }
        }

        emit TelemetrySynced(agentId, navUsd18, epochs);
    }

    function _computeOnchainNavUsd18(address acct, address sov) internal view returns (uint256 totalUsd18) {
        (totalUsd18, ) = _computeOnchainNavUsd18WithStatus(acct, sov);
    }

    function _computeOnchainNavUsd18WithStatus(address acct, address sov)
        internal
        view
        returns (uint256 totalUsd18, bool hadStaleOrPaused)
    {
        address[] memory assets = gatekeeper.getNotarizedAssets();
        for (uint256 i = 0; i < assets.length; i++) {
            address token = assets[i];
            NotarizedRegistry.NotarizedAsset memory info = gatekeeper.getAsset(token);
            if (!info.notarized || info.priceFeed == address(0)) continue;

            uint256 bal = 0;
            if (acct != address(0)) {
                try IERC20Decimals(token).balanceOf(acct) returns (uint256 b) { bal += b; } catch {}
            }
            if (sov != address(0) && sov != acct) {
                try IERC20Decimals(token).balanceOf(sov) returns (uint256 b) { bal += b; } catch {}
            }
            if (bal == 0) continue;

            uint256 priceUsd18 = _readFeedUsd18(info.priceFeed);
            if (priceUsd18 == 0) {
                hadStaleOrPaused = true;
                continue;
            }

            uint256 mult = WAD;
            try IERC8056StockToken(token).uiMultiplier() returns (uint256 m) {
                if (m >= info.minMultiplierWad && m <= info.maxMultiplierWad) mult = m;
                else continue;
            } catch {}

            uint8 tokDec = 18;
            try IERC20Decimals(token).decimals() returns (uint8 d) { tokDec = d; } catch {}

            uint256 normalizedBal = tokDec <= 18
                ? bal * (10 ** (18 - tokDec))
                : bal / (10 ** (tokDec - 18));
            uint256 normPrice = (priceUsd18 * mult) / WAD;
            totalUsd18 += (normalizedBal * normPrice) / WAD;
        }

        if (ethUsdFeed != address(0)) {
            uint256 ethBal = 0;
            if (acct != address(0)) ethBal += acct.balance;
            if (sov != address(0) && sov != acct) ethBal += sov.balance;
            if (ethBal > 0) {
                uint256 ethPriceUsd18 = _readFeedUsd18(ethUsdFeed);
                if (ethPriceUsd18 == 0) {
                    hadStaleOrPaused = true;
                } else {
                    totalUsd18 += (ethBal * ethPriceUsd18) / WAD;
                }
            }
        }
    }

    function _readFeedUsd18(address feedAddr) internal view returns (uint256) {
        IStockTokenPriceFeed feed = IStockTokenPriceFeed(feedAddr);
        try feed.oraclePaused() returns (bool isPaused) {
            if (isPaused) return 0;
        } catch {}
        try feed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0) return 0;
            if (updatedAt == 0 || block.timestamp > updatedAt + oracleHeartbeatSec) return 0;
            uint8 dec = 8;
            try feed.decimals() returns (uint8 d) { dec = d; } catch {}
            return dec <= 18
                ? uint256(answer) * (10 ** (18 - dec))
                : uint256(answer) / (10 ** (dec - 18));
        } catch {
            return 0;
        }
    }

    /// @notice Sybil-proof capital-weighted voting power: floor(sqrt(NAV_USD)) * activeSolvencyEpochs * TEEValid.
    function evolutionWeight(uint256 agentId) public view returns (uint256) {
        if (!identityRegistry.isActive(agentId)) return 0;
        if (!teeValidator.isAttested(agentId)) return 0;
        if (telemetryOracleStale[agentId]) {
            uint64 verifiedAt = lastVerifiedNavAt[agentId];
            if (verifiedAt == 0 || block.timestamp > uint256(verifiedAt) + MAX_STALE_NAV_AGE_SEC) {
                return 0;
            }
        }
        uint256 epochs = activeSolvencyEpochs[agentId];
        uint256 navUsd = verifiedNavUsd18[agentId] / WAD;
        if (epochs == 0 || navUsd == 0) return 0;
        return _isqrt(navUsd) * epochs;
    }

    function _requireFreshTelemetry(uint256 agentId) internal view {
        uint64 syncedAt = lastTelemetrySyncAt[agentId];
        uint64 verifiedAt = lastVerifiedNavAt[agentId];
        if (
            syncedAt == 0 ||
            block.timestamp > uint256(syncedAt) + TELEMETRY_FRESHNESS_SEC ||
            verifiedAt == 0 ||
            block.timestamp > uint256(verifiedAt) + MAX_STALE_NAV_AGE_SEC
        ) {
            revert StaleTelemetrySnapshot(agentId);
        }
    }

    function propose(
        uint256 proposerAgentId,
        address target,
        bytes calldata callData,
        bytes32 descriptionHash
    ) external onlyAuthorizedPrincipal(proposerAgentId) returns (uint256 proposalId) {
        if (target == address(0)) revert ZeroAddress();
        if (factory.isProtectedKernel(target)) revert CustodyFirewallViolation(target);
        _requireFreshTelemetry(proposerAgentId);
        uint256 proposerWeight = evolutionWeight(proposerAgentId);
        if (proposerWeight == 0) revert ZeroVotingWeight(proposerAgentId);

        proposalId = nextProposalId++;
        uint64 nowTs = uint64(block.timestamp);
        _proposals[proposalId] = Proposal({
            proposerAgentId: proposerAgentId,
            target: target,
            callData: callData,
            descriptionHash: descriptionHash,
            createdAt: nowTs,
            votingEndsAt: nowTs + votingPeriodSec,
            forVotes: 0,
            againstVotes: 0,
            executed: false
        });
        proposalWeightSnapshot[proposalId][proposerAgentId] = proposerWeight;
        emit ProposalCreated(proposalId, proposerAgentId, target, descriptionHash);
    }

    function vote(
        uint256 proposalId,
        uint256 voterAgentId,
        bool support
    ) external onlyAuthorizedPrincipal(voterAgentId) {
        Proposal storage p = _proposals[proposalId];
        if (p.createdAt == 0) revert ProposalNotFound(proposalId);
        if (block.timestamp > p.votingEndsAt) revert VotingEnded(proposalId);
        if (hasVoted[proposalId][voterAgentId]) revert AlreadyVoted(proposalId, voterAgentId);

        uint256 w = proposalWeightSnapshot[proposalId][voterAgentId];
        if (w == 0) {
            _requireFreshTelemetry(voterAgentId);
            w = evolutionWeight(voterAgentId);
            if (w == 0) revert ZeroVotingWeight(voterAgentId);
            proposalWeightSnapshot[proposalId][voterAgentId] = w;
        }

        hasVoted[proposalId][voterAgentId] = true;
        if (support) p.forVotes += w;
        else p.againstVotes += w;

        emit VoteCast(proposalId, voterAgentId, support, w);
    }

    function execute(uint256 proposalId) external returns (bytes memory result) {
        Proposal storage p = _proposals[proposalId];
        if (p.createdAt == 0) revert ProposalNotFound(proposalId);
        if (p.executed) revert ProposalAlreadyExecuted(proposalId);
        if (block.timestamp <= p.votingEndsAt) revert VotingActive(proposalId);
        uint64 readyAt = p.votingEndsAt + executionDelaySec;
        if (block.timestamp < readyAt) revert TimelockActive(proposalId, readyAt);
        if (factory.isProtectedKernel(p.target)) revert CustodyFirewallViolation(p.target);
        if (p.forVotes < quorumWeight) revert QuorumNotMet(proposalId, p.forVotes, quorumWeight);
        if (p.forVotes <= p.againstVotes) revert ProposalDefeated(proposalId, p.forVotes, p.againstVotes);

        p.executed = true;
        bool ok;
        (ok, result) = p.target.call(p.callData);
        if (!ok) revert ExecutionFailed(proposalId);

        executedProposals += 1;
        emit ProposalExecuted(proposalId, p.target);
    }

    function getProposal(uint256 proposalId) external view returns (Proposal memory) {
        return _proposals[proposalId];
    }

    address public validationRegistry;
    address public driverPackageStore;
    error IncompleteGovernanceHandover();

    function setGraduationTargets(address validationRegistry_, address driverPackageStore_) external {
        if (msg.sender != bootstrapGuardian || sovereigntyGraduated) revert OnlyGovernanceOrGuardian();
        if (validationRegistry_ == address(0) || driverPackageStore_ == address(0)) revert ZeroAddress();
        validationRegistry = validationRegistry_;
        driverPackageStore = driverPackageStore_;
    }

    function _ownerOf(address target) internal view returns (address o) {
        if (target == address(0)) return address(0);
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSignature("owner()"));
        if (ok && data.length >= 32) {
            o = abi.decode(data, (address));
        }
    }

    /// @notice Irreversibly verifies the $10,000 USDG independence revenue gate,
    ///         accepts two-step governance handover, confirms owner() == address(this) across all 6
    ///         core contracts, and burns bootstrapGuardian to address(0).
    function graduateToFullSovereignty() external {
        if (sovereigntyGraduated) revert AlreadyGraduated();
        require(osTreasury.independenceMet(), "INDEPENDENCE_REVENUE_NOT_MET");

        if (gatekeeper.pendingGovernance() == address(this)) {
            gatekeeper.acceptGovernance();
        }
        if (teeValidator.pendingGovernance() == address(this)) {
            teeValidator.acceptGovernance();
        }
        if (osTreasury.pendingGovernance() == address(this)) {
            osTreasury.acceptGovernance();
        }
        // Safe try/catch auto-accept for identityRegistry in future deployments (#126)
        (bool idPendOk, bytes memory idPendData) =
            address(identityRegistry).staticcall(abi.encodeWithSignature("pendingGovernance()"));
        if (idPendOk && idPendData.length >= 32 && abi.decode(idPendData, (address)) == address(this)) {
            (bool idAccOk,) = address(identityRegistry).call(abi.encodeWithSignature("acceptGovernance()"));
            if (!idAccOk) revert IncompleteGovernanceHandover();
        }

        if (
            gatekeeper.owner() != address(this) ||
            teeValidator.owner() != address(this) ||
            osTreasury.owner() != address(this) ||
            _ownerOf(address(identityRegistry)) != address(this) ||
            validationRegistry == address(0) ||
            driverPackageStore == address(0) ||
            _ownerOf(validationRegistry) != address(this) ||
            _ownerOf(driverPackageStore) != address(this)
        ) {
            revert IncompleteGovernanceHandover();
        }

        uint256 spawned = factory.totalSpawned();
        if (spawned < minPrincipalsForGraduation || executedProposals < minExecutedForGraduation) {
            revert GraduationCriteriaUnmet(spawned, executedProposals);
        }

        address burned = bootstrapGuardian;
        sovereigntyGraduated = true;
        bootstrapGuardian = address(0);
        emit SovereigntyGraduated(burned, spawned, executedProposals);
    }

    function _isqrt(uint256 x) internal pure returns (uint256 y) {
        if (x == 0) return 0;
        uint256 z = (x + 1) / 2;
        y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
    }
}
