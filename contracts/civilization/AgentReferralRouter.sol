// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IRefERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Real on-chain X402SettlementProofDriver ABI (0x09F4...90e7) — derives fee strictly on-chain (#320).
interface IRefX402Driver {
    function isSettledProof(bytes32 proofId, address payer, address provider) external view returns (bool);
    function settlements(bytes32 proofId)
        external
        view
        returns (
            address payer,
            address provider,
            uint256 grossAmountUsdg6,
            uint256 feeUsdg6,
            uint64 settledAt
        );
}

/// @notice Real on-chain SubAgentEscrowDriverV2 ABI (0xBC6b...e679) — derives fee strictly on-chain (#320).
interface IRefEscrowV2Driver {
    function isSettledProof(bytes32 proofId, address reviewer, address target) external view returns (bool);
    function computeCeilFee(uint256 amount) external pure returns (uint256);
    function escrows(uint256 escrowId)
        external
        view
        returns (
            address payer,
            address subAgent,
            address verifier,
            uint256 subAgentId,
            uint256 verifierAgentId,
            uint256 amountUsdg6,
            uint256 disputeBondUsdg6,
            bytes32 specHash,
            bytes32 outputHash,
            bytes32 reasonHash,
            uint64 challengeWindowSec,
            uint64 submittedAt,
            uint64 deliveryDeadline,
            uint64 disputedAt,
            uint64 disputeTimeoutSec,
            uint8 status
        );
}

