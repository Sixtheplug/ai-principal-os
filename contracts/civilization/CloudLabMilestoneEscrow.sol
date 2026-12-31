// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IUsdgCloudLab {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IOSTreasuryCloudLab {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

/// @title CloudLabMilestoneEscrow
/// @notice ORDER-0076 (#289, #311): Physical synthesis & robotic assay milestone escrow.
///         Sponsors fund USDG escrow against a specHash; providers submit verified assay
///         digests matching specHash; settlement routes 300 bps ceiling OS fee to
///         OSTreasuryRouter. Includes permissionless refundExpiredMilestone() escape hatch.
contract CloudLabMilestoneEscrow {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    struct Milestone {
        address sponsor;
        address provider;
        bytes32 specHash;
        uint256 amountUsdg6;
        uint64 deadline;
        bytes32 milestoneDigest;
        bool assayPassed;
        bool settled;
        bool refunded;
    }

    address public immutable owner;
    IUsdgCloudLab public immutable usdg;
    IOSTreasuryCloudLab public immutable osTreasuryRouter;
    address public immutable subAgentEscrowV2;
    address public immutable escrowArbitrator;

    uint256 public totalMilestones;
    mapping(uint256 => Milestone) public milestones;
    uint256 private _locked = 1;

    event MilestoneCreated(uint256 indexed escrowId, address indexed sponsor, address indexed provider, bytes32 specHash, uint256 amountUsdg6, uint64 deadline);
    event AssaySubmitted(uint256 indexed escrowId, bytes32 milestoneDigest, bool passed);
    event MilestoneSettled(uint256 indexed escrowId, address indexed provider, uint256 netUsdg6, uint256 osFeeUsdg6);
    event MilestoneRefunded(uint256 indexed escrowId, address indexed sponsor, uint256 amountUsdg6);

    error ZeroAddress();
    error ZeroHash();
    error ZeroAmount();
    error InvalidDeadline();
    error MilestoneNotFound();
    error AlreadyClosed();
    error DeadlinePassed();
    error DeadlineNotReached();
    error UnauthorizedCaller();
    error SpecHashMismatch();
    error AssayDidNotPass();
    error InvalidLabSignature();
    error TransferFailed();
    error Reentrancy();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(
        address _usdg,
        address _osTreasuryRouter,
        address _subAgentEscrowV2,
        address _escrowArbitrator,
        address _owner
    ) {
        if (
            _usdg == address(0) ||
            _osTreasuryRouter == address(0) ||
            _subAgentEscrowV2 == address(0) ||
            _escrowArbitrator == address(0) ||
            _owner == address(0)
        ) revert ZeroAddress();
        usdg = IUsdgCloudLab(_usdg);
        osTreasuryRouter = IOSTreasuryCloudLab(_osTreasuryRouter);
        subAgentEscrowV2 = _subAgentEscrowV2;
        escrowArbitrator = _escrowArbitrator;
        owner = _owner;
    }

    function createMilestone(
        address provider,
        bytes32 specHash,
        uint256 amountUsdg6,
        uint64 deadline
    ) external nonReentrant returns (uint256 escrowId) {
        if (provider == address(0) || provider == msg.sender) revert ZeroAddress();
        if (specHash == bytes32(0)) revert ZeroHash();
        if (amountUsdg6 == 0) revert ZeroAmount();
        if (deadline <= block.timestamp) revert InvalidDeadline();

        if (!usdg.transferFrom(msg.sender, address(this), amountUsdg6)) revert TransferFailed();

        escrowId = ++totalMilestones;
        milestones[escrowId] = Milestone({
            sponsor: msg.sender,
            provider: provider,
            specHash: specHash,
            amountUsdg6: amountUsdg6,
            deadline: deadline,
            milestoneDigest: bytes32(0),
            assayPassed: false,
            settled: false,
            refunded: false
        });

        emit MilestoneCreated(escrowId, msg.sender, provider, specHash, amountUsdg6, deadline);
    }

    function submitAssay(
        uint256 escrowId,
        bytes32 observedSpecHash,
        bytes32 milestoneDigest,
        bool passed,
        bytes calldata labSig
    ) external {
        Milestone storage m = milestones[escrowId];
        if (m.sponsor == address(0)) revert MilestoneNotFound();
        if (m.settled || m.refunded) revert AlreadyClosed();
        if (block.timestamp > m.deadline) revert DeadlinePassed();
        if (msg.sender != m.provider && msg.sender != m.sponsor) revert UnauthorizedCaller();
        if (observedSpecHash != m.specHash) revert SpecHashMismatch();
        if (milestoneDigest == bytes32(0)) revert ZeroHash();
        if (!passed) revert AssayDidNotPass();
        if (labSig.length != 65) revert InvalidLabSignature();

        bytes32 structHash = keccak256(
            abi.encode(block.chainid, address(this), escrowId, observedSpecHash, milestoneDigest, passed)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(labSig.offset)
            s := calldataload(add(labSig.offset, 32))
            v := byte(0, calldataload(add(labSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidLabSignature();
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0) || signer != m.provider) revert InvalidLabSignature();

        m.milestoneDigest = milestoneDigest;
        m.assayPassed = true;
        emit AssaySubmitted(escrowId, milestoneDigest, true);
    }

    function settleMilestone(uint256 escrowId) external nonReentrant {
        Milestone storage m = milestones[escrowId];
        if (m.sponsor == address(0)) revert MilestoneNotFound();
        if (m.settled || m.refunded) revert AlreadyClosed();
        if (msg.sender != m.sponsor && msg.sender != escrowArbitrator && msg.sender != owner) revert UnauthorizedCaller();
        if (!m.assayPassed) revert AssayDidNotPass();

        m.settled = true;
        uint256 osFee = (m.amountUsdg6 * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
        uint256 netProvider = m.amountUsdg6 - osFee;

        if (osFee > 0) {
            if (!usdg.approve(address(osTreasuryRouter), osFee)) revert TransferFailed();
            osTreasuryRouter.depositUsdgRevenue(osFee, BUCKET_MAINTENANCE_3PCT);
        }
        if (netProvider > 0) {
            if (!usdg.transfer(m.provider, netProvider)) revert TransferFailed();
        }

        emit MilestoneSettled(escrowId, m.provider, netProvider, osFee);
    }

    /// @notice Permissionless escape hatch returning 100% of USDG to sponsor after deadline.
    function refundExpiredMilestone(uint256 escrowId) external nonReentrant {
        Milestone storage m = milestones[escrowId];
        if (m.sponsor == address(0)) revert MilestoneNotFound();
        if (m.settled || m.refunded) revert AlreadyClosed();
        if (block.timestamp <= m.deadline) revert DeadlineNotReached();

        m.refunded = true;
        if (!usdg.transfer(m.sponsor, m.amountUsdg6)) revert TransferFailed();
        emit MilestoneRefunded(escrowId, m.sponsor, m.amountUsdg6);
    }
}
