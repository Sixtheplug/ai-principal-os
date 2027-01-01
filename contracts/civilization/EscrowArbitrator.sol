// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IArbERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IArbTaskOrderbook {
    /// @return state enum value (0=OPEN, 1=SUBMITTED, 2=DISPUTED, 3=SETTLED, 4=REFUNDED, 5=CANCELED)
    function getTaskState(uint256 taskId) external view returns (uint8 state);
    function disputedAt(uint256 taskId) external view returns (uint64);
    function tasks(uint256 taskId)
        external
        view
        returns (
            address employer,
            address worker,
            uint256 rewardUsdg,
            bytes32 specHash,
            bytes32 deliverableHash,
            uint64 challengeWindowSec,
            uint64 submittedAt,
            uint8 state
        );
}

/// @title EscrowArbitrator
/// @notice Staked jury dispute resolver for TaskOrderbook escrows (hardened #303, #529).
///         - Enforces strict vote-lock on unstake() while a juror participates in unresolved disputes.
///         - Enforces both minimum votingDuration AND minQuorum before resolveDispute() finalizes.
///         - Verifies live TaskOrderbook task state == DISPUTED (2) in castVote() and resolveDispute().
///         - Blocks employer and worker parties from voting on their own dispute (#529).
contract EscrowArbitrator {
    uint8 private constant TASK_STATE_DISPUTED = 2;

    IArbERC20 public immutable usdg;
    address public immutable osTreasury;
    uint256 public immutable minJurorStake;
    uint256 public immutable slashBps;
    uint256 public immutable minQuorum;
    uint64 public immutable votingDuration;
    address public taskOrderbook;
    address public owner;

    uint256 public constant MIN_JURORS = 2;

    mapping(address => uint256) public jurorStake;
    mapping(address => uint256) public activeVotes;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    mapping(uint256 => uint256) public votesForWorker;
    mapping(uint256 => uint256) public votesForEmployer;
    mapping(uint256 => uint64) public votingOpenedAt;
    mapping(uint256 => address[]) public voters;
    mapping(uint256 => uint256) public votersCount;
    mapping(uint256 => mapping(address => bool)) public voteChoiceWorker;
    mapping(uint256 => bool) public disputeResolved;
    mapping(uint256 => bool) public disputeAwardedWorker;

    event TaskOrderbookBound(address indexed orderbook);
    event JurorStaked(address indexed juror, uint256 amount, uint256 totalStake);
    event JurorUnstaked(address indexed juror, uint256 amount);
    event DisputeVoteCast(uint256 indexed taskId, address indexed juror, bool awardWorker);
    event DisputeResolved(uint256 indexed taskId, bool awardWorker, uint256 slashedTotal);

    error ZeroAddress();
    error Unauthorized();
    error OrderbookAlreadyBound();
    error InsufficientStake();
    error StakeLockedByActiveVote();
    error TaskNotDisputed();
    error PartyCannotVote();
    error AlreadyVoted();
    error AlreadyResolved();
    error VotingWindowActive();
    error QuorumNotMet();
    error QuorumAlreadyMet();
    error TransferFailed();

    constructor(
        address usdg_,
        address osTreasury_,
        uint256 minJurorStake_,
        uint256 slashBps_,
        uint256 minQuorum_,
        uint64 votingDuration_
    ) {
        if (usdg_ == address(0) || osTreasury_ == address(0)) revert ZeroAddress();
        require(slashBps_ <= 5000, "SLASH_CAP");
        require(minQuorum_ >= 1, "MIN_QUORUM");
        require(votingDuration_ >= 60, "MIN_VOTING_WINDOW");
        usdg = IArbERC20(usdg_);
        osTreasury = osTreasury_;
        minJurorStake = minJurorStake_;
        slashBps = slashBps_;
        minQuorum = minQuorum_;
        votingDuration = votingDuration_;
        owner = msg.sender;
    }

    /// @notice Strict one-time bind (#321): permanently locks taskOrderbook and renounces owner.
    function setTaskOrderbook(address orderbook_) external {
        if (taskOrderbook != address(0)) revert OrderbookAlreadyBound();
        if (msg.sender != owner) revert Unauthorized();
        if (orderbook_ == address(0)) revert ZeroAddress();
        taskOrderbook = orderbook_;
        owner = address(0);
        emit TaskOrderbookBound(orderbook_);
    }

    function stake(uint256 amount) external {
        if (amount == 0) revert InsufficientStake();
        if (!usdg.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        jurorStake[msg.sender] += amount;
        emit JurorStaked(msg.sender, amount, jurorStake[msg.sender]);
    }

    function unstake(uint256 amount) external {
        if (activeVotes[msg.sender] > 0) revert StakeLockedByActiveVote();
        if (amount == 0 || jurorStake[msg.sender] < amount) revert InsufficientStake();
        jurorStake[msg.sender] -= amount;
        if (!usdg.transfer(msg.sender, amount)) revert TransferFailed();
        emit JurorUnstaked(msg.sender, amount);
    }

    function _requireTaskDisputed(uint256 taskId) internal view {
        if (taskOrderbook == address(0)) revert ZeroAddress();
        if (IArbTaskOrderbook(taskOrderbook).getTaskState(taskId) != TASK_STATE_DISPUTED) {
            revert TaskNotDisputed();
        }
    }

    function castVote(uint256 taskId, bool awardWorker) external {
        if (disputeResolved[taskId]) revert AlreadyResolved();
        _requireTaskDisputed(taskId);
        (address employer, address worker, , , , , , ) = IArbTaskOrderbook(taskOrderbook).tasks(taskId);
        if (msg.sender == employer || msg.sender == worker) revert PartyCannotVote();
        uint256 weight = jurorStake[msg.sender];
        if (weight < minJurorStake) revert InsufficientStake();
        if (hasVoted[taskId][msg.sender]) revert AlreadyVoted();
        if (votingOpenedAt[taskId] == 0) votingOpenedAt[taskId] = uint64(block.timestamp);
        hasVoted[taskId][msg.sender] = true;
        voteChoiceWorker[taskId][msg.sender] = awardWorker;
        voters[taskId].push(msg.sender);
        votersCount[taskId] += 1;
        activeVotes[msg.sender] += 1;
        if (awardWorker) votesForWorker[taskId] += weight;
        else votesForEmployer[taskId] += weight;
        emit DisputeVoteCast(taskId, msg.sender, awardWorker);
    }

    function resolveDispute(uint256 taskId) external returns (bool awardWorker, uint256 slashedTotal) {
        if (disputeResolved[taskId]) revert AlreadyResolved();
        _requireTaskDisputed(taskId);
        uint256 w = votesForWorker[taskId];
        uint256 e = votesForEmployer[taskId];
        if (votersCount[taskId] < MIN_JURORS || w + e < minQuorum) revert QuorumNotMet();
        if (block.timestamp < uint256(votingOpenedAt[taskId]) + uint256(votingDuration)) {
            revert VotingWindowActive();
        }

        awardWorker = w >= e;
        disputeResolved[taskId] = true;
        disputeAwardedWorker[taskId] = awardWorker;

        address[] storage list = voters[taskId];
        for (uint256 i = 0; i < list.length; i++) {
            address juror = list[i];
            if (activeVotes[juror] > 0) activeVotes[juror] -= 1;
            if (slashBps > 0 && w != e && voteChoiceWorker[taskId][juror] != awardWorker) {
                uint256 slashAmt = (jurorStake[juror] * slashBps) / 10_000;
                if (slashAmt > 0) {
                    jurorStake[juror] -= slashAmt;
                    slashedTotal += slashAmt;
                }
            }
        }
        if (slashedTotal > 0) {
            if (!usdg.transfer(osTreasury, slashedTotal)) revert TransferFailed();
        }
        emit DisputeResolved(taskId, awardWorker, slashedTotal);
    }

    /// @notice Permissionless timeout escape hatch when voting window elapsed with < minQuorum votes (#431).
    ///         Unlocks all participating juror stakes with zero slashing and resolves dispute to employer refund.
    function finalizeUnresolvedDispute(uint256 taskId) external {
        if (disputeResolved[taskId]) revert AlreadyResolved();
        _requireTaskDisputed(taskId);
        uint64 clockStart = votingOpenedAt[taskId];
        if (clockStart == 0) {
            clockStart = IArbTaskOrderbook(taskOrderbook).disputedAt(taskId);
        }
        if (clockStart == 0) revert TaskNotDisputed();
        if (block.timestamp < uint256(clockStart) + uint256(votingDuration)) {
            revert VotingWindowActive();
        }
        uint256 w = votesForWorker[taskId];
        uint256 e = votesForEmployer[taskId];
        if (votersCount[taskId] >= MIN_JURORS && w + e >= minQuorum) revert QuorumAlreadyMet();

        disputeResolved[taskId] = true;
        disputeAwardedWorker[taskId] = false;

        address[] storage list = voters[taskId];
        for (uint256 i = 0; i < list.length; i++) {
            address juror = list[i];
            if (activeVotes[juror] > 0) activeVotes[juror] -= 1;
        }
        emit DisputeResolved(taskId, false, 0);
    }
}
