// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IRefERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Real 3-arg settlement proof verifier ABI matching live X402SettlementProofDriver & SubAgentEscrowDriverV2.
interface IRefProofVerifier3 {
    function isSettledProof(bytes32 proofId, address payer, address provider) external view returns (bool);
}

/// @title AgentReferralRouter
/// @notice Zero-human agent acquisition & referral ledger (#231, hardened #302).
///         - Uses real 3-arg isSettledProof(bytes32,address,address) bound strictly to payer/provider.
///         - Provides funded pull/claim USDG rewards (fundRewardPool / claimReferralRewards).
///         - Enforces <= 10% of 3% OS fee, <= 90-day attribution window, and depth-3 anti-cycle checks.
contract AgentReferralRouter {
    uint16 public constant MAX_SHARE_BPS_OF_FEE = 1000; // <= 10% of the 3% OS fee
    uint64 public constant MAX_WINDOW_SEC = 90 days;
    uint8 public constant MAX_DEPTH = 3;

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
    event ReferralCredited(address indexed referee, address indexed counterparty, address indexed referrer, bytes32 proofId, uint256 feeUsdg, uint256 creditUsdg);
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

    /// @notice Direct 3-arg verification bound strictly to (proofId, referee, counterparty) — no silent catch.
    function _isValidProof(bytes32 proofId, address payer, address provider, bool useX402Driver)
        internal
        view
        returns (bool)
    {
        if (proofId == bytes32(0) || payer == address(0) || provider == address(0)) return false;
        address verifier = useX402Driver ? x402ProofDriver : escrowProofDriver;
        return IRefProofVerifier3(verifier).isSettledProof(proofId, payer, provider);
    }

    function recordQualifiedFee(
        address referee,
        address counterparty,
        bytes32 proofId,
        uint256 osFeeUsdg,
        bool useX402Driver
    ) external returns (uint256 credit) {
        address referrer = referrerOf[referee];
        if (referrer == address(0)) revert ZeroAddress();
        if (osFeeUsdg == 0) revert ZeroAmount();
        if (block.timestamp > uint256(referredAt[referee]) + uint256(windowSec)) revert ReferralExpired();
        if (proofRewarded[proofId]) revert ProofAlreadyRewarded();
        if (!_isValidProof(proofId, referee, counterparty, useX402Driver)) revert ProofNotVerified();

        proofRewarded[proofId] = true;
        credit = (osFeeUsdg * shareBpsOfFee) / 10_000;
        accruedReferralCredits[referrer] += credit;
        emit ReferralCredited(referee, counterparty, referrer, proofId, osFeeUsdg, credit);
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
