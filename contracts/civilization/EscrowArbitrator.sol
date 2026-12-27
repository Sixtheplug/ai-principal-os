// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IArbERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title EscrowArbitrator
/// @notice Staked jury dispute resolver for TaskOrderbook escrows. Jurors stake USDG, vote on
///         disputed tasks, and minority/bad-faith jurors can be slashed proportionally into the treasury.
contract EscrowArbitrator {
    IArbERC20 public immutable usdg;
    address public immutable osTreasury;
    uint256 public immutable minJurorStake;
    uint256 public immutable slashBps;

    mapping(address => uint256) public jurorStake;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    mapping(uint256 => uint256) public votesForWorker;
    mapping(uint256 => uint256) public votesForEmployer;
    mapping(uint256 => address[]) public voters;
    mapping(uint256 => mapping(address => bool)) public voteChoiceWorker;
    mapping(uint256 => bool) public disputeResolved;
    mapping(uint256 => bool) public disputeAwardedWorker;

    event JurorStaked(address indexed juror, uint256 amount, uint256 totalStake);
    event JurorUnstaked(address indexed juror, uint256 amount);
    event DisputeVoteCast(uint256 indexed taskId, address indexed juror, bool awardWorker);
    event DisputeResolved(uint256 indexed taskId, bool awardWorker, uint256 slashedTotal);

    error ZeroAddress();
    error InsufficientStake();
    error AlreadyVoted();
    error AlreadyResolved();
    error NoVotes();
    error TransferFailed();

    constructor(address usdg_, address osTreasury_, uint256 minJurorStake_, uint256 slashBps_) {
        if (usdg_ == address(0) || osTreasury_ == address(0)) revert ZeroAddress();
        require(slashBps_ <= 5000, "SLASH_CAP");
        usdg = IArbERC20(usdg_);
        osTreasury = osTreasury_;
        minJurorStake = minJurorStake_;
        slashBps = slashBps_;
    }

    function stake(uint256 amount) external {
        if (amount == 0) revert InsufficientStake();
        if (!usdg.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        jurorStake[msg.sender] += amount;
        emit JurorStaked(msg.sender, amount, jurorStake[msg.sender]);
    }

    function unstake(uint256 amount) external {
        if (amount == 0 || jurorStake[msg.sender] < amount) revert InsufficientStake();
        jurorStake[msg.sender] -= amount;
        if (!usdg.transfer(msg.sender, amount)) revert TransferFailed();
        emit JurorUnstaked(msg.sender, amount);
    }

    function castVote(uint256 taskId, bool awardWorker) external {
        if (disputeResolved[taskId]) revert AlreadyResolved();
        if (jurorStake[msg.sender] < minJurorStake) revert InsufficientStake();
        if (hasVoted[taskId][msg.sender]) revert AlreadyVoted();
        hasVoted[taskId][msg.sender] = true;
        voteChoiceWorker[taskId][msg.sender] = awardWorker;
        voters[taskId].push(msg.sender);
        if (awardWorker) votesForWorker[taskId] += 1;
        else votesForEmployer[taskId] += 1;
        emit DisputeVoteCast(taskId, msg.sender, awardWorker);
    }

    function resolveDispute(uint256 taskId) external returns (bool awardWorker, uint256 slashedTotal) {
        if (disputeResolved[taskId]) revert AlreadyResolved();
        uint256 w = votesForWorker[taskId];
        uint256 e = votesForEmployer[taskId];
        if (w + e == 0) revert NoVotes();

        awardWorker = w >= e;
        disputeResolved[taskId] = true;
        disputeAwardedWorker[taskId] = awardWorker;

        // Slash minority jurors
        if (slashBps > 0 && w != e) {
            address[] storage list = voters[taskId];
            for (uint256 i = 0; i < list.length; i++) {
                address juror = list[i];
                if (voteChoiceWorker[taskId][juror] != awardWorker) {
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
        }
        emit DisputeResolved(taskId, awardWorker, slashedTotal);
    }
}
