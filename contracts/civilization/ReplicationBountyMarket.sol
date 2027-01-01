// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IUsdgReplication {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IOSTreasuryReplication {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

interface IIdentityRegistryRep {
    function principals(uint256 agentId)
        external
        view
        returns (address sovereignAccount, string memory agentUri, uint64 registeredAt, bool active);
    function agentIdOf(address account) external view returns (uint256);
}

interface ITeeValidatorRep {
    function isAttested(uint256 agentId) external view returns (bool);
}

/// @title ReplicationBountyMarket
/// @notice ORDER-0076 (#288, #311) + ORDER-0092 (#568, #569, #570): Independent replication & falsification bounty market.
///         Sponsors fund USDG bounties; replicators submit observed vs baseline metrics
///         (>= 25 bps gain for reproduction) attested by an active, TEE-attested Principal;
///         settlement routes 300 bps ceiling OS fee to OSTreasuryRouter. Includes permissionless
///         claimExpiredBounty() and claimUnslashedAuthorBond() escape hatches.
contract ReplicationBountyMarket {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant MIN_GAIN_BPS = 25;
    uint256 public constant SLASH_WINDOW_SEC = 7 days;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    struct Bounty {
        address sponsor;
        address author;
        bytes32 claimDigest;
        uint256 rewardUsdg6;
        uint256 authorBondUsdg6;
        uint64 deadline;
        uint64 failedAt;
        address winningReplicator;
        bytes32 evidenceDigest;
        bool reproduced;
        bool settled;
        bool refunded;
        bool authorBondSlashed;
        bool authorBondWithdrawn;
    }

    address public immutable owner;
    IUsdgReplication public immutable usdg;
    IOSTreasuryReplication public immutable osTreasuryRouter;
    address public immutable escrowArbitrator;
    address public immutable taskOrderbook;
    address public immutable researchSandbox;
    address public immutable identityRegistry;
    address public immutable teeValidator;

    uint256 public totalBounties;
    mapping(uint256 => Bounty) public bounties;
    uint256 private _locked = 1;

    event BountyCreated(uint256 indexed bountyId, address indexed sponsor, address indexed author, bytes32 claimDigest, uint256 rewardUsdg6, uint256 authorBondUsdg6, uint64 deadline);
    event BountySettled(uint256 indexed bountyId, address indexed replicator, bytes32 evidenceDigest, bool reproduced, uint256 netUsdg6, uint256 osFeeUsdg6);
    event AuthorBondSlashed(uint256 indexed bountyId, address indexed challenger, uint256 netUsdg6, uint256 osFeeUsdg6);
    event AuthorBondWithdrawn(uint256 indexed bountyId, address indexed author, uint256 amountUsdg6);
    event BountyRefunded(uint256 indexed bountyId, address indexed sponsor, uint256 amountUsdg6);

    error ZeroAddress();
    error ZeroHash();
    error ZeroAmount();
    error InvalidDeadline();
    error BountyNotFound();
    error AlreadyClosed();
    error ReplicationAlreadyRecorded();
    error DeadlinePassed();
    error DeadlineNotReached();
    error SlashWindowActive();
    error UnauthorizedCaller();
    error InvalidVerifierSignature();
    error UnattestedVerifier();
    error ClaimNotFalsified();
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
        address _escrowArbitrator,
        address _taskOrderbook,
        address _researchSandbox,
        address _identityRegistry,
        address _teeValidator,
        address _owner
    ) {
        if (
            _usdg == address(0) ||
            _osTreasuryRouter == address(0) ||
            _escrowArbitrator == address(0) ||
            _taskOrderbook == address(0) ||
            _researchSandbox == address(0) ||
            _identityRegistry == address(0) ||
            _teeValidator == address(0) ||
            _owner == address(0)
        ) revert ZeroAddress();
        usdg = IUsdgReplication(_usdg);
        osTreasuryRouter = IOSTreasuryReplication(_osTreasuryRouter);
        escrowArbitrator = _escrowArbitrator;
        taskOrderbook = _taskOrderbook;
        researchSandbox = _researchSandbox;
        identityRegistry = _identityRegistry;
        teeValidator = _teeValidator;
        owner = _owner;
    }

    function createBounty(
        bytes32 claimDigest,
        uint256 rewardUsdg6,
        uint64 deadline,
        address author,
        uint256 authorBondUsdg6
    ) external nonReentrant returns (uint256 bountyId) {
        if (claimDigest == bytes32(0)) revert ZeroHash();
        if (rewardUsdg6 == 0 || authorBondUsdg6 == 0) revert ZeroAmount();
        if (author == address(0)) revert ZeroAddress();
        if (deadline <= block.timestamp) revert InvalidDeadline();

        if (!usdg.transferFrom(msg.sender, address(this), rewardUsdg6 + authorBondUsdg6)) revert TransferFailed();

        bountyId = ++totalBounties;
        bounties[bountyId] = Bounty({
            sponsor: msg.sender,
            author: author,
            claimDigest: claimDigest,
            rewardUsdg6: rewardUsdg6,
            authorBondUsdg6: authorBondUsdg6,
            deadline: deadline,
            failedAt: 0,
            winningReplicator: address(0),
            evidenceDigest: bytes32(0),
            reproduced: false,
            settled: false,
            refunded: false,
            authorBondSlashed: false,
            authorBondWithdrawn: false
        });

        emit BountyCreated(bountyId, msg.sender, author, claimDigest, rewardUsdg6, authorBondUsdg6, deadline);
    }

    function submitAndSettleReplication(
        uint256 bountyId,
        address replicator,
        bytes32 evidenceDigest,
        int256 observedScoreBps,
        int256 baselineScoreBps,
        bytes calldata verifierSig
    ) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        if (b.sponsor == address(0)) revert BountyNotFound();
        if (b.settled || b.refunded) revert AlreadyClosed();
        if (b.evidenceDigest != bytes32(0)) revert ReplicationAlreadyRecorded();
        if (block.timestamp > b.deadline) revert DeadlinePassed();
        if (replicator == address(0)) revert ZeroAddress();
        if (evidenceDigest == bytes32(0)) revert ZeroHash();
        if (verifierSig.length != 65) revert InvalidVerifierSignature();

        bytes32 structHash = keccak256(
            abi.encode(block.chainid, address(this), bountyId, b.claimDigest, evidenceDigest, observedScoreBps, baselineScoreBps)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash));
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(verifierSig.offset)
            s := calldataload(add(verifierSig.offset, 32))
            v := byte(0, calldataload(add(verifierSig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert InvalidVerifierSignature();
        address verifier = ecrecover(digest, v, r, s);
        if (verifier == address(0) || verifier == b.sponsor || verifier == b.author || verifier == replicator) {
            revert InvalidVerifierSignature();
        }
        uint256 vAgentId = IIdentityRegistryRep(identityRegistry).agentIdOf(verifier);
        if (vAgentId == 0) revert UnattestedVerifier();
        (address vSov,,, bool vActive) = IIdentityRegistryRep(identityRegistry).principals(vAgentId);
        if (!vActive || vSov != verifier || !ITeeValidatorRep(teeValidator).isAttested(vAgentId)) {
            revert UnattestedVerifier();
        }

        bool reproduced = (observedScoreBps - baselineScoreBps) >= int256(MIN_GAIN_BPS);
        b.winningReplicator = replicator;
        b.evidenceDigest = evidenceDigest;
        b.reproduced = reproduced;

        if (!reproduced) {
            b.failedAt = uint64(block.timestamp);
            emit BountySettled(bountyId, replicator, evidenceDigest, false, 0, 0);
            return;
        }

        b.settled = true;

        uint256 osFee = (b.rewardUsdg6 * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
        uint256 netPayout = b.rewardUsdg6 - osFee;

        if (osFee > 0) {
            if (!usdg.approve(address(osTreasuryRouter), osFee)) revert TransferFailed();
            osTreasuryRouter.depositUsdgRevenue(osFee, BUCKET_MAINTENANCE_3PCT);
        }
        if (netPayout > 0) {
            if (!usdg.transfer(replicator, netPayout)) revert TransferFailed();
        }

        emit BountySettled(bountyId, replicator, evidenceDigest, true, netPayout, osFee);
    }

    function slashAuthorBond(uint256 bountyId, address challenger) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        if (b.sponsor == address(0)) revert BountyNotFound();
        if (b.authorBondSlashed || b.authorBondWithdrawn) revert AlreadyClosed();
        if (b.reproduced || b.evidenceDigest == bytes32(0)) revert ClaimNotFalsified();
        if (msg.sender != escrowArbitrator && msg.sender != b.winningReplicator && msg.sender != owner) {
            revert UnauthorizedCaller();
        }
        if (challenger == address(0)) revert ZeroAddress();

        b.authorBondSlashed = true;
        uint256 osFee = (b.authorBondUsdg6 * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
        uint256 netSlash = b.authorBondUsdg6 - osFee;
        if (osFee > 0) {
            if (!usdg.approve(address(osTreasuryRouter), osFee)) revert TransferFailed();
            osTreasuryRouter.depositUsdgRevenue(osFee, BUCKET_MAINTENANCE_3PCT);
        }
        if (netSlash > 0) {
            if (!usdg.transfer(challenger, netSlash)) revert TransferFailed();
        }
        emit AuthorBondSlashed(bountyId, challenger, netSlash, osFee);
    }

    function withdrawAuthorBond(uint256 bountyId) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        if (b.sponsor == address(0)) revert BountyNotFound();
        if (!b.reproduced || !b.settled) revert ClaimNotFalsified();
        if (b.authorBondSlashed || b.authorBondWithdrawn) revert AlreadyClosed();
        if (msg.sender != b.author) revert UnauthorizedCaller();

        b.authorBondWithdrawn = true;
        if (!usdg.transfer(b.author, b.authorBondUsdg6)) revert TransferFailed();
        emit AuthorBondWithdrawn(bountyId, b.author, b.authorBondUsdg6);
    }

    /// @notice Permissionless escape hatch returning 100% of reward USDG to sponsor after deadline.
    function claimExpiredBounty(uint256 bountyId) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        if (b.sponsor == address(0)) revert BountyNotFound();
        if (b.settled || b.refunded) revert AlreadyClosed();
        if (block.timestamp <= b.deadline) revert DeadlineNotReached();

        b.refunded = true;
        if (!usdg.transfer(b.sponsor, b.rewardUsdg6)) revert TransferFailed();
        if (!b.authorBondSlashed && !b.authorBondWithdrawn && b.evidenceDigest == bytes32(0)) {
            b.authorBondWithdrawn = true;
            if (!usdg.transfer(b.author, b.authorBondUsdg6)) revert TransferFailed();
        }
        emit BountyRefunded(bountyId, b.sponsor, b.rewardUsdg6);
    }

    /// @notice Permissionless refund of unslashed authorBondUsdg6 after deadline + bounded slash window (#568).
    function claimUnslashedAuthorBond(uint256 bountyId) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        if (b.sponsor == address(0)) revert BountyNotFound();
        if (b.authorBondSlashed || b.authorBondWithdrawn) revert AlreadyClosed();
        if (block.timestamp <= b.deadline) revert DeadlineNotReached();
        if (b.failedAt != 0 && block.timestamp <= uint256(b.failedAt) + SLASH_WINDOW_SEC) {
            revert SlashWindowActive();
        }

        b.authorBondWithdrawn = true;
        if (!usdg.transfer(b.author, b.authorBondUsdg6)) revert TransferFailed();
        emit AuthorBondWithdrawn(bountyId, b.author, b.authorBondUsdg6);
    }
}
