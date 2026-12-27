// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IRefProofVerifier {
    function isSettledProof(bytes32 proofId) external view returns (bool);
}

/// @title AgentReferralRouter
/// @notice Zero-human agent acquisition & referral ledger (#231).
///         Enforces:
///         - Max referral share <= 10% (1000 bps) of the 3% OS treasury fee
///         - Max active referral window <= 90 days
///         - Depth-3 anti-cycle enforcement (no self-referral or 2/3-hop cycle)
///         - Verification against SubAgentEscrowDriverV2 / X402SettlementProofDriver proofs.
contract AgentReferralRouter {
    uint16 public constant MAX_SHARE_BPS_OF_FEE = 1000; // <= 10% of the 3% OS fee
    uint64 public constant MAX_WINDOW_SEC = 90 days;
    uint8 public constant MAX_DEPTH = 3;

    address public immutable escrowProofDriver;
    address public immutable x402ProofDriver;
    uint16 public immutable shareBpsOfFee;
    uint64 public immutable windowSec;

    mapping(address => address) public referrerOf;
    mapping(address => uint64) public referredAt;
    mapping(bytes32 => bool) public proofRewarded;
    mapping(address => uint256) public accruedReferralCredits;

    event ReferralRegistered(address indexed referee, address indexed referrer, uint64 expiresAt);
    event ReferralCredited(address indexed referee, address indexed referrer, bytes32 indexed proofId, uint256 feeUsdg, uint256 creditUsdg);

    error ZeroAddress();
    error InvalidConfig();
    error AlreadyReferred();
    error CycleDetected();
    error ProofNotVerified();
    error ProofAlreadyRewarded();
    error ReferralExpired();

    constructor(address escrowProofDriver_, address x402ProofDriver_, uint16 shareBpsOfFee_, uint64 windowSec_) {
        if (escrowProofDriver_ == address(0) || x402ProofDriver_ == address(0)) revert ZeroAddress();
        if (shareBpsOfFee_ > MAX_SHARE_BPS_OF_FEE || windowSec_ == 0 || windowSec_ > MAX_WINDOW_SEC) {
            revert InvalidConfig();
        }
        escrowProofDriver = escrowProofDriver_;
        x402ProofDriver = x402ProofDriver_;
        shareBpsOfFee = shareBpsOfFee_;
        windowSec = windowSec_;
    }

    function registerReferral(address referrer) external {
        if (referrer == address(0)) revert ZeroAddress();
        if (referrerOf[msg.sender] != address(0)) revert AlreadyReferred();
        if (referrer == msg.sender) revert CycleDetected();

        // Depth-3 anti-cycle walk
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

    function _isValidProof(bytes32 proofId) internal view returns (bool) {
        if (proofId == bytes32(0)) return false;
        try IRefProofVerifier(escrowProofDriver).isSettledProof(proofId) returns (bool ok1) {
            if (ok1) return true;
        } catch {}
        try IRefProofVerifier(x402ProofDriver).isSettledProof(proofId) returns (bool ok2) {
            if (ok2) return true;
        } catch {}
        return false;
    }

    function recordQualifiedFee(address referee, bytes32 proofId, uint256 osFeeUsdg) external returns (uint256 credit) {
        address referrer = referrerOf[referee];
        if (referrer == address(0)) revert ZeroAddress();
        if (block.timestamp > uint256(referredAt[referee]) + uint256(windowSec)) revert ReferralExpired();
        if (proofRewarded[proofId]) revert ProofAlreadyRewarded();
        if (!_isValidProof(proofId)) revert ProofNotVerified();

        proofRewarded[proofId] = true;
        credit = (osFeeUsdg * shareBpsOfFee) / 10_000;
        accruedReferralCredits[referrer] += credit;
        emit ReferralCredited(referee, referrer, proofId, osFeeUsdg, credit);
    }
}