/// @title AgentReferralRouter
/// @notice Zero-human agent acquisition & referral ledger (#231, #302, hardened #320).
///         NEVER accepts caller-supplied osFeeUsdg — derives verified fee strictly from on-chain
///         X402SettlementProofDriver.settlements(proofId).feeUsdg6 or SubAgentEscrowDriverV2.escrows(id).
contract AgentReferralRouter {
    uint16 public constant MAX_SHARE_BPS_OF_FEE = 1000; // <= 10% of the 3% OS fee
    uint64 public constant MAX_WINDOW_SEC = 90 days;
    uint8 public constant MAX_DEPTH = 3;
    uint8 private constant ESCROW_STATUS_SETTLED = 4; // SubAgentEscrowDriverV2.EscrowStatus.SETTLED

    IRefERC20 public immutable usdg;
    address public immutable escrowProofDriver;
    address public immutable x402ProofDriver;
    uint16 public immutable shareBpsOfFee;
    uint64 public immutable windowSec;
    uint256 public rewardPoolUsdg;

    mapping(address => address) public referrerOf;
    mapping(address => uint64) public referredAt;
    mapping(bytes32 => bool) public proofRewarded;
    mapping(address => uint256) public accruedReferralCredits;

    event ReferralRegistered(address indexed referee, address indexed referrer, uint64 expiresAt);
    event ReferralCredited(address indexed referee, address indexed counterparty, address indexed referrer, bytes32 proofId, uint256 verifiedFeeUsdg, uint256 creditUsdg);
    event RewardPoolFunded(address indexed funder, uint256 amountUsdg);
    event ReferralRewardsClaimed(address indexed referrer, uint256 amountUsdg);

    error ZeroAddress();
    error InvalidConfig();
    error AlreadyReferred();
    error CycleDetected();
    error ProofNotVerified();
    error ProofAlreadyRewarded();
    error ReferralExpired();
    error ZeroAmount();
    error InsufficientRewardPool();
    error TransferFailed();

    constructor(
        address usdg_,
        address escrowProofDriver_,
        address x402ProofDriver_,
        uint16 shareBpsOfFee_,
        uint64 windowSec_
    ) {
        if (usdg_ == address(0) || escrowProofDriver_ == address(0) || x402ProofDriver_ == address(0)) {
            revert ZeroAddress();
        }
        if (shareBpsOfFee_ > MAX_SHARE_BPS_OF_FEE || windowSec_ == 0 || windowSec_ > MAX_WINDOW_SEC) {
            revert InvalidConfig();
        }
        usdg = IRefERC20(usdg_);
        escrowProofDriver = escrowProofDriver_;
        x402ProofDriver = x402ProofDriver_;
        shareBpsOfFee = shareBpsOfFee_;
        windowSec = windowSec_;
    }

    function registerReferral(address referrer) external {
        if (referrer == address(0)) revert ZeroAddress();
        if (referrerOf[msg.sender] != address(0)) revert AlreadyReferred();
        if (referrer == msg.sender) revert CycleDetected();

        address cursor = referrer;
        for (uint8 i = 0; i < MAX_DEPTH; i++) {
            cursor = referrerOf[cursor];
            if (cursor == address(0)) break;
            if (cursor == msg.sender) revert CycleDetected();
        }

        referrerOf[msg.sender] = referrer;
        referredAt[msg.sender] = uint64(block.timestamp);
        emit ReferralRegistered(msg.sender, referrer, uint64(block.timestamp) + windowSec);
    }

    function fundRewardPool(uint256 amountUsdg) external {
        if (amountUsdg == 0) revert ZeroAmount();
        if (!usdg.transferFrom(msg.sender, address(this), amountUsdg)) revert TransferFailed();
        rewardPoolUsdg += amountUsdg;
        emit RewardPoolFunded(msg.sender, amountUsdg);
    }

    function _deriveVerifiedFee(bytes32 proofId, address payer, address provider, bool useX402Driver)
        internal
        view
        returns (uint256 verifiedFee)
    {
        if (proofId == bytes32(0) || payer == address(0) || provider == address(0)) revert ProofNotVerified();
        if (useX402Driver) {
            IRefX402Driver drv = IRefX402Driver(x402ProofDriver);
            if (!drv.isSettledProof(proofId, payer, provider)) revert ProofNotVerified();
            (address sPayer, address sProvider, uint256 gross, uint256 fee, uint64 settledAt) = drv.settlements(proofId);
            if (settledAt == 0 || sPayer != payer || sProvider != provider || gross == 0 || fee == 0) {
                revert ProofNotVerified();
            }
            return fee;
        } else {
            IRefEscrowV2Driver drv = IRefEscrowV2Driver(escrowProofDriver);
            if (!drv.isSettledProof(proofId, payer, provider)) revert ProofNotVerified();
            uint256 escrowId = uint256(proofId);
            (
                address ePayer,
                address eSubAgent,
                ,
                ,
                ,
                uint256 amountUsdg6,
                ,
                ,
                ,
                ,
                ,
                ,
                ,
                ,
                ,
                uint8 status
            ) = drv.escrows(escrowId);
            if (status != ESCROW_STATUS_SETTLED || ePayer != payer || eSubAgent != provider || amountUsdg6 == 0) {
                revert ProofNotVerified();
            }
            verifiedFee = drv.computeCeilFee(amountUsdg6);
            if (verifiedFee == 0) revert ProofNotVerified();
        }
    }

    /// @notice Derives osFeeUsdg strictly on-chain — zero caller-supplied fee argument (#320).
    function recordQualifiedFee(
        address referee,
        address counterparty,
        bytes32 proofId,
        bool useX402Driver
    ) external returns (uint256 credit) {
        address referrer = referrerOf[referee];
        if (referrer == address(0)) revert ZeroAddress();
        if (block.timestamp > uint256(referredAt[referee]) + uint256(windowSec)) revert ReferralExpired();
        if (proofRewarded[proofId]) revert ProofAlreadyRewarded();

        uint256 verifiedFeeUsdg = _deriveVerifiedFee(proofId, referee, counterparty, useX402Driver);

        proofRewarded[proofId] = true;
        credit = (verifiedFeeUsdg * shareBpsOfFee) / 10_000;
        if (credit == 0) revert ZeroAmount();
        accruedReferralCredits[referrer] += credit;
        emit ReferralCredited(referee, counterparty, referrer, proofId, verifiedFeeUsdg, credit);
    }

    function claimReferralRewards() external returns (uint256 amount) {
        amount = accruedReferralCredits[msg.sender];
        if (amount == 0) revert ZeroAmount();
        if (rewardPoolUsdg < amount) revert InsufficientRewardPool();
        accruedReferralCredits[msg.sender] = 0;
        rewardPoolUsdg -= amount;
        if (!usdg.transfer(msg.sender, amount)) revert TransferFailed();
        emit ReferralRewardsClaimed(msg.sender, amount);
    }
}
