// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "./EscrowArbitrator.sol";

interface ITaskERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title TaskOrderbook
/// @notice Permissionless on-chain USDG bounty/job orderbook (hardened #304).
///         - Strictly validates task existence in every state transition (blocks taskId 0 / nonexistent).
///         - Adds employer cancelTask() refunding escrowed USDG for unsubmitted OPEN tasks.
contract TaskOrderbook {
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant OS_FEE_BPS = 300;

    enum TaskState { OPEN, SUBMITTED, DISPUTED, SETTLED, REFUNDED, CANCELED }

    struct Task {
        address employer;
        address worker;
        uint256 rewardUsdg;
        bytes32 specHash;
        bytes32 deliverableHash;
        uint64 challengeWindowSec;
        uint64 submittedAt;
        TaskState state;
    }

    ITaskERC20 public immutable usdg;
    address public immutable osTreasury;
    EscrowArbitrator public immutable arbitrator;
    uint256 public taskCount;
    mapping(uint256 => Task) public tasks;
    mapping(uint256 => uint64) public disputedAt;
    mapping(bytes32 => bool) public settledProofs;

    event TaskCreated(uint256 indexed taskId, address indexed employer, uint256 rewardUsdg, bytes32 specHash, uint64 challengeWindowSec);
    event TaskCanceled(uint256 indexed taskId, address indexed employer, uint256 refundAmount);
    event WorkSubmitted(uint256 indexed taskId, address indexed worker, bytes32 deliverableHash);
    event TaskDisputed(uint256 indexed taskId, address indexed disputer);
    event TaskSettled(uint256 indexed taskId, address indexed worker, uint256 workerNet, uint256 osFee, bytes32 proofId);
    event TaskRefunded(uint256 indexed taskId, address indexed employer, uint256 refundAmount);

    error ZeroAddress();
    error TaskNotFound();
    error InvalidState();
    error Unauthorized();
    error ChallengeWindowActive();
    error DisputeNotResolved();
    error TransferFailed();

    constructor(address usdg_, address osTreasury_, address arbitrator_) {
        if (usdg_ == address(0) || osTreasury_ == address(0) || arbitrator_ == address(0)) revert ZeroAddress();
        usdg = ITaskERC20(usdg_);
        osTreasury = osTreasury_;
        arbitrator = EscrowArbitrator(arbitrator_);
    }

    function _requireTask(uint256 taskId) internal view returns (Task storage t) {
        if (taskId == 0 || taskId > taskCount) revert TaskNotFound();
        t = tasks[taskId];
        if (t.employer == address(0)) revert TaskNotFound();
    }

    function getTaskState(uint256 taskId) external view returns (uint8) {
        Task storage t = _requireTask(taskId);
        return uint8(t.state);
    }

    function createTask(bytes32 specHash, uint256 rewardUsdg, uint64 challengeWindowSec) external returns (uint256 taskId) {
        require(rewardUsdg > 0, "ZERO_REWARD");
        require(challengeWindowSec >= 60, "WINDOW_TOO_SHORT");
        if (!usdg.transferFrom(msg.sender, address(this), rewardUsdg)) revert TransferFailed();
        taskId = ++taskCount;
        tasks[taskId] = Task({
            employer: msg.sender,
            worker: address(0),
            rewardUsdg: rewardUsdg,
            specHash: specHash,
            deliverableHash: bytes32(0),
            challengeWindowSec: challengeWindowSec,
            submittedAt: 0,
            state: TaskState.OPEN
        });
        emit TaskCreated(taskId, msg.sender, rewardUsdg, specHash, challengeWindowSec);
    }

    function cancelTask(uint256 taskId) external {
        Task storage t = _requireTask(taskId);
        if (msg.sender != t.employer) revert Unauthorized();
        if (t.state != TaskState.OPEN) revert InvalidState();
        t.state = TaskState.CANCELED;
        if (!usdg.transfer(t.employer, t.rewardUsdg)) revert TransferFailed();
        emit TaskCanceled(taskId, t.employer, t.rewardUsdg);
    }

    function submitWork(uint256 taskId, bytes32 deliverableHash) external {
        Task storage t = _requireTask(taskId);
        if (t.state != TaskState.OPEN) revert InvalidState();
        require(deliverableHash != bytes32(0), "EMPTY_HASH");
        t.worker = msg.sender;
        t.deliverableHash = deliverableHash;
        t.submittedAt = uint64(block.timestamp);
        t.state = TaskState.SUBMITTED;
        emit WorkSubmitted(taskId, msg.sender, deliverableHash);
    }

    function dispute(uint256 taskId) external {
        Task storage t = _requireTask(taskId);
        if (t.state != TaskState.SUBMITTED) revert InvalidState();
        if (msg.sender != t.employer) revert Unauthorized();
        if (block.timestamp >= uint256(t.submittedAt) + uint256(t.challengeWindowSec)) revert InvalidState();
        t.state = TaskState.DISPUTED;
        disputedAt[taskId] = uint64(block.timestamp);
        emit TaskDisputed(taskId, msg.sender);
    }

    function releaseOptimistic(uint256 taskId) external returns (bytes32 proofId) {
        Task storage t = _requireTask(taskId);
        if (t.state != TaskState.SUBMITTED) revert InvalidState();
        if (block.timestamp < uint256(t.submittedAt) + uint256(t.challengeWindowSec)) revert ChallengeWindowActive();
        return _settleToWorker(taskId, t);
    }

    function finalizeDispute(uint256 taskId) external returns (bytes32 proofId) {
        Task storage t = _requireTask(taskId);
        if (t.state != TaskState.DISPUTED) revert InvalidState();
        if (!arbitrator.disputeResolved(taskId)) revert DisputeNotResolved();
        if (arbitrator.disputeAwardedWorker(taskId)) {
            return _settleToWorker(taskId, t);
        } else {
            t.state = TaskState.REFUNDED;
            if (!usdg.transfer(t.employer, t.rewardUsdg)) revert TransferFailed();
            emit TaskRefunded(taskId, t.employer, t.rewardUsdg);
            return bytes32(0);
        }
    }

    /// @notice Permissionless timeout escape hatch when arbitration quorum is unmet after voting window (#431).
    function finalizeUnresolvedDispute(uint256 taskId) external {
        Task storage t = _requireTask(taskId);
        if (t.state != TaskState.DISPUTED) revert InvalidState();
        if (!arbitrator.disputeResolved(taskId)) {
            arbitrator.finalizeUnresolvedDispute(taskId);
        }
        if (arbitrator.disputeAwardedWorker(taskId)) revert InvalidState();
        t.state = TaskState.REFUNDED;
        if (!usdg.transfer(t.employer, t.rewardUsdg)) revert TransferFailed();
        emit TaskRefunded(taskId, t.employer, t.rewardUsdg);
    }

    function _settleToWorker(uint256 taskId, Task storage t) internal returns (bytes32 proofId) {
        t.state = TaskState.SETTLED;
        uint256 fee = (t.rewardUsdg * OS_FEE_BPS) / BPS_DENOM;
        uint256 net = t.rewardUsdg - fee;
        if (fee > 0 && !usdg.transfer(osTreasury, fee)) revert TransferFailed();
        if (!usdg.transfer(t.worker, net)) revert TransferFailed();
        proofId = keccak256(abi.encodePacked("TASK_SETTLED", address(this), taskId, t.employer, t.worker, t.rewardUsdg));
        settledProofs[proofId] = true;
        emit TaskSettled(taskId, t.worker, net, fee, proofId);
    }

    function isSettledProof(bytes32 proofId) external view returns (bool) {
        return settledProofs[proofId];
    }
}
