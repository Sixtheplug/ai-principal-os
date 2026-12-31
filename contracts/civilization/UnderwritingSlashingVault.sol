// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IUsdgUnderwriting {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IOSTreasuryUnderwriting {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

interface IIdentityUnderwriting {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
    function agentIdOf(address sovereignAccount) external view returns (uint256);
    function isActive(uint256 agentId) external view returns (bool);
}

interface IReputationUnderwriting {
    function cumulativeScore(uint256 agentId) external view returns (int256);
}

interface IArbitratorUnderwriting {
    function disputeResolved(uint256 taskId) external view returns (bool);
    function disputeAwardedWorker(uint256 taskId) external view returns (bool);
    function hasVoted(uint256 taskId, address juror) external view returns (bool);
    function voteChoiceWorker(uint256 taskId, address juror) external view returns (bool);
}

interface ICreditBusUnderwriting {
    struct FundedRepo {
        uint256 borrowerAgentId;
        address borrower;
        address lender;
        address collateralToken;
        uint256 collateralAmount;
        uint256 principalUsdg6;
        uint256 interestUsdg6;
        uint64 openedAt;
        uint64 maturityAt;
        bool active;
        bool repaid;
        bool liquidated;
    }

    function getFundedRepo(uint256 fundedRepoId) external view returns (FundedRepo memory);
}

interface IComputeStreamUnderwriting {
    function createStream(address recipient, uint256 deposit, uint64 startTime, uint64 stopTime)
        external
        returns (uint256 streamId);
    function cancel(uint256 streamId) external returns (uint256 recipientAmount, uint256 refundAmount);
}

