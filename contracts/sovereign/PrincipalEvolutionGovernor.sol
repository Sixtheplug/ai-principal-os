// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";
import "../erc8004/ERC8004Registries.sol";
import "./PrincipalAccountFactory.sol";

interface IOSTreasuryRouter {
    function independenceMet() external view returns (bool);
    function governance() external view returns (address);
    function pendingGovernance() external view returns (address);
    function acceptGovernance() external;
}

/// @title PrincipalEvolutionGovernor
/// @notice Capital-weighted, Sybil-proof self-governance for PrincipalOS.
///         Enforces the Constitutional Custody Firewall (cannot target any PrincipalKernel),
///         the OSTreasuryRouter revenue gate (INDEPENDENCE_REVENUE_NOT_MET),
///         and irreversible Proof-of-Self-Governance graduation (burns bootstrapGuardian).
contract PrincipalEvolutionGovernor {
    uint256 public constant WAD = 1e18;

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
    bool public sovereigntyGraduated;
    uint256 public executedProposals;
    uint256 public nextProposalId = 1;

    uint64 public immutable votingPeriodSec;
    uint256 public immutable quorumWeight;
    uint256 public immutable minPrincipalsForGraduation;
    uint256 public immutable minExecutedForGraduation;

    mapping(uint256 => uint256) public verifiedNavUsd18;
    mapping(uint256 => uint256) public activeSolvencyEpochs;
    mapping(uint256 => Proposal) private _proposals;
    mapping(uint256 => mapping(uint256 => bool)) public hasVoted;

    event TelemetrySynced(uint256 indexed agentId, uint256 navUsd18, uint256 solvencyEpochs);
    event ProposalCreated(uint256 indexed proposalId, uint256 indexed proposerAgentId, address indexed target, bytes32 descriptionHash);
    event VoteCast(uint256 indexed proposalId, uint256 indexed voterAgentId, bool support, uint256 weight);
    event ProposalExecuted(uint256 indexed proposalId, address indexed target);
    event SovereigntyGraduated(address indexed burnedGuardian, uint256 totalSpawned, uint256 executedProposals);

    error ZeroAddress();
    error CustodyFirewallViolation(address target);
    error ZeroVotingWeight(uint256 agentId);
    error AlreadyVoted(uint256 proposalId, uint256 agentId);
    error ProposalNotFound(uint256 proposalId);
    error VotingEnded(uint256 proposalId);
    error VotingActive(uint256 proposalId);
    error ProposalAlreadyExecuted(uint256 proposalId);
    error ProposalDefeated(uint256 proposalId, uint256 forVotes, uint256 againstVotes);
    error QuorumNotMet(uint256 proposalId, uint256 forVotes, uint256 quorum);
    error ExecutionFailed(uint256 proposalId);
    error AlreadyGraduated();
    error HandoverIncomplete();
    error GraduationCriteriaUnmet(uint256 principals, uint256 executed);
    error UnauthorizedTelemetry();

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

    function syncPrincipalTelemetry(
        uint256 agentId,
        uint256 navUsd18,
        uint256 solvencyEpochs
    ) external {
        address acct = factory.principalAccountOf(agentId);
        if (msg.sender != acct && (bootstrapGuardian == address(0) || msg.sender != bootstrapGuardian)) {
            revert UnauthorizedTelemetry();
        }
        verifiedNavUsd18[agentId] = navUsd18;
        activeSolvencyEpochs[agentId] = solvencyEpochs;
        emit TelemetrySynced(agentId, navUsd18, solvencyEpochs);
    }

    /// @notice Sybil-proof capital-weighted voting power: floor(sqrt(NAV_USD)) * activeSolvencyEpochs * TEEValid.
    function evolutionWeight(uint256 agentId) public view returns (uint256) {
        if (!identityRegistry.isActive(agentId)) return 0;
        if (!teeValidator.isAttested(agentId)) return 0;
        uint256 epochs = activeSolvencyEpochs[agentId];
        uint256 navUsd = verifiedNavUsd18[agentId] / WAD;
        if (epochs == 0 || navUsd == 0) return 0;
        return _isqrt(navUsd) * epochs;
    }

    function propose(
        uint256 proposerAgentId,
        address target,
        bytes calldata callData,
        bytes32 descriptionHash
    ) external returns (uint256 proposalId) {
        if (target == address(0)) revert ZeroAddress();
        if (factory.isProtectedKernel(target)) revert CustodyFirewallViolation(target);
        if (evolutionWeight(proposerAgentId) == 0) revert ZeroVotingWeight(proposerAgentId);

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
        emit ProposalCreated(proposalId, proposerAgentId, target, descriptionHash);
    }

    function vote(uint256 proposalId, uint256 voterAgentId, bool support) external {
        Proposal storage p = _proposals[proposalId];
        if (p.createdAt == 0) revert ProposalNotFound(proposalId);
        if (block.timestamp > p.votingEndsAt) revert VotingEnded(proposalId);
        if (hasVoted[proposalId][voterAgentId]) revert AlreadyVoted(proposalId, voterAgentId);

        uint256 w = evolutionWeight(voterAgentId);
        if (w == 0) revert ZeroVotingWeight(voterAgentId);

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

    /// @notice Irreversibly verifies the $10,000 USDG independence revenue gate,
    ///         accepts two-step governance handover over Gatekeeper, TEE Validator, and OSTreasuryRouter,
    ///         and burns bootstrapGuardian to address(0).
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

        if (
            gatekeeper.governance() != address(this) ||
            teeValidator.governance() != address(this) ||
            osTreasury.governance() != address(this)
        ) {
            revert HandoverIncomplete();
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
