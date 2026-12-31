// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IUsdgSubcontract {
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IOSTreasurySubcontract {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

interface ISubAgentEscrowV2Router {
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

    function submitDeliverable(uint256 escrowId, bytes32 outputHash, string calldata artifactUri) external;
    function settleEscrow(uint256 escrowId) external;
}

interface IIdentitySubcontract {
    function agentIdOf(address sovereignAccount) external view returns (uint256);
}

/// @title AtomicSubcontractEscrow
/// @notice ORDER-0071 (#280) Atomic multi-hop subcontracting router over SubAgentEscrowDriverV2.
///         The router is named as the subAgent (payee) of a parent SubAgentEscrowDriverV2 escrow.
///         Once the parent clears, it atomically credits subcontractors, routes 300 bps to
///         OSTreasuryRouter, and credits the exact positive net margin to the lead Principal
///         without out-of-pocket pre-funding.
contract AtomicSubcontractEscrow {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint8 public constant ESCROW_STATUS_SETTLED = 4;
    uint256 public constant MAX_SUBCONTRACTS = 16;

    struct SubcontractLeg {
        address payee;
        uint256 payoutUsdg6;
        bytes32 deliverableHash;
        bool delivered;
    }

    struct Job {
        uint256 parentEscrowId;
        uint256 upstreamJobId;
        address lead;
        uint256 expectedParentNetUsdg6;
        uint256 totalSubPayoutUsdg6;
        uint256 osFeeUsdg6;
        uint256 leadMarginUsdg6;
        bool settled;
        bool exists;
    }

    IUsdgSubcontract public immutable usdg;
    IOSTreasurySubcontract public immutable osTreasury;
    ISubAgentEscrowV2Router public immutable escrowDriverV2;
    IIdentitySubcontract public immutable identityRegistry;
    address public immutable owner;

    uint256 public nextJobId = 1;
    uint256 public totalSettledVolumeUsdg6;
    uint256 public totalProtocolFeesUsdg6;
    bool private _locked;

    mapping(uint256 => Job) public jobs;
    mapping(uint256 => uint256) public jobIdByParentEscrow;
    mapping(uint256 => SubcontractLeg[]) private _legs;
    mapping(address => uint256) public claimableUsdg6;

    event JobOpened(
        uint256 indexed jobId,
        uint256 indexed parentEscrowId,
        address indexed lead,
        uint256 expectedParentNetUsdg6
    );
    event SubcontractsBound(uint256 indexed jobId, uint256 legCount, uint256 totalSubPayoutUsdg6);
    event DownstreamBound(uint256 indexed childJobId, uint256 indexed upstreamJobId);
    event DeliverableSubmitted(uint256 indexed jobId, uint256 indexed legIndex, address indexed payee, bytes32 deliverableHash);
    event SubcontractSettled(
        uint256 indexed jobId,
        uint256 parentNetUsdg6,
        uint256 totalSubPayoutUsdg6,
        uint256 osFeeUsdg6,
        uint256 leadMarginUsdg6
    );
    event Claimed(address indexed account, uint256 amountUsdg6);

    error ZeroAddress();
    error Reentrancy();
    error JobNotFound(uint256 jobId);
    error NotLead(address caller);
    error UnauthorizedJobLead(address caller);
    error AlreadySettled(uint256 jobId);
    error EscrowAlreadyBound(uint256 parentEscrowId);
    error InvalidParentEscrow(uint256 parentEscrowId);
    error ParentEscrowNotSettled(uint256 parentEscrowId, uint8 status);
    error EmptySubcontracts();
    error TooManySubcontracts(uint256 count);
    error DuplicateSubcontractor(address payee);
    error CycleDetected(uint256 jobId, uint256 targetJobId);
    error ZeroAmount();
    error NonPositiveNetMargin(uint256 subPayoutsPlusFee, uint256 parentNet);
    error InvalidLegIndex(uint256 index);
    error NotSubcontractor(address caller);
    error DeliverableMissing(uint256 legIndex);
    error InsufficientRouterBalance(uint256 available, uint256 required);
    error NothingToClaim();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(
        address usdg_,
        address osTreasury_,
        address escrowDriverV2_,
        address identityRegistry_,
        address owner_
    ) {
        if (
            usdg_ == address(0) ||
            osTreasury_ == address(0) ||
            escrowDriverV2_ == address(0) ||
            identityRegistry_ == address(0) ||
            owner_ == address(0)
        ) revert ZeroAddress();
        usdg = IUsdgSubcontract(usdg_);
        osTreasury = IOSTreasurySubcontract(osTreasury_);
        escrowDriverV2 = ISubAgentEscrowV2Router(escrowDriverV2_);
        identityRegistry = IIdentitySubcontract(identityRegistry_);
        owner = owner_;
    }

    function computeCeilFee(uint256 amount) public pure returns (uint256) {
        if (amount == 0) return 0;
        return (amount * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
    }

    /// @notice Opens a subcontracting job bound to an existing SubAgentEscrowDriverV2 parent escrow
    ///         whose payee (subAgent) is this router.
    function openJob(uint256 parentEscrowId) external nonReentrant returns (uint256 jobId) {
        if (parentEscrowId == 0) revert InvalidParentEscrow(parentEscrowId);
        if (jobIdByParentEscrow[parentEscrowId] != 0) revert EscrowAlreadyBound(parentEscrowId);

        (
            address payer,
            address subAgent,
            ,
            uint256 subAgentId,
            ,
            uint256 grossAmountUsdg6,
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
        ) = escrowDriverV2.escrows(parentEscrowId);

        if (subAgent != address(this) || grossAmountUsdg6 == 0 || status == 0 || status == 5) {
            revert InvalidParentEscrow(parentEscrowId);
        }
        bool isAuthorizedLead = (msg.sender == payer) ||
            (subAgentId != 0 && identityRegistry.agentIdOf(msg.sender) == subAgentId);
        if (!isAuthorizedLead) revert UnauthorizedJobLead(msg.sender);

        // SubAgentEscrowDriverV2 remits its own 3% fee on settle; expected net arriving at router:
        uint256 escrowFee = computeCeilFee(grossAmountUsdg6);
        uint256 expectedNet = grossAmountUsdg6 - escrowFee;
        if (expectedNet == 0) revert InvalidParentEscrow(parentEscrowId);

        jobId = nextJobId++;
        jobs[jobId] = Job({
            parentEscrowId: parentEscrowId,
            upstreamJobId: 0,
            lead: msg.sender,
            expectedParentNetUsdg6: expectedNet,
            totalSubPayoutUsdg6: 0,
            osFeeUsdg6: 0,
            leadMarginUsdg6: 0,
            settled: false,
            exists: true
        });
        jobIdByParentEscrow[parentEscrowId] = jobId;

        emit JobOpened(jobId, parentEscrowId, msg.sender, expectedNet);
    }

    /// @notice Binds subcontractor payees and exact payouts to a job.
    ///         Enforces no zero addresses, no duplicates, no self/lead circular payout,
    ///         overflow-safe summation, and strictly positive lead net margin after 300 bps OS fee.
    function bindSubcontracts(
        uint256 jobId,
        address[] calldata payees,
        uint256[] calldata payoutsUsdg6
    ) external nonReentrant {
        Job storage j = jobs[jobId];
        if (!j.exists) revert JobNotFound(jobId);
        if (msg.sender != j.lead) revert NotLead(msg.sender);
        if (j.settled) revert AlreadySettled(jobId);

        uint256 len = payees.length;
        if (len == 0 || len != payoutsUsdg6.length) revert EmptySubcontracts();
        if (len > MAX_SUBCONTRACTS) revert TooManySubcontracts(len);

        delete _legs[jobId];
        uint256 subSum = 0;
        for (uint256 i = 0; i < len; i++) {
            address payee = payees[i];
            uint256 amt = payoutsUsdg6[i];
            if (payee == address(0) || payee == address(this) || payee == j.lead) {
                revert ZeroAddress();
            }
            if (amt == 0) revert ZeroAmount();
            for (uint256 k = 0; k < i; k++) {
                if (payees[k] == payee) revert DuplicateSubcontractor(payee);
            }
            subSum += amt;
            _legs[jobId].push(SubcontractLeg({
                payee: payee,
                payoutUsdg6: amt,
                deliverableHash: bytes32(0),
                delivered: false
            }));
        }

        uint256 osFee = computeCeilFee(j.expectedParentNetUsdg6);
        if (subSum + osFee >= j.expectedParentNetUsdg6) {
            revert NonPositiveNetMargin(subSum + osFee, j.expectedParentNetUsdg6);
        }

        j.totalSubPayoutUsdg6 = subSum;
        j.osFeeUsdg6 = osFee;
        j.leadMarginUsdg6 = j.expectedParentNetUsdg6 - subSum - osFee;

        emit SubcontractsBound(jobId, len, subSum);
    }

    /// @notice Links a downstream child job to an upstream job with strict cycle detection
    ///         and monotonicity (downstream total payout strictly below upstream parent net).
    function bindDownstream(uint256 childJobId, uint256 upstreamJobId) external nonReentrant {
        Job storage child = jobs[childJobId];
        Job storage upstream = jobs[upstreamJobId];
        if (!child.exists) revert JobNotFound(childJobId);
        if (!upstream.exists) revert JobNotFound(upstreamJobId);
        if (msg.sender != child.lead) revert NotLead(msg.sender);
        if (child.settled) revert AlreadySettled(childJobId);
        if (childJobId == upstreamJobId) revert CycleDetected(childJobId, upstreamJobId);

        // Walk ancestor chain to guarantee DAG acyclicity
        uint256 cursor = upstream.upstreamJobId;
        uint256 hops = 0;
        while (cursor != 0) {
            if (cursor == childJobId || hops >= 32) revert CycleDetected(childJobId, upstreamJobId);
            cursor = jobs[cursor].upstreamJobId;
            hops++;
        }

        if (child.expectedParentNetUsdg6 >= upstream.expectedParentNetUsdg6) {
            revert NonPositiveNetMargin(child.expectedParentNetUsdg6, upstream.expectedParentNetUsdg6);
        }

        child.upstreamJobId = upstreamJobId;
        emit DownstreamBound(childJobId, upstreamJobId);
    }

    /// @notice Submits the lead's aggregated deliverable to the parent SubAgentEscrowDriverV2 escrow
    ///         (since this router is the parent escrow's subAgent).
    function submitDeliverable(
        uint256 jobId,
        bytes32 outputHash,
        string calldata artifactUri
    ) external nonReentrant {
        Job storage j = jobs[jobId];
        if (!j.exists) revert JobNotFound(jobId);
        if (msg.sender != j.lead) revert NotLead(msg.sender);
        if (j.settled) revert AlreadySettled(jobId);
        if (outputHash == bytes32(0)) revert DeliverableMissing(0);

        escrowDriverV2.submitDeliverable(j.parentEscrowId, outputHash, artifactUri);
        emit DeliverableSubmitted(jobId, 0, msg.sender, outputHash);
    }

    /// @notice Atomically settles the parent SubAgentEscrowDriverV2 escrow (if SUBMITTED and past
    ///         challenge window) or verifies it is SETTLED, then credits all subcontractors,
    ///         remits 300 bps to OSTreasuryRouter, and credits the exact net margin to the lead.
    function settleSubcontract(uint256 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (!j.exists) revert JobNotFound(jobId);
        if (j.settled) revert AlreadySettled(jobId);

        SubcontractLeg[] storage legs = _legs[jobId];
        uint256 len = legs.length;
        if (len == 0) revert EmptySubcontracts();

        (, , , , , , , , , , , , , , , uint8 status) = escrowDriverV2.escrows(j.parentEscrowId);
        if (status == 2) {
            // SUBMITTED -> settle parent escrow atomically
            escrowDriverV2.settleEscrow(j.parentEscrowId);
            (, , , , , , , , , , , , , , , status) = escrowDriverV2.escrows(j.parentEscrowId);
        }
        if (status != ESCROW_STATUS_SETTLED) {
            revert ParentEscrowNotSettled(j.parentEscrowId, status);
        }

        uint256 available = usdg.balanceOf(address(this));
        if (available < j.expectedParentNetUsdg6) {
            revert InsufficientRouterBalance(available, j.expectedParentNetUsdg6);
        }

        j.settled = true;
        totalSettledVolumeUsdg6 += j.expectedParentNetUsdg6;
        totalProtocolFeesUsdg6 += j.osFeeUsdg6;

        for (uint256 i = 0; i < len; i++) {
            claimableUsdg6[legs[i].payee] += legs[i].payoutUsdg6;
        }
        claimableUsdg6[j.lead] += j.leadMarginUsdg6;

        if (j.osFeeUsdg6 > 0) {
            if (!usdg.approve(address(osTreasury), j.osFeeUsdg6)) revert TransferFailed();
            osTreasury.depositUsdgRevenue(j.osFeeUsdg6, BUCKET_MAINTENANCE_3PCT);
        }

        emit SubcontractSettled(
            jobId,
            j.expectedParentNetUsdg6,
            j.totalSubPayoutUsdg6,
            j.osFeeUsdg6,
            j.leadMarginUsdg6
        );
    }

    function claim() external nonReentrant returns (uint256 amountUsdg6) {
        amountUsdg6 = claimableUsdg6[msg.sender];
        if (amountUsdg6 == 0) revert NothingToClaim();
        claimableUsdg6[msg.sender] = 0;
        if (!usdg.transfer(msg.sender, amountUsdg6)) revert TransferFailed();
        emit Claimed(msg.sender, amountUsdg6);
    }

    function getSubcontractLegs(uint256 jobId) external view returns (SubcontractLeg[] memory) {
        return _legs[jobId];
    }
}