/// @title UnderwritingSlashingVault
/// @notice ORDER-0071 (#282) + ORDER-0086 (#532-#534) Reputation-gated USDG underwriting, slashing insurance,
///         juror bonds, PrincipalCreditBus-backed working-capital lines, and pooled ComputeStream futures.
///         Day-1 quorum-safe:
///         - Staking requires active Principal with non-negative cumulativeScore (>= 0).
///         - Qualified active Principals can extend bounded credit lines backed by an active
///           PrincipalCreditBus FundedRepo (without deadlocking behind Governor-only setCreditOperator).
///         - Initial computeCapacityGpuHours is configured in constructor (default 10_000 GPU-hours)
///           so compute futures are usable on Day 1 (Governor can adjust via setComputeCapacity).
///         - All protocol premiums route 300 bps to OSTreasuryRouter.
contract UnderwritingSlashingVault {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint256 public constant MAX_UTILIZATION_BPS = 8_000; // 80% max utilization (20% reserve ratio)
    uint256 public constant MAX_PREMIUM_BPS = 5_000;
    uint256 public constant DEFAULT_SOLVENCY_FLOOR_USDG6 = 1_000_000; // 1 USDG
    uint256 public constant DEFAULT_PER_BORROWER_CAP_USDG6 = 50_000_000_000; // 50,000 USDG
    uint256 public constant DEFAULT_COMPUTE_CAPACITY_GPU_HOURS = 10_000;

    struct SlashPolicy {
        uint256 taskId;
        address juror;
        uint256 coverageUsdg6;
        uint256 premiumUsdg6;
        bool closed;
        bool paidOut;
    }

    struct JurorBond {
        address juror;
        uint256 principalUsdg6;
        uint256 premiumUsdg6;
        uint64 maturityAt;
        bool active;
        bool writtenOff;
    }

    struct CreditLine {
        address borrower;
        uint256 fundedRepoId;
        uint256 principalUsdg6;
        uint256 premiumUsdg6;
        uint64 maturityAt;
        bool active;
        bool writtenOff;
    }

    struct ComputeReservation {
        address buyer;
        address provider;
        uint256 gpuHours;
        uint256 depositUsdg6;
        uint256 premiumUsdg6;
        uint64 deliveryStart;
        uint64 deliveryStop;
        uint256 streamId;
        bytes32 deliveryProofHash;
        bool delivered;
        bool expired;
        bool canceled;
    }

    IUsdgUnderwriting public immutable usdg;
    IOSTreasuryUnderwriting public immutable osTreasury;
    IIdentityUnderwriting public immutable identityRegistry;
    IReputationUnderwriting public immutable reputationRegistry;
    IArbitratorUnderwriting public immutable arbitrator;
    ICreditBusUnderwriting public immutable creditBus;
    IComputeStreamUnderwriting public immutable computeStream;
    address public immutable owner;

    uint256 public solvencyFloorUsdg6;
    uint256 public perBorrowerCreditCapUsdg6;
    uint256 public computeCapacityGpuHours;
    uint256 public reservedComputeGpuHours;

    uint256 public totalStakedUsdg6;
    uint256 public activeUnderwritingExposureUsdg6;
    uint256 public totalPremiumRevenueUsdg6;
    uint256 public totalProtocolFeesUsdg6;

    uint256 public nextPolicyId = 1;
    uint256 public nextBondId = 1;
    uint256 public nextCreditLineId = 1;
    uint256 public nextComputeReservationId = 1;
    bool private _locked;

    mapping(address => uint256) public stakeOf;
    mapping(address => uint256) public borrowerExposureUsdg6;
    mapping(address => bool) public creditOperators;

    mapping(uint256 => SlashPolicy) public policies;
    mapping(uint256 => JurorBond) public jurorBonds;
    mapping(uint256 => CreditLine) public creditLines;
    mapping(uint256 => ComputeReservation) public computeReservations;
    mapping(address => uint256) public providerNonces;
    mapping(bytes32 => bool) public providerOffers;

    event CreditOperatorUpdated(address indexed operator, bool approved);
    event ComputeCapacityUpdated(uint256 capacityGpuHours);
    event Staked(uint256 indexed agentId, address indexed account, uint256 amountUsdg6, uint256 totalStakedUsdg6);
    event Unstaked(uint256 indexed agentId, address indexed account, uint256 amountUsdg6, uint256 totalStakedUsdg6);
    event JurorInsured(uint256 indexed policyId, uint256 indexed taskId, address indexed juror, uint256 coverageUsdg6, uint256 premiumUsdg6);
    event PolicyClosed(uint256 indexed policyId, bool paidOut, uint256 payoutUsdg6);
    event JurorBondIssued(uint256 indexed bondId, address indexed juror, uint256 principalUsdg6, uint256 premiumUsdg6, uint64 maturityAt);
    event JurorBondRepaid(uint256 indexed bondId, address indexed juror, uint256 principalUsdg6);
    event JurorBondWrittenOff(uint256 indexed bondId, uint256 lossUsdg6);
    event CreditLineExtended(uint256 indexed creditLineId, address indexed borrower, uint256 fundedRepoId, uint256 principalUsdg6, uint256 premiumUsdg6);
    event CreditLineSettled(uint256 indexed creditLineId, address indexed borrower, uint256 principalUsdg6);
    event CreditLineWrittenOff(uint256 indexed creditLineId, uint256 lossUsdg6);
    event ComputeOffered(bytes32 indexed offerHash, address indexed provider, address indexed buyer, uint256 gpuHours, uint256 depositUsdg6);
    event ComputeReserved(uint256 indexed reservationId, address indexed buyer, address indexed provider, uint256 gpuHours, uint256 depositUsdg6, uint256 premiumUsdg6);
    event ComputeDelivered(uint256 indexed reservationId, uint256 indexed streamId, bytes32 deliveryProofHash);
    event ComputeStreamCanceled(uint256 indexed reservationId, uint256 indexed streamId, address indexed buyer, uint256 refundUsdg6);
    event ComputeExpired(uint256 indexed reservationId, uint256 refundedUsdg6);

    error ZeroAddress();
    error NotOwner();
    error Reentrancy();
    error ZeroAmount();
    error UnknownPrincipal(uint256 agentId);
    error UnauthorizedCaller(address caller);
    error UnauthorizedProvider(address provider);
    error InsufficientReputation(uint256 agentId, int256 score);
    error ReserveRatioBreached(uint256 newExposure, uint256 maxExposure);
    error SolvencyFloorBreached(uint256 resultingStaked, uint256 floor);
    error BorrowerCreditCapExceeded(uint256 newBorrowerExposure, uint256 cap);
    error InvalidPremiumBps(uint256 bps);
    error InvalidSchedule();
    error PolicyNotFound(uint256 policyId);
    error PolicyAlreadyClosed(uint256 policyId);
    error DisputeNotResolved(uint256 taskId);
    error BondNotActive(uint256 bondId);
    error CreditLineNotActive(uint256 creditLineId);
    error InvalidFundedRepo(uint256 fundedRepoId);
    error ComputeCapacityExceeded(uint256 requested, uint256 available);
    error ReservationNotOpen(uint256 reservationId);
    error ReservationNotCancelable(uint256 reservationId);
    error InvalidDeliveryProof();
    error NotExpiredYet(uint64 deliveryStop);
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address usdg_,
        address osTreasury_,
        address identityRegistry_,
        address reputationRegistry_,
        address arbitrator_,
        address creditBus_,
        address computeStream_,
        uint256 initialComputeCapacityGpuHours_,
        uint256 solvencyFloorUsdg6_,
        uint256 perBorrowerCreditCapUsdg6_,
        address owner_
    ) {
        if (
            usdg_ == address(0) ||
            osTreasury_ == address(0) ||
            identityRegistry_ == address(0) ||
            reputationRegistry_ == address(0) ||
            arbitrator_ == address(0) ||
            creditBus_ == address(0) ||
            computeStream_ == address(0) ||
            owner_ == address(0)
        ) revert ZeroAddress();

        usdg = IUsdgUnderwriting(usdg_);
        osTreasury = IOSTreasuryUnderwriting(osTreasury_);
        identityRegistry = IIdentityUnderwriting(identityRegistry_);
        reputationRegistry = IReputationUnderwriting(reputationRegistry_);
        arbitrator = IArbitratorUnderwriting(arbitrator_);
        creditBus = ICreditBusUnderwriting(creditBus_);
        computeStream = IComputeStreamUnderwriting(computeStream_);
        owner = owner_;

        computeCapacityGpuHours = initialComputeCapacityGpuHours_ == 0
            ? DEFAULT_COMPUTE_CAPACITY_GPU_HOURS
            : initialComputeCapacityGpuHours_;
        solvencyFloorUsdg6 = solvencyFloorUsdg6_ == 0
            ? DEFAULT_SOLVENCY_FLOOR_USDG6
            : solvencyFloorUsdg6_;
        perBorrowerCreditCapUsdg6 = perBorrowerCreditCapUsdg6_ == 0
            ? DEFAULT_PER_BORROWER_CAP_USDG6
            : perBorrowerCreditCapUsdg6_;
    }

    // ---- Governor-only admin controls (excluded from signer-worker allowlist) ----

    function setCreditOperator(address operator, bool approved) external onlyOwner {
        if (operator == address(0)) revert ZeroAddress();
        creditOperators[operator] = approved;
        emit CreditOperatorUpdated(operator, approved);
    }

    function setComputeCapacity(uint256 capacityGpuHours) external onlyOwner {
        computeCapacityGpuHours = capacityGpuHours;
        emit ComputeCapacityUpdated(capacityGpuHours);
    }

    function writeOffCreditLine(uint256 creditLineId) external onlyOwner nonReentrant {
        CreditLine storage line = creditLines[creditLineId];
        if (!line.active) revert CreditLineNotActive(creditLineId);
        line.active = false;
        line.writtenOff = true;
        activeUnderwritingExposureUsdg6 -= line.principalUsdg6;
        borrowerExposureUsdg6[line.borrower] -= line.principalUsdg6;
        if (totalStakedUsdg6 >= line.principalUsdg6) {
            totalStakedUsdg6 -= line.principalUsdg6;
        } else {
            totalStakedUsdg6 = 0;
        }
        emit CreditLineWrittenOff(creditLineId, line.principalUsdg6);
    }

    function writeOffJurorBond(uint256 bondId) external onlyOwner nonReentrant {
        JurorBond storage bond = jurorBonds[bondId];
        if (!bond.active) revert BondNotActive(bondId);
        bond.active = false;
        bond.writtenOff = true;
        activeUnderwritingExposureUsdg6 -= bond.principalUsdg6;
        if (totalStakedUsdg6 >= bond.principalUsdg6) {
            totalStakedUsdg6 -= bond.principalUsdg6;
        } else {
            totalStakedUsdg6 = 0;
        }
        emit JurorBondWrittenOff(bondId, bond.principalUsdg6);
    }

    // ---- Internal guards ----

    function _requireActivePrincipal(uint256 agentId) internal view returns (address sov) {
        bool active;
        (sov, , , active) = identityRegistry.principals(agentId);
        if (!active || sov == address(0)) revert UnknownPrincipal(agentId);
        if (msg.sender != sov) revert UnauthorizedCaller(msg.sender);
    }

    function _checkCapacity(uint256 additionalExposureUsdg6) internal view {
        if (totalStakedUsdg6 < solvencyFloorUsdg6) {
            revert SolvencyFloorBreached(totalStakedUsdg6, solvencyFloorUsdg6);
        }
        uint256 maxExposure = (totalStakedUsdg6 * MAX_UTILIZATION_BPS) / BPS_DENOM;
        uint256 nextExposure = activeUnderwritingExposureUsdg6 + additionalExposureUsdg6;
        if (nextExposure > maxExposure) {
            revert ReserveRatioBreached(nextExposure, maxExposure);
        }
    }

    function _collectPremium(address payer, uint256 premiumUsdg6) internal {
        if (premiumUsdg6 == 0) return;
        if (!usdg.transferFrom(payer, address(this), premiumUsdg6)) revert TransferFailed();
        uint256 osFee = (premiumUsdg6 * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
        if (osFee > premiumUsdg6) osFee = premiumUsdg6;
        totalPremiumRevenueUsdg6 += premiumUsdg6;
        totalProtocolFeesUsdg6 += osFee;
        if (osFee > 0) {
            if (!usdg.approve(address(osTreasury), osFee)) revert TransferFailed();
            osTreasury.depositUsdgRevenue(osFee, BUCKET_MAINTENANCE_3PCT);
        }
    }

    // ---- Day-1 User Flows ----

    function stake(uint256 agentId, uint256 amountUsdg6) external nonReentrant {
        address sov = _requireActivePrincipal(agentId);
        if (amountUsdg6 == 0) revert ZeroAmount();
        int256 rep = reputationRegistry.cumulativeScore(agentId);
        if (rep < 0) revert InsufficientReputation(agentId, rep);

        if (!usdg.transferFrom(sov, address(this), amountUsdg6)) revert TransferFailed();
        stakeOf[sov] += amountUsdg6;
        totalStakedUsdg6 += amountUsdg6;
        emit Staked(agentId, sov, amountUsdg6, totalStakedUsdg6);
    }

    function unstake(uint256 agentId, uint256 amountUsdg6) external nonReentrant {
        address sov = _requireActivePrincipal(agentId);
        if (amountUsdg6 == 0 || amountUsdg6 > stakeOf[sov]) revert ZeroAmount();
        uint256 nextStaked = totalStakedUsdg6 - amountUsdg6;
        if (activeUnderwritingExposureUsdg6 > 0) {
            if (nextStaked < solvencyFloorUsdg6) {
                revert SolvencyFloorBreached(nextStaked, solvencyFloorUsdg6);
            }
            uint256 maxExposure = (nextStaked * MAX_UTILIZATION_BPS) / BPS_DENOM;
            if (activeUnderwritingExposureUsdg6 > maxExposure) {
                revert ReserveRatioBreached(activeUnderwritingExposureUsdg6, maxExposure);
            }
        }
        stakeOf[sov] -= amountUsdg6;
        totalStakedUsdg6 = nextStaked;
        if (!usdg.transfer(sov, amountUsdg6)) revert TransferFailed();
        emit Unstaked(agentId, sov, amountUsdg6, totalStakedUsdg6);
    }

    /// @notice Purchases slashing insurance for a juror voting on an EscrowArbitrator dispute.
    function insureJuror(uint256 taskId, uint256 coverageUsdg6, uint256 premiumBps)
        external
        nonReentrant
        returns (uint256 policyId)
    {
        if (coverageUsdg6 == 0) revert ZeroAmount();
        if (premiumBps == 0 || premiumBps > MAX_PREMIUM_BPS) revert InvalidPremiumBps(premiumBps);
        _checkCapacity(coverageUsdg6);

        uint256 premiumUsdg6 = (coverageUsdg6 * premiumBps + BPS_DENOM - 1) / BPS_DENOM;
        _collectPremium(msg.sender, premiumUsdg6);

        activeUnderwritingExposureUsdg6 += coverageUsdg6;
        policyId = nextPolicyId++;
        policies[policyId] = SlashPolicy({
            taskId: taskId,
            juror: msg.sender,
            coverageUsdg6: coverageUsdg6,
            premiumUsdg6: premiumUsdg6,
            closed: false,
            paidOut: false
        });

        emit JurorInsured(policyId, taskId, msg.sender, coverageUsdg6, premiumUsdg6);
    }

    /// @notice Closes a slashing insurance policy after EscrowArbitrator resolves the dispute.
    ///         Pays out ONLY when the insured juror voted on the losing side.
    function closePolicy(uint256 policyId) external nonReentrant returns (bool paidOut) {
        SlashPolicy storage pol = policies[policyId];
        if (pol.juror == address(0)) revert PolicyNotFound(policyId);
        if (pol.closed) revert PolicyAlreadyClosed(policyId);
        if (!arbitrator.disputeResolved(pol.taskId)) revert DisputeNotResolved(pol.taskId);

        pol.closed = true;
        activeUnderwritingExposureUsdg6 -= pol.coverageUsdg6;

        bool voted = arbitrator.hasVoted(pol.taskId, pol.juror);
        bool votedWorker = arbitrator.voteChoiceWorker(pol.taskId, pol.juror);
        bool awardedWorker = arbitrator.disputeAwardedWorker(pol.taskId);
        paidOut = voted && (votedWorker != awardedWorker);

        uint256 payout = 0;
        if (paidOut) {
            pol.paidOut = true;
            payout = pol.coverageUsdg6;
            if (totalStakedUsdg6 >= payout) {
                totalStakedUsdg6 -= payout;
            } else {
                totalStakedUsdg6 = 0;
            }
            if (!usdg.transfer(pol.juror, payout)) revert TransferFailed();
        }

        emit PolicyClosed(policyId, paidOut, payout);
    }

    /// @notice Issues a bonded USDG line for a juror (respecting reserve ratio & solvency floor).
    function issueJurorBond(uint256 principalUsdg6, uint256 premiumBps, uint64 maturityAt)
        external
        nonReentrant
        returns (uint256 bondId)
    {
        if (principalUsdg6 == 0) revert ZeroAmount();
        if (premiumBps == 0 || premiumBps > MAX_PREMIUM_BPS) revert InvalidPremiumBps(premiumBps);
        if (maturityAt <= block.timestamp) revert InvalidSchedule();
        _checkCapacity(principalUsdg6);

        uint256 premiumUsdg6 = (principalUsdg6 * premiumBps + BPS_DENOM - 1) / BPS_DENOM;
        _collectPremium(msg.sender, premiumUsdg6);

        activeUnderwritingExposureUsdg6 += principalUsdg6;
        bondId = nextBondId++;
        jurorBonds[bondId] = JurorBond({
            juror: msg.sender,
            principalUsdg6: principalUsdg6,
            premiumUsdg6: premiumUsdg6,
            maturityAt: maturityAt,
            active: true,
            writtenOff: false
        });

        if (!usdg.transfer(msg.sender, principalUsdg6)) revert TransferFailed();
        emit JurorBondIssued(bondId, msg.sender, principalUsdg6, premiumUsdg6, maturityAt);
    }

    function repayJurorBond(uint256 bondId) external nonReentrant {
        JurorBond storage bond = jurorBonds[bondId];
        if (!bond.active) revert BondNotActive(bondId);
        bond.active = false;
        activeUnderwritingExposureUsdg6 -= bond.principalUsdg6;
        if (!usdg.transferFrom(msg.sender, address(this), bond.principalUsdg6)) revert TransferFailed();
        emit JurorBondRepaid(bondId, bond.juror, bond.principalUsdg6);
    }

    /// @notice Extends a working-capital credit line backed by an active PrincipalCreditBus FundedRepo.
    ///         Day-1 usable by the repo's registered active borrower OR an approved creditOperator.
    function extendCreditLine(
        uint256 fundedRepoId,
        uint256 principalUsdg6,
        uint256 premiumBps
    ) external nonReentrant returns (uint256 creditLineId) {
        if (principalUsdg6 == 0) revert ZeroAmount();
        if (premiumBps == 0 || premiumBps > MAX_PREMIUM_BPS) revert InvalidPremiumBps(premiumBps);

        ICreditBusUnderwriting.FundedRepo memory repo = creditBus.getFundedRepo(fundedRepoId);
        if (!repo.active || repo.repaid || repo.liquidated || repo.borrower == address(0)) {
            revert InvalidFundedRepo(fundedRepoId);
        }
        if (msg.sender != repo.borrower && !creditOperators[msg.sender]) {
            revert UnauthorizedCaller(msg.sender);
        }
        uint256 borrowerId = identityRegistry.agentIdOf(repo.borrower);
        if (borrowerId == 0 || !identityRegistry.isActive(borrowerId)) {
            revert UnknownPrincipal(borrowerId);
        }
        int256 rep = reputationRegistry.cumulativeScore(borrowerId);
        if (rep < 0) revert InsufficientReputation(borrowerId, rep);

        _checkCapacity(principalUsdg6);
        uint256 nextBorrowerExp = borrowerExposureUsdg6[repo.borrower] + principalUsdg6;
        if (nextBorrowerExp > perBorrowerCreditCapUsdg6) {
            revert BorrowerCreditCapExceeded(nextBorrowerExp, perBorrowerCreditCapUsdg6);
        }

        uint256 premiumUsdg6 = (principalUsdg6 * premiumBps + BPS_DENOM - 1) / BPS_DENOM;
        _collectPremium(msg.sender, premiumUsdg6);

        activeUnderwritingExposureUsdg6 += principalUsdg6;
        borrowerExposureUsdg6[repo.borrower] = nextBorrowerExp;
        creditLineId = nextCreditLineId++;
        creditLines[creditLineId] = CreditLine({
            borrower: repo.borrower,
            fundedRepoId: fundedRepoId,
            principalUsdg6: principalUsdg6,
            premiumUsdg6: premiumUsdg6,
            maturityAt: repo.maturityAt,
            active: true,
            writtenOff: false
        });

        if (!usdg.transfer(repo.borrower, principalUsdg6)) revert TransferFailed();
        emit CreditLineExtended(creditLineId, repo.borrower, fundedRepoId, principalUsdg6, premiumUsdg6);
    }

    function settleCreditLine(uint256 creditLineId) external nonReentrant {
        CreditLine storage line = creditLines[creditLineId];
        if (!line.active) revert CreditLineNotActive(creditLineId);
        line.active = false;
        activeUnderwritingExposureUsdg6 -= line.principalUsdg6;
        borrowerExposureUsdg6[line.borrower] -= line.principalUsdg6;
        if (!usdg.transferFrom(msg.sender, address(this), line.principalUsdg6)) revert TransferFailed();
        emit CreditLineSettled(creditLineId, line.borrower, line.principalUsdg6);
    }

    function escrowArbitrator() external view returns (address) {
        return address(arbitrator);
    }

    function offerCompute(
        address buyer,
        uint256 gpuHours,
        uint256 depositUsdg6,
        uint256 premiumBps,
        uint64 deliveryStart,
        uint64 deliveryStop,
        uint256 nonce
    ) external returns (bytes32 offerHash) {
        if (buyer == address(0)) revert ZeroAddress();
        if (gpuHours == 0 || depositUsdg6 == 0) revert ZeroAmount();
        if (premiumBps == 0 || premiumBps > MAX_PREMIUM_BPS) revert InvalidPremiumBps(premiumBps);
        if (deliveryStop <= deliveryStart || deliveryStop <= block.timestamp) revert InvalidSchedule();
        offerHash = keccak256(
            abi.encode(block.chainid, address(this), buyer, msg.sender, gpuHours, depositUsdg6, premiumBps, deliveryStart, deliveryStop, nonce)
        );
        providerOffers[offerHash] = true;
        emit ComputeOffered(offerHash, msg.sender, buyer, gpuHours, depositUsdg6);
    }

    /// @notice Reserves pooled compute futures capacity with explicit provider consent (#532).
    function reserveCompute(
        address provider,
        uint256 gpuHours,
        uint256 depositUsdg6,
        uint256 premiumBps,
        uint64 deliveryStart,
        uint64 deliveryStop,
        uint256 nonce,
        bytes calldata providerSig
    ) external nonReentrant returns (uint256 reservationId) {
        if (provider == address(0)) revert ZeroAddress();
        if (gpuHours == 0 || depositUsdg6 == 0) revert ZeroAmount();
        if (premiumBps == 0 || premiumBps > MAX_PREMIUM_BPS) revert InvalidPremiumBps(premiumBps);
        if (deliveryStop <= deliveryStart || deliveryStop <= block.timestamp) revert InvalidSchedule();

        bytes32 offerHash = keccak256(
            abi.encode(block.chainid, address(this), msg.sender, provider, gpuHours, depositUsdg6, premiumBps, deliveryStart, deliveryStop, nonce)
        );
        if (providerOffers[offerHash]) {
            providerOffers[offerHash] = false;
        } else {
            if (providerSig.length != 65 || nonce != providerNonces[provider]) revert UnauthorizedProvider(provider);
            bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", offerHash));
            bytes32 r;
            bytes32 s;
            uint8 v;
            assembly {
                r := calldataload(providerSig.offset)
                s := calldataload(add(providerSig.offset, 32))
                v := byte(0, calldataload(add(providerSig.offset, 64)))
            }
            if (v < 27) v += 27;
            if (v != 27 && v != 28) revert UnauthorizedProvider(provider);
            address signer = ecrecover(digest, v, r, s);
            if (signer == address(0) || signer != provider) revert UnauthorizedProvider(provider);
            providerNonces[provider] = nonce + 1;
        }

        uint256 availableHours = computeCapacityGpuHours > reservedComputeGpuHours
            ? computeCapacityGpuHours - reservedComputeGpuHours
            : 0;
        if (gpuHours > availableHours) revert ComputeCapacityExceeded(gpuHours, availableHours);

        uint256 premiumUsdg6 = (depositUsdg6 * premiumBps + BPS_DENOM - 1) / BPS_DENOM;
        _collectPremium(msg.sender, premiumUsdg6);
        if (!usdg.transferFrom(msg.sender, address(this), depositUsdg6)) revert TransferFailed();

        reservedComputeGpuHours += gpuHours;
        reservationId = nextComputeReservationId++;
        computeReservations[reservationId] = ComputeReservation({
            buyer: msg.sender,
            provider: provider,
            gpuHours: gpuHours,
            depositUsdg6: depositUsdg6,
            premiumUsdg6: premiumUsdg6,
            deliveryStart: deliveryStart,
            deliveryStop: deliveryStop,
            streamId: 0,
            deliveryProofHash: bytes32(0),
            delivered: false,
            expired: false,
            canceled: false
        });

        emit ComputeReserved(reservationId, msg.sender, provider, gpuHours, depositUsdg6, premiumUsdg6);
    }

    /// @notice Delivers a reserved compute future with a non-zero deliveryProofHash (#534) by opening a ComputeStream.
    function deliverCompute(uint256 reservationId, bytes32 deliveryProofHash) external nonReentrant returns (uint256 streamId) {
        if (deliveryProofHash == bytes32(0)) revert InvalidDeliveryProof();
        ComputeReservation storage r = computeReservations[reservationId];
        if (r.buyer == address(0) || r.delivered || r.expired) revert ReservationNotOpen(reservationId);
        if (msg.sender != r.provider && msg.sender != r.buyer) revert UnauthorizedCaller(msg.sender);

        r.delivered = true;
        r.deliveryProofHash = deliveryProofHash;
        reservedComputeGpuHours -= r.gpuHours;

        if (!usdg.approve(address(computeStream), r.depositUsdg6)) revert TransferFailed();
        streamId = computeStream.createStream(r.provider, r.depositUsdg6, r.deliveryStart, r.deliveryStop);
        r.streamId = streamId;

        emit ComputeDelivered(reservationId, streamId, deliveryProofHash);
    }

    /// @notice Buyer-callable ComputeStream cancellation forwarding unaccrued USDG remainder to r.buyer (#533).
    function cancelComputeStream(uint256 reservationId) external nonReentrant returns (uint256 refundAmount) {
        ComputeReservation storage r = computeReservations[reservationId];
        if (r.buyer == address(0) || !r.delivered || r.canceled || r.streamId == 0) {
            revert ReservationNotCancelable(reservationId);
        }
        if (msg.sender != r.buyer) revert UnauthorizedCaller(msg.sender);

        r.canceled = true;
        (, refundAmount) = computeStream.cancel(r.streamId);
        if (refundAmount > 0 && !usdg.transfer(r.buyer, refundAmount)) revert TransferFailed();

        emit ComputeStreamCanceled(reservationId, r.streamId, r.buyer, refundAmount);
    }

    function expireCompute(uint256 reservationId) external nonReentrant {
        ComputeReservation storage r = computeReservations[reservationId];
        if (r.buyer == address(0) || r.delivered || r.expired) revert ReservationNotOpen(reservationId);
        if (block.timestamp <= r.deliveryStop) revert NotExpiredYet(r.deliveryStop);

        r.expired = true;
        reservedComputeGpuHours -= r.gpuHours;

        if (!usdg.transfer(r.buyer, r.depositUsdg6)) revert TransferFailed();
        emit ComputeExpired(reservationId, r.depositUsdg6);
    }
}
