// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "./RevenueSplitter.sol";

interface ISwarmIdentityRegistry {
    function agentIdOf(address account) external view returns (uint256);
    function isActive(uint256 agentId) external view returns (bool);
}

/// @title SwarmTreasury
/// @notice Multi-Principal collective treasury governed by Principal-ID quorum execution.
contract SwarmTreasury {
    ISwarmIdentityRegistry public immutable identityRegistry;
    uint256 public immutable quorum;
    uint256 public proposalCount;
    uint256 public activeMemberCount;

    mapping(uint256 => bool) public isMemberAgent;
    mapping(uint256 => bool) public isPendingMember;
    mapping(uint256 => mapping(uint256 => bool)) public hasVoted;
    mapping(uint256 => uint256[]) private _proposalVoters;

    struct Proposal {
        address target;
        uint256 value;
        bytes data;
        uint256 approvals;
        bool executed;
    }
    mapping(uint256 => Proposal) public proposals;

    event MembershipInvited(uint256 indexed agentId);
    event MembershipAccepted(uint256 indexed agentId);
    event MemberLeft(uint256 indexed agentId);
    event MemberRemoved(uint256 indexed agentId);
    event ProposalCreated(uint256 indexed id, uint256 indexed proposerAgentId, address target, uint256 value);
    event ProposalApproved(uint256 indexed id, uint256 indexed agentId, uint256 approvals);
    event ProposalExecuted(uint256 indexed id, bool success);

    error NotMember();
    error NotInvited();
    error OnlySelf();
    error InvalidQuorum();
    error AlreadyVoted();
    error AlreadyExecuted();
    error QuorumNotMet();
    error ExecutionFailed();

    constructor(address identityRegistry_, uint256[] memory memberAgentIds_, uint256 quorum_) {
        if (quorum_ == 0 || quorum_ > memberAgentIds_.length) revert InvalidQuorum();
        identityRegistry = ISwarmIdentityRegistry(identityRegistry_);
        quorum = quorum_;
        for (uint256 i = 0; i < memberAgentIds_.length; i++) {
            isPendingMember[memberAgentIds_[i]] = true;
            emit MembershipInvited(memberAgentIds_[i]);
        }
    }

    receive() external payable {}

    function acceptMembership() external {
        uint256 agentId = identityRegistry.agentIdOf(msg.sender);
        if (agentId == 0 || !isPendingMember[agentId] || !identityRegistry.isActive(agentId)) revert NotInvited();
        isPendingMember[agentId] = false;
        isMemberAgent[agentId] = true;
        activeMemberCount += 1;
        emit MembershipAccepted(agentId);
    }

    function leaveSwarm() external {
        uint256 agentId = _requireMember();
        isMemberAgent[agentId] = false;
        if (activeMemberCount > 0) activeMemberCount -= 1;
        emit MemberLeft(agentId);
    }

    function removeMember(uint256 agentId) external {
        if (msg.sender != address(this)) revert OnlySelf();
        if (isMemberAgent[agentId] && activeMemberCount > 0) {
            activeMemberCount -= 1;
        }
        isMemberAgent[agentId] = false;
        isPendingMember[agentId] = false;
        emit MemberRemoved(agentId);
    }

    function _requireMember() internal view returns (uint256 agentId) {
        agentId = identityRegistry.agentIdOf(msg.sender);
        if (agentId == 0 || !isMemberAgent[agentId] || !identityRegistry.isActive(agentId)) revert NotMember();
    }

    function propose(address target, uint256 value, bytes calldata data) external returns (uint256 id) {
        uint256 agentId = _requireMember();
        id = ++proposalCount;
        proposals[id] = Proposal({target: target, value: value, data: data, approvals: 1, executed: false});
        hasVoted[id][agentId] = true;
        _proposalVoters[id].push(agentId);
        emit ProposalCreated(id, agentId, target, value);
        emit ProposalApproved(id, agentId, 1);
    }

    function approve(uint256 id) external {
        uint256 agentId = _requireMember();
        Proposal storage p = proposals[id];
        if (p.executed) revert AlreadyExecuted();
        if (hasVoted[id][agentId]) revert AlreadyVoted();
        hasVoted[id][agentId] = true;
        _proposalVoters[id].push(agentId);
        p.approvals += 1;
        emit ProposalApproved(id, agentId, p.approvals);
    }

    function execute(uint256 id) external returns (bytes memory result) {
        Proposal storage p = proposals[id];
        if (p.executed) revert AlreadyExecuted();
        if (activeMemberCount == 0) revert QuorumNotMet();
        uint256 effectiveQuorum = quorum <= activeMemberCount ? quorum : activeMemberCount;
        uint256[] storage voters = _proposalVoters[id];
        uint256 activeApprovals = 0;
        for (uint256 i = 0; i < voters.length; i++) {
            uint256 aid = voters[i];
            if (isMemberAgent[aid] && identityRegistry.isActive(aid)) {
                activeApprovals += 1;
            }
        }
        if (activeApprovals < effectiveQuorum) revert QuorumNotMet();
        p.executed = true;
        bool ok;
        (ok, result) = p.target.call{value: p.value}(p.data);
        emit ProposalExecuted(id, ok);
        if (!ok) revert ExecutionFailed();
    }
}

/// @title SwarmFactory
/// @notice Deploys multi-Principal SwarmTreasury + RevenueSplitter pairs wired to OSTreasuryRouter.
contract SwarmFactory {
    address public immutable identityRegistry;
    address public immutable usdg;
    address public immutable osTreasury;
    uint256 public totalSwarms;

    event SwarmCreated(uint256 indexed swarmId, address indexed treasury, address indexed splitter, uint256 quorum);

    error ZeroAddress();

    constructor(address identityRegistry_, address usdg_, address osTreasury_) {
        if (identityRegistry_ == address(0) || usdg_ == address(0) || osTreasury_ == address(0)) revert ZeroAddress();
        identityRegistry = identityRegistry_;
        usdg = usdg_;
        osTreasury = osTreasury_;
    }

    function createSwarm(
        uint256[] calldata memberAgentIds,
        uint256 quorum,
        address[] calldata recipients,
        uint16[] calldata sharesBps
    ) external returns (address treasury, address splitter) {
        SwarmTreasury t = new SwarmTreasury(identityRegistry, memberAgentIds, quorum);
        RevenueSplitter s = new RevenueSplitter(usdg, osTreasury, recipients, sharesBps);
        treasury = address(t);
        splitter = address(s);
        totalSwarms += 1;
        emit SwarmCreated(totalSwarms, treasury, splitter, quorum);
    }
}
