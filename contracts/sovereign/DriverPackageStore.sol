// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";
import "../erc8004/ERC8004Registries.sol";
import "../interfaces/IMaintenanceFee.sol";

/// @title DriverPackageStore
/// @notice Permissionless Agent App Store (v3.0.0 P1 hardened) with real USDG bond escrow,
///         real USDG royalty settlement, slashed bond sweeping to OSTreasuryRouter, and
///         atomic canonical driver approval in NotarizedRegistry.
contract DriverPackageStore {
    uint16 public constant CANARY_MAX_ALLOCATION_BPS = 200; // 2.00% NAV cap during canary
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    enum PackageStage {
        SUBMITTED,
        CANARY,
        CANONICAL,
        SLASHED
    }

    struct DriverPackage {
        address author;
        address driverImpl;
        bytes32 codeHash;
        string metadataUri;
        uint256 bondUsdg;
        uint64 submittedAt;
        uint64 canaryStartedAt;
        uint16 maxAllocationBps;
        PackageStage stage;
        uint256 totalRoyalties;
    }

    address public owner;
    address public pendingGovernance;
    ERC8004ValidationRegistry public immutable validationRegistry;
    NotarizedRegistry public immutable gatekeeper;
    TEEAttestationValidator public immutable teeValidator;
    address public usdg;
    address public osTreasury;
    address public arbitrator;

    uint256 public minBondUsdg;
    uint64 public canaryDurationSec;
    uint256 public slashedTreasuryBalance;
    uint256 public nextPkgId = 1;

    mapping(uint256 => DriverPackage) private _packages;
    mapping(address => uint256) public claimable;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event GovernanceTransferStaged(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);
    event PaymentConfigUpdated(address indexed usdg, address indexed osTreasury);
    event ArbitratorUpdated(address indexed arbitrator);
    event PackageSubmitted(uint256 indexed pkgId, address indexed author, address indexed driverImpl, bytes32 codeHash, uint256 bondUsdg);
    event PackageEnteredCanary(uint256 indexed pkgId, uint256 validationRequestId, uint16 maxAllocationBps);
    event PackageSlashed(uint256 indexed pkgId, bytes32 reasonHash, uint256 slashedBond);
    event PackagePromotedCanonical(uint256 indexed pkgId, address indexed author, uint256 unlockedBond);
    event RoyaltyAccrued(uint256 indexed pkgId, address indexed author, uint256 amount);
    event Claimed(address indexed recipient, uint256 amount);

    error NotOwner();
    error NotPendingGovernance();
    error ZeroAddress();
    error InvalidPaymentConfig();
    error TransferFailed();
    error BondTooLow(uint256 supplied, uint256 required);
    error PackageNotFound(uint256 pkgId);
    error InvalidStage(PackageStage actual, PackageStage expected);
    error ValidationNotFinalized(uint256 requestId);
    error ArtifactHashMismatch(bytes32 expected, bytes32 actual);
    error CanaryActive(uint64 endsAt);
    error NothingToClaim(address recipient);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(
        address initialOwner,
        address validationRegistry_,
        address gatekeeper_,
        address teeValidator_,
        address usdg_,
        address osTreasury_,
        address arbitrator_,
        uint256 minBondUsdg_,
        uint64 canaryDurationSec_
    ) {
        if (initialOwner == address(0) || validationRegistry_ == address(0) || gatekeeper_ == address(0) || teeValidator_ == address(0)) {
            revert ZeroAddress();
        }
        if (usdg_ == address(0) || osTreasury_ == address(0)) {
            revert InvalidPaymentConfig();
        }
        owner = initialOwner;
        validationRegistry = ERC8004ValidationRegistry(validationRegistry_);
        gatekeeper = NotarizedRegistry(gatekeeper_);
        teeValidator = TEEAttestationValidator(teeValidator_);
        usdg = usdg_;
        osTreasury = osTreasury_;
        arbitrator = arbitrator_ == address(0) ? initialOwner : arbitrator_;
        minBondUsdg = minBondUsdg_;
        canaryDurationSec = canaryDurationSec_ == 0 ? 1 days : canaryDurationSec_;
        emit OwnershipTransferred(address(0), initialOwner);
        emit PaymentConfigUpdated(usdg_, osTreasury_);
        emit ArbitratorUpdated(arbitrator);
    }

    function setPaymentConfig(address usdg_, address osTreasury_) external onlyOwner {
        if (usdg_ == address(0) || osTreasury_ == address(0)) revert InvalidPaymentConfig();
        usdg = usdg_;
        osTreasury = osTreasury_;
        emit PaymentConfigUpdated(usdg_, osTreasury_);
    }

    function setArbitrator(address arbitrator_) external onlyOwner {
        if (arbitrator_ == address(0)) revert ZeroAddress();
        arbitrator = arbitrator_;
        emit ArbitratorUpdated(arbitrator_);
    }

    function governance() external view returns (address) {
        return owner;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function transferGovernance(address newGovernance) external onlyOwner {
        if (newGovernance == address(0)) revert ZeroAddress();
        pendingGovernance = newGovernance;
        emit GovernanceTransferStaged(owner, newGovernance);
    }

    function acceptGovernance() external {
        if (msg.sender != pendingGovernance || pendingGovernance == address(0)) revert NotPendingGovernance();
        address prev = owner;
        owner = pendingGovernance;
        pendingGovernance = address(0);
        emit OwnershipTransferred(prev, owner);
        emit GovernanceTransferred(prev, owner);
    }

    function submitPackage(
        address driverImpl,
        bytes32 codeHash,
        string calldata metadataUri,
        uint256 bondUsdg
    ) external returns (uint256 pkgId) {
        if (driverImpl == address(0)) revert ZeroAddress();
        if (bondUsdg < minBondUsdg) revert BondTooLow(bondUsdg, minBondUsdg);

        if (usdg != address(0)) {
            if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), bondUsdg)) {
                revert TransferFailed();
            }
        }

        pkgId = nextPkgId++;
        _packages[pkgId] = DriverPackage({
            author: msg.sender,
            driverImpl: driverImpl,
            codeHash: codeHash,
            metadataUri: metadataUri,
            bondUsdg: bondUsdg,
            submittedAt: uint64(block.timestamp),
            canaryStartedAt: 0,
            maxAllocationBps: 0,
            stage: PackageStage.SUBMITTED,
            totalRoyalties: 0
        });
        emit PackageSubmitted(pkgId, msg.sender, driverImpl, codeHash, bondUsdg);
    }

    function applyValidationVerdict(uint256 pkgId, uint256 validationRequestId) external {
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (pkg.stage != PackageStage.SUBMITTED) revert InvalidStage(pkg.stage, PackageStage.SUBMITTED);

        (, bytes32 artifactHash, bool finalized, bool passed, ) = validationRegistry.getValidation(validationRequestId);
        if (!finalized) revert ValidationNotFinalized(validationRequestId);
        if (artifactHash != pkg.codeHash) revert ArtifactHashMismatch(pkg.codeHash, artifactHash);

        if (!passed) {
            pkg.stage = PackageStage.SLASHED;
            _sweepSlashed(pkg.bondUsdg);
            emit PackageSlashed(pkgId, artifactHash, pkg.bondUsdg);
            return;
        }

        pkg.stage = PackageStage.CANARY;
        pkg.canaryStartedAt = uint64(block.timestamp);
        pkg.maxAllocationBps = CANARY_MAX_ALLOCATION_BPS;
        emit PackageEnteredCanary(pkgId, validationRequestId, CANARY_MAX_ALLOCATION_BPS);
    }

    uint256 public constant SLASH_CHALLENGE_WINDOW_SEC = 2 days;

    struct SlashClaim {
        bytes32 faultProofHash;
        bytes32 codeHash;
        bytes32 rebuttalHash;
        uint64 claimedAt;
        bool contested;
        bool finalized;
        bool resolvedNotUpheld;
    }

    mapping(uint256 => SlashClaim) public slashClaims;

    event CanarySlashClaimed(uint256 indexed pkgId, address indexed author, bytes32 codeHash, bytes32 faultProofHash, uint64 unlockAt);
    event CanarySlashContested(uint256 indexed pkgId, address indexed author, bytes32 rebuttalHash);
    event CanarySlashResolved(uint256 indexed pkgId, bool upheld);

    error EmptyOrUnverifiableFaultProof();
    error Unauthorized();
    error OnlyArbitrator();
    error SlashClaimAlreadyExists();
    error SlashClaimNotFound();
    error SlashChallengeWindowActive(uint64 unlockAt);
    error SlashChallengeWindowElapsed();
    error SlashClaimPending(uint256 pkgId);
    error SlashClaimContested(uint256 pkgId);

    function slashCanary(uint256 pkgId, bytes32 faultProofHash) external onlyOwner {
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (pkg.stage != PackageStage.CANARY) revert InvalidStage(pkg.stage, PackageStage.CANARY);
        if (faultProofHash == bytes32(0) || faultProofHash == pkg.codeHash) revert EmptyOrUnverifiableFaultProof();
        if (slashClaims[pkgId].claimedAt != 0) revert SlashClaimAlreadyExists();

        uint64 nowTs = uint64(block.timestamp);
        uint64 unlockAt = uint64(block.timestamp + SLASH_CHALLENGE_WINDOW_SEC);
        slashClaims[pkgId] = SlashClaim({
            faultProofHash: faultProofHash,
            codeHash: pkg.codeHash,
            rebuttalHash: bytes32(0),
            claimedAt: nowTs,
            contested: false,
            finalized: false,
            resolvedNotUpheld: false
        });
        emit CanarySlashClaimed(pkgId, pkg.author, pkg.codeHash, faultProofHash, unlockAt);
    }

    function contestCanarySlash(uint256 pkgId, bytes32 rebuttalHash) external {
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (msg.sender != pkg.author) revert Unauthorized();
        if (rebuttalHash == bytes32(0)) revert EmptyOrUnverifiableFaultProof();
        SlashClaim storage sc = slashClaims[pkgId];
        if (sc.claimedAt == 0 || sc.finalized) revert SlashClaimNotFound();
        if (block.timestamp >= uint256(sc.claimedAt) + SLASH_CHALLENGE_WINDOW_SEC) {
            revert SlashChallengeWindowElapsed();
        }
        sc.contested = true;
        sc.rebuttalHash = rebuttalHash;
        emit CanarySlashContested(pkgId, pkg.author, rebuttalHash);
    }

    function finalizeCanarySlash(uint256 pkgId) external onlyOwner {
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (pkg.stage != PackageStage.CANARY) revert InvalidStage(pkg.stage, PackageStage.CANARY);
        SlashClaim storage sc = slashClaims[pkgId];
        if (sc.claimedAt == 0 || sc.finalized) revert SlashClaimNotFound();
        if (sc.contested) revert SlashClaimContested(pkgId);
        uint64 unlockAt = uint64(uint256(sc.claimedAt) + SLASH_CHALLENGE_WINDOW_SEC);
        if (block.timestamp < unlockAt) revert SlashChallengeWindowActive(unlockAt);

        sc.finalized = true;
        pkg.stage = PackageStage.SLASHED;
        pkg.maxAllocationBps = 0;
        _sweepSlashed(pkg.bondUsdg);
        emit PackageSlashed(pkgId, sc.faultProofHash, pkg.bondUsdg);
    }

    /// @notice Neutral arbitration ruling for contested canary slash claims (#667).
    function resolveContestedCanarySlash(uint256 pkgId, bool upholdSlash) external {
        if (msg.sender != arbitrator) revert OnlyArbitrator();
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (pkg.stage != PackageStage.CANARY) revert InvalidStage(pkg.stage, PackageStage.CANARY);
        SlashClaim storage sc = slashClaims[pkgId];
        if (sc.claimedAt == 0 || sc.finalized) revert SlashClaimNotFound();
        if (!sc.contested) revert SlashClaimNotFound();

        sc.finalized = true;
        if (upholdSlash) {
            pkg.stage = PackageStage.SLASHED;
            pkg.maxAllocationBps = 0;
            _sweepSlashed(pkg.bondUsdg);
            emit PackageSlashed(pkgId, sc.faultProofHash, pkg.bondUsdg);
        } else {
            sc.resolvedNotUpheld = true;
        }
        emit CanarySlashResolved(pkgId, upholdSlash);
    }

    function _sweepSlashed(uint256 amount) internal {
        slashedTreasuryBalance += amount;
        if (usdg != address(0) && osTreasury != address(0) && amount > 0) {
            if (!IERC20Settlement(usdg).approve(osTreasury, amount)) revert TransferFailed();
            IOSTreasuryRemitter(osTreasury).depositUsdgRevenue(amount, BUCKET_MAINTENANCE_3PCT);
            IERC20Settlement(usdg).approve(osTreasury, 0);
        }
    }

    function promoteToCanonical(uint256 pkgId) external {
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (pkg.stage != PackageStage.CANARY) revert InvalidStage(pkg.stage, PackageStage.CANARY);
        if (slashClaims[pkgId].claimedAt != 0 && !slashClaims[pkgId].resolvedNotUpheld) {
            revert SlashClaimPending(pkgId);
        }

        uint64 endsAt = pkg.canaryStartedAt + canaryDurationSec;
        if (block.timestamp < endsAt) revert CanaryActive(endsAt);

        pkg.stage = PackageStage.CANONICAL;
        pkg.maxAllocationBps = 10_000;
        claimable[pkg.author] += pkg.bondUsdg;

        if (gatekeeper.owner() == address(this)) {
            gatekeeper.setDriverApproved(pkg.driverImpl, true);
        }
        emit PackagePromotedCanonical(pkgId, pkg.author, pkg.bondUsdg);
    }

    function accrueRoyalty(uint256 pkgId, uint256 amount) external {
        DriverPackage storage pkg = _packages[pkgId];
        if (pkg.submittedAt == 0) revert PackageNotFound(pkgId);
        if (pkg.stage != PackageStage.CANONICAL) revert InvalidStage(pkg.stage, PackageStage.CANONICAL);

        if (usdg != address(0) && amount > 0) {
            if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), amount)) {
                revert TransferFailed();
            }
        }

        pkg.totalRoyalties += amount;
        claimable[pkg.author] += amount;
        emit RoyaltyAccrued(pkgId, pkg.author, amount);
    }

    /// @notice Strict pull-over-push withdrawal for unlocked USDG bonds and accrued author royalties.
    function claimRoyalty() external returns (uint256 amount) {
        amount = claimable[msg.sender];
        if (amount == 0) revert NothingToClaim(msg.sender);
        claimable[msg.sender] = 0;

        if (usdg != address(0)) {
            if (!IERC20Settlement(usdg).transfer(msg.sender, amount)) {
                revert TransferFailed();
            }
        }
        emit Claimed(msg.sender, amount);
    }

    function getPackage(uint256 pkgId) external view returns (DriverPackage memory) {
        return _packages[pkgId];
    }
}
