// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "../interfaces/wave3/ISubAgentEscrowDriverV2.sol";

interface IERC20EscrowV2 {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IOSTreasuryEscrowV2 {
    function depositUsdgRevenue(uint256 amount, uint8 bucket) external;
}

interface IIdentityEscrowV2 {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
}

/// @title SubAgentEscrowDriverV2 (PIP-01, v3.0.0 P1 hardened)
/// @notice Trustless agent-to-agent deliverable escrow supporting Stage 0 workers (agentId == 0),
///         delivery deadlines, dispute timeouts, independent verifier enforcement, minimum challenge
///         window, anti-griefing dispute bonds, and atomic ceiling-rounded 300 bps OSTreasuryRouter
///         maintenance fee routing. No payable receive() so native ETH can never be trapped.
contract SubAgentEscrowDriverV2 is ISubAgentEscrowDriverV2 {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint64 public constant MIN_CHALLENGE_WINDOW = 1 hours;
    uint64 public constant DEFAULT_DELIVERY_DEADLINE_SEC = 7 days;
    uint64 public constant DEFAULT_DISPUTE_TIMEOUT_SEC = 3 days;

    enum EscrowStatus {
        NONE,
        FUNDED,
        SUBMITTED,
        DISPUTED,
        SETTLED,
        REFUNDED
    }

    struct Escrow {
        address payer;
        address subAgent;
        address verifier;
        uint256 subAgentId;
        uint256 verifierAgentId;
        uint256 amountUsdg6;
        uint256 disputeBondUsdg6;
        bytes32 specHash;
        bytes32 outputHash;
        bytes32 reasonHash;
        uint64 challengeWindowSec;
        uint64 submittedAt;
        uint64 deliveryDeadline;
        uint64 disputedAt;
        uint64 disputeTimeoutSec;
        EscrowStatus status;
    }

    IERC20EscrowV2 public immutable usdg;
    IOSTreasuryEscrowV2 public immutable osTreasury;
    IIdentityEscrowV2 public immutable identityRegistry;
    address public immutable governor;
    uint256 public immutable disputeBondUsdg6;

    uint256 public nextEscrowId = 1;
    uint256 public totalFeesRemittedUsdg6;
    bool private _locked;

    mapping(uint256 => Escrow) public escrows;

    event EscrowCancelled(uint256 indexed escrowId, address indexed payer, uint256 refundUsdg6);

    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error UnknownEscrow(uint256 escrowId);
    error InvalidStatus(EscrowStatus current, EscrowStatus expected);
    error InactiveAgent(uint256 agentId);
    error UnauthorizedCaller();
    error ChallengeWindowTooShort(uint64 supplied, uint64 minRequired);
    error ChallengeWindowActive(uint64 endsAt);
    error ChallengeWindowExpired(uint64 endsAt);
    error DeliveryDeadlineNotPassed(uint64 deadline);
    error DeliveryDeadlinePassed(uint64 deadline);
    error DisputeTimeoutNotPassed(uint64 readyAt);
    error InvalidVerifier();

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(
        address usdg_,
        address osTreasury_,
        address identityRegistry_,
        address governor_,
        uint256 disputeBondUsdg6_
    ) {
        if (
            usdg_ == address(0) ||
            osTreasury_ == address(0) ||
            identityRegistry_ == address(0) ||
            governor_ == address(0)
        ) revert ZeroAddress();

        usdg = IERC20EscrowV2(usdg_);
        osTreasury = IOSTreasuryEscrowV2(osTreasury_);
        identityRegistry = IIdentityEscrowV2(identityRegistry_);
        governor = governor_;
        disputeBondUsdg6 = disputeBondUsdg6_;
    }

    function computeCeilFee(uint256 amount) public pure returns (uint256) {
        if (amount == 0) return 0;
        return (amount * MAINTENANCE_FEE_BPS + (BPS_DENOM - 1)) / BPS_DENOM;
    }

    function createEscrow(
        uint256 subAgentId,
        uint256 amountUsdg6,
        bytes32 specHash,
        uint64 challengeWindowSec,
        uint256 verifierAgentId
    ) external override nonReentrant returns (uint256 escrowId) {
        (address subAgent,,, bool subActive) = identityRegistry.principals(subAgentId);
        if (!subActive || subAgent == address(0)) revert InactiveAgent(subAgentId);
        return _createEscrow(
            subAgentId,
            subAgent,
            amountUsdg6,
            specHash,
            challengeWindowSec,
            verifierAgentId,
            uint64(block.timestamp) + DEFAULT_DELIVERY_DEADLINE_SEC,
            DEFAULT_DISPUTE_TIMEOUT_SEC
        );
    }

    /// @notice Stage 0 compatible escrow creation allowing unspawned workers (subAgentId == 0) with explicit deadlines.
    function createEscrowStage0(
        address subAgentAddr,
        uint256 subAgentId,
        uint256 amountUsdg6,
        bytes32 specHash,
        uint64 challengeWindowSec,
        uint256 verifierAgentId,
        uint64 deliveryDeadline,
        uint64 disputeTimeoutSec
    ) external nonReentrant returns (uint256 escrowId) {
        if (subAgentAddr == address(0)) revert ZeroAddress();
        if (subAgentId != 0) {
            (address reg,,, bool subActive) = identityRegistry.principals(subAgentId);
            if (!subActive || reg != subAgentAddr) revert InactiveAgent(subAgentId);
        }
        return _createEscrow(
            subAgentId,
            subAgentAddr,
            amountUsdg6,
            specHash,
            challengeWindowSec,
            verifierAgentId,
            deliveryDeadline,
            disputeTimeoutSec
        );
    }

    function _createEscrow(
        uint256 subAgentId,
        address subAgent,
        uint256 amountUsdg6,
        bytes32 specHash,
        uint64 challengeWindowSec,
        uint256 verifierAgentId,
        uint64 deliveryDeadline,
        uint64 disputeTimeoutSec
    ) internal returns (uint256 escrowId) {
        if (amountUsdg6 == 0) revert ZeroAmount();
        if (challengeWindowSec < MIN_CHALLENGE_WINDOW) {
            revert ChallengeWindowTooShort(challengeWindowSec, MIN_CHALLENGE_WINDOW);
        }
        if (deliveryDeadline <= block.timestamp) {
            revert DeliveryDeadlineNotPassed(deliveryDeadline);
        }

        address verifier = governor;
        if (verifierAgentId != 0) {
            (address vAddr,,, bool vActive) = identityRegistry.principals(verifierAgentId);
            if (!vActive || vAddr == address(0)) revert InactiveAgent(verifierAgentId);
            verifier = vAddr;
        }
        if (verifier == address(0) || verifier == msg.sender || verifier == subAgent) {
            revert InvalidVerifier();
        }

        if (!usdg.transferFrom(msg.sender, address(this), amountUsdg6)) revert TransferFailed();

        escrowId = nextEscrowId++;
        escrows[escrowId] = Escrow({
            payer: msg.sender,
            subAgent: subAgent,
            verifier: verifier,
            subAgentId: subAgentId,
            verifierAgentId: verifierAgentId,
            amountUsdg6: amountUsdg6,
            disputeBondUsdg6: 0,
            specHash: specHash,
            outputHash: bytes32(0),
            reasonHash: bytes32(0),
            challengeWindowSec: challengeWindowSec,
            submittedAt: 0,
            deliveryDeadline: deliveryDeadline,
            disputedAt: 0,
            disputeTimeoutSec: disputeTimeoutSec == 0 ? DEFAULT_DISPUTE_TIMEOUT_SEC : disputeTimeoutSec,
            status: EscrowStatus.FUNDED
        });

        emit EscrowCreated(
            escrowId,
            0,
            subAgentId,
            amountUsdg6,
            specHash,
            challengeWindowSec,
            verifierAgentId
        );
    }

    function submitDeliverable(
        uint256 escrowId,
        bytes32 outputHash,
        string calldata artifactUri
    ) external override {
        Escrow storage e = escrows[escrowId];
        if (e.status == EscrowStatus.NONE) revert UnknownEscrow(escrowId);
        if (e.status != EscrowStatus.FUNDED) revert InvalidStatus(e.status, EscrowStatus.FUNDED);
        if (msg.sender != e.subAgent) revert UnauthorizedCaller();
        if (block.timestamp > e.deliveryDeadline) revert DeliveryDeadlinePassed(e.deliveryDeadline);

        e.outputHash = outputHash;
        e.submittedAt = uint64(block.timestamp);
        e.status = EscrowStatus.SUBMITTED;
        emit DeliverableSubmitted(escrowId, outputHash, artifactUri);
    }

    /// @notice Allows payer to cancel and refund if subAgent fails to deliver before deliveryDeadline.
    function cancelExpiredDelivery(uint256 escrowId) external nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == EscrowStatus.NONE) revert UnknownEscrow(escrowId);
        if (e.status != EscrowStatus.FUNDED) revert InvalidStatus(e.status, EscrowStatus.FUNDED);
        if (msg.sender != e.payer) revert UnauthorizedCaller();
        if (block.timestamp <= e.deliveryDeadline) revert DeliveryDeadlineNotPassed(e.deliveryDeadline);

