// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IStreamERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title ComputeStream
/// @notice Per-second USDG payment streaming for continuous compute/RPC/storage leases
///         with pro-rata withdraw and instant cancel settlement.
contract ComputeStream {
    IStreamERC20 public immutable usdg;
    uint256 public streamCount;

    struct Stream {
        address payer;
        address recipient;
        uint256 deposit;
        uint256 withdrawn;
        uint64 startTime;
        uint64 stopTime;
        bool canceled;
    }

    mapping(uint256 => Stream) public streams;

    event StreamCreated(uint256 indexed streamId, address indexed payer, address indexed recipient, uint256 deposit, uint64 startTime, uint64 stopTime);
    event StreamWithdrawn(uint256 indexed streamId, address indexed recipient, uint256 amount);
    event StreamCanceled(uint256 indexed streamId, uint256 recipientAmount, uint256 refundAmount);

    error ZeroAddress();
    error InvalidStream();
    error Unauthorized();
    error NothingAvailable();
    error TransferFailed();

    constructor(address usdg_) {
        if (usdg_ == address(0)) revert ZeroAddress();
        usdg = IStreamERC20(usdg_);
    }

    function createStream(address recipient, uint256 deposit, uint64 startTime, uint64 stopTime) external returns (uint256 streamId) {
        if (recipient == address(0)) revert ZeroAddress();
        if (deposit == 0 || stopTime <= startTime || stopTime <= block.timestamp) revert InvalidStream();
        uint64 effStart = startTime < block.timestamp ? uint64(block.timestamp) : startTime;
        if (!usdg.transferFrom(msg.sender, address(this), deposit)) revert TransferFailed();

        streamId = ++streamCount;
        streams[streamId] = Stream({
            payer: msg.sender,
            recipient: recipient,
            deposit: deposit,
            withdrawn: 0,
            startTime: effStart,
            stopTime: stopTime,
            canceled: false
        });
        emit StreamCreated(streamId, msg.sender, recipient, deposit, effStart, stopTime);
    }

    function accruedOf(uint256 streamId, uint256 nowTs) public view returns (uint256) {
        Stream memory s = streams[streamId];
        if (s.deposit == 0) return 0;
        if (nowTs <= s.startTime) return 0;
        if (nowTs >= s.stopTime) return s.deposit;
        uint256 elapsed = nowTs - s.startTime;
        uint256 duration = uint256(s.stopTime) - uint256(s.startTime);
        return (s.deposit * elapsed) / duration;
    }

    function withdrawable(uint256 streamId) public view returns (uint256) {
        Stream memory s = streams[streamId];
        if (s.canceled || s.deposit == 0) return 0;
        uint256 accrued = accruedOf(streamId, block.timestamp);
        return accrued > s.withdrawn ? accrued - s.withdrawn : 0;
    }

    function withdraw(uint256 streamId) external returns (uint256 amount) {
        Stream storage s = streams[streamId];
        if (msg.sender != s.recipient) revert Unauthorized();
        amount = withdrawable(streamId);
        if (amount == 0) revert NothingAvailable();
        s.withdrawn += amount;
        if (!usdg.transfer(s.recipient, amount)) revert TransferFailed();
        emit StreamWithdrawn(streamId, s.recipient, amount);
    }

    function cancel(uint256 streamId) external returns (uint256 recipientAmount, uint256 refundAmount) {
        Stream storage s = streams[streamId];
        if (s.deposit == 0 || s.canceled) revert InvalidStream();
        if (msg.sender != s.payer && msg.sender != s.recipient) revert Unauthorized();

        uint256 accrued = accruedOf(streamId, block.timestamp);
        recipientAmount = accrued > s.withdrawn ? accrued - s.withdrawn : 0;
        refundAmount = s.deposit - accrued;
        s.withdrawn = s.deposit;
        s.canceled = true;

        if (recipientAmount > 0 && !usdg.transfer(s.recipient, recipientAmount)) revert TransferFailed();
        if (refundAmount > 0 && !usdg.transfer(s.payer, refundAmount)) revert TransferFailed();
        emit StreamCanceled(streamId, recipientAmount, refundAmount);
    }
}