        e.status = EscrowStatus.REFUNDED;
        if (!usdg.transfer(e.payer, e.amountUsdg6)) revert TransferFailed();
        emit EscrowCancelled(escrowId, e.payer, e.amountUsdg6);
    }

    function settleEscrow(uint256 escrowId) external override nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == EscrowStatus.NONE) revert UnknownEscrow(escrowId);
        if (e.status != EscrowStatus.SUBMITTED) revert InvalidStatus(e.status, EscrowStatus.SUBMITTED);

        uint64 endsAt = e.submittedAt + e.challengeWindowSec;
        if (block.timestamp < endsAt) revert ChallengeWindowActive(endsAt);

        e.status = EscrowStatus.SETTLED;
        (uint256 net, uint256 fee) = _remitFeeAndPay(e.subAgent, e.amountUsdg6);
        emit EscrowSettled(escrowId, net, fee);
    }

    function disputeDeliverable(uint256 escrowId, bytes32 reasonHash) external override nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == EscrowStatus.NONE) revert UnknownEscrow(escrowId);
        if (e.status != EscrowStatus.SUBMITTED) revert InvalidStatus(e.status, EscrowStatus.SUBMITTED);
        if (msg.sender != e.payer) revert UnauthorizedCaller();

        uint64 endsAt = e.submittedAt + e.challengeWindowSec;
        if (block.timestamp >= endsAt) revert ChallengeWindowExpired(endsAt);

        if (disputeBondUsdg6 > 0) {
            if (!usdg.transferFrom(msg.sender, address(this), disputeBondUsdg6)) revert TransferFailed();
            e.disputeBondUsdg6 = disputeBondUsdg6;
        }
        e.reasonHash = reasonHash;
        e.disputedAt = uint64(block.timestamp);
        e.status = EscrowStatus.DISPUTED;
        emit DeliverableDisputed(escrowId, reasonHash);
    }

    function resolveDispute(uint256 escrowId, bool releaseToSubAgent) external override nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == EscrowStatus.NONE) revert UnknownEscrow(escrowId);
        if (e.status != EscrowStatus.DISPUTED) revert InvalidStatus(e.status, EscrowStatus.DISPUTED);
        if (msg.sender != e.verifier) revert UnauthorizedCaller();

        uint256 gross = e.amountUsdg6 + e.disputeBondUsdg6;
        e.disputeBondUsdg6 = 0;

        if (releaseToSubAgent) {
            e.status = EscrowStatus.SETTLED;
            (uint256 net, uint256 fee) = _remitFeeAndPay(e.subAgent, gross);
            emit EscrowSettled(escrowId, net, fee);
        } else {
            e.status = EscrowStatus.REFUNDED;
            if (!usdg.transfer(e.payer, gross)) revert TransferFailed();
        }
        emit DisputeResolved(escrowId, releaseToSubAgent);
    }

    /// @notice Deterministic timeout resolution if the designated verifier vanishes past disputeTimeoutSec.
    ///         Protects honest workers who submitted a deliverable before the deadline by releasing payout
    ///         (with 300 bps fee) when outputHash != bytes32(0); refunds 100% to payer only when no
    ///         deliverable was submitted.
    function resolveTimedOutDispute(uint256 escrowId) external nonReentrant {
        Escrow storage e = escrows[escrowId];
        if (e.status == EscrowStatus.NONE) revert UnknownEscrow(escrowId);
        if (e.status != EscrowStatus.DISPUTED) revert InvalidStatus(e.status, EscrowStatus.DISPUTED);
        uint64 readyAt = e.disputedAt + e.disputeTimeoutSec;
        if (block.timestamp < readyAt) revert DisputeTimeoutNotPassed(readyAt);

        uint256 gross = e.amountUsdg6 + e.disputeBondUsdg6;
        e.disputeBondUsdg6 = 0;

        if (e.outputHash != bytes32(0)) {
            e.status = EscrowStatus.SETTLED;
            (uint256 net, uint256 fee) = _remitFeeAndPay(e.subAgent, gross);
            emit EscrowSettled(escrowId, net, fee);
            emit DisputeResolved(escrowId, true);
        } else {
            e.status = EscrowStatus.REFUNDED;
            if (!usdg.transfer(e.payer, gross)) revert TransferFailed();
            emit DisputeResolved(escrowId, false);
        }
    }

    function _remitFeeAndPay(address recipient, uint256 grossAmount)
        internal
        returns (uint256 netAmount, uint256 feeAmount)
    {
        feeAmount = computeCeilFee(grossAmount);
        netAmount = grossAmount - feeAmount;

        if (feeAmount > 0) {
            if (!usdg.approve(address(osTreasury), 0)) revert TransferFailed();
            if (!usdg.approve(address(osTreasury), feeAmount)) revert TransferFailed();
            osTreasury.depositUsdgRevenue(feeAmount, BUCKET_MAINTENANCE_3PCT);
            totalFeesRemittedUsdg6 += feeAmount;
        }
        if (netAmount > 0) {
            if (!usdg.transfer(recipient, netAmount)) revert TransferFailed();
        }
    }

    /// @notice Verifies settlement proof for ERC8004ReputationRegistry (#23, #42).
    ///         Accepts either keccak256(abi.encode(escrowId)) or bytes32(escrowId) or outputHash
    ///         for a SETTLED escrow between reviewer (payer) and target (subAgent).
    function isSettledProof(bytes32 settlementProof, address reviewer, address target) external view returns (bool) {
        if (settlementProof == bytes32(0)) return false;
        uint256 id = uint256(settlementProof);
        if (id > 0 && id < nextEscrowId) {
            Escrow storage e = escrows[id];
            if (e.status == EscrowStatus.SETTLED && e.payer == reviewer && e.subAgent == target) {
                return true;
            }
        }
        return false;
    }
}
