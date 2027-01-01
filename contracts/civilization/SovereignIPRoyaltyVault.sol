// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IUsdgRoyalty {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IOSTreasuryRoyalty {
    function depositUsdgRevenue(uint256 amountUsdg6, uint8 bucket) external;
}

interface IProofRegistryRoyalty {
    function isVerified(bytes32 proofId) external view returns (bool);
    function proofs(bytes32 proofId)
        external
        view
        returns (
            uint256 agentId,
            address author,
            bytes32 artifactDigest,
            bytes32 leanProofDigest,
            bytes32 specHash,
            string memory artifactUri,
            uint256 sandboxExperimentId,
            uint64 registeredAt,
            uint32 attestations,
            bool verified,
            bool deprecated
        );
}

/// @title SovereignIPRoyaltyVault
/// @notice ORDER-0076 (#286, #309) + ORDER-0086 (#544): Sovereign IP licensing & pull-over-push royalty vault.
///         Routes mandatory 300 bps ceiling OS fee to OSTreasuryRouter and credits
///         net royalties pro-rata across stakeholder pull balances (withdrawRoyalty()).
contract SovereignIPRoyaltyVault {
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint256 public constant BPS_DENOM = 10_000;
    uint16 public constant MAX_ROYALTY_BPS = 5000;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;

    struct License {
        address licensor;
        bytes32 artifactDigest;
        bytes32 proofId;
        uint16 royaltyBps;
        uint64 registeredAt;
        uint256 totalGrossUsdg6;
    }

    struct StakeholderShare {
        address account;
        uint16 bps;
    }

    address public immutable owner;
    IUsdgRoyalty public immutable usdg;
    IOSTreasuryRoyalty public immutable osTreasuryRouter;
    IProofRegistryRoyalty public immutable proofRegistry;

    uint256 public totalLicenses;
    mapping(bytes32 => License) public licenses;
    mapping(bytes32 => StakeholderShare[]) private _stakeholders;
    mapping(address => uint256) public claimableUsdg6;
    mapping(bytes32 => mapping(address => bool)) public approvedLicenseRegistrars;
    uint256 private _locked = 1;

    event LicenseRegistrarApproved(bytes32 indexed proofId, address indexed registrar, bool approved);
    event LicenseRegistered(bytes32 indexed licenseId, address indexed licensor, bytes32 artifactDigest, bytes32 proofId, uint16 royaltyBps);
    event RoyaltyPaid(bytes32 indexed licenseId, address indexed payer, uint256 grossUsdg6, uint256 netUsdg6, uint256 osFeeUsdg6);
    event RoyaltyWithdrawn(address indexed stakeholder, uint256 amountUsdg6);

    error ZeroAddress();
    error ZeroHash();
    error ZeroAmount();
    error InvalidRoyaltyBps();
    error InvalidStakeholders();
    error InvalidBpsSum();
    error DuplicateStakeholder();
    error UnverifiedProof();
    error ProofArtifactDigestMismatch();
    error UnauthorizedLicenseRegistrar();
    error LicenseAlreadyExists();
    error LicenseNotFound();
    error NothingToWithdraw();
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
        address _proofRegistry,
        address _owner
    ) {
        if (
            _usdg == address(0) ||
            _osTreasuryRouter == address(0) ||
            _proofRegistry == address(0) ||
            _owner == address(0)
        ) revert ZeroAddress();
        usdg = IUsdgRoyalty(_usdg);
        osTreasuryRouter = IOSTreasuryRoyalty(_osTreasuryRouter);
        proofRegistry = IProofRegistryRoyalty(_proofRegistry);
        owner = _owner;
    }

    function approveLicenseRegistrar(bytes32 proofId, address registrar, bool approved) external {
        if (registrar == address(0)) revert ZeroAddress();
        (, address author,,,,,,,,,) = proofRegistry.proofs(proofId);
        if (author == address(0) || msg.sender != author) revert UnauthorizedLicenseRegistrar();
        approvedLicenseRegistrars[proofId][registrar] = approved;
        emit LicenseRegistrarApproved(proofId, registrar, approved);
    }

    function registerLicense(
        bytes32 artifactDigest,
        bytes32 proofId,
        uint16 royaltyBps,
        address[] calldata accounts,
        uint16[] calldata bpsShares
    ) external returns (bytes32 licenseId) {
        if (artifactDigest == bytes32(0) || proofId == bytes32(0)) revert ZeroHash();
        if (!proofRegistry.isVerified(proofId)) revert UnverifiedProof();
        (, address author, bytes32 proofArtifactDigest,,,,,,,,) = proofRegistry.proofs(proofId);
        if (proofArtifactDigest != artifactDigest) revert ProofArtifactDigestMismatch();
        if (msg.sender != author && !approvedLicenseRegistrars[proofId][msg.sender]) {
            revert UnauthorizedLicenseRegistrar();
        }
        if (royaltyBps == 0 || royaltyBps > MAX_ROYALTY_BPS) revert InvalidRoyaltyBps();
        if (accounts.length == 0 || accounts.length != bpsShares.length || accounts.length > 16) revert InvalidStakeholders();

        uint256 sum = 0;
        for (uint256 i = 0; i < accounts.length; i++) {
            if (accounts[i] == address(0)) revert ZeroAddress();
            if (bpsShares[i] == 0) revert InvalidStakeholders();
            for (uint256 j = 0; j < i; j++) {
                if (accounts[j] == accounts[i]) revert DuplicateStakeholder();
            }
            sum += bpsShares[i];
        }
        if (sum != BPS_DENOM) revert InvalidBpsSum();

        licenseId = keccak256(abi.encode("SOVEREIGN_IP_LICENSE_V1", msg.sender, artifactDigest, proofId, royaltyBps, accounts, bpsShares));
        if (licenses[licenseId].registeredAt != 0) revert LicenseAlreadyExists();

        licenses[licenseId] = License({
            licensor: msg.sender,
            artifactDigest: artifactDigest,
            proofId: proofId,
            royaltyBps: royaltyBps,
            registeredAt: uint64(block.timestamp),
            totalGrossUsdg6: 0
        });
        for (uint256 i = 0; i < accounts.length; i++) {
            _stakeholders[licenseId].push(StakeholderShare({account: accounts[i], bps: bpsShares[i]}));
        }
        unchecked {
            totalLicenses += 1;
        }

        emit LicenseRegistered(licenseId, msg.sender, artifactDigest, proofId, royaltyBps);
    }

    function payRoyalty(bytes32 licenseId, uint256 grossUsdg6) external nonReentrant {
        License storage lic = licenses[licenseId];
        if (lic.registeredAt == 0) revert LicenseNotFound();
        if (grossUsdg6 == 0) revert ZeroAmount();

        if (!usdg.transferFrom(msg.sender, address(this), grossUsdg6)) revert TransferFailed();

        uint256 osFee = (grossUsdg6 * MAINTENANCE_FEE_BPS + BPS_DENOM - 1) / BPS_DENOM;
        uint256 netDistributable = grossUsdg6 - osFee;

        if (osFee > 0) {
            if (!usdg.approve(address(osTreasuryRouter), osFee)) revert TransferFailed();
            osTreasuryRouter.depositUsdgRevenue(osFee, BUCKET_MAINTENANCE_3PCT);
        }

        StakeholderShare[] storage shares = _stakeholders[licenseId];
        uint256 allocated = 0;
        for (uint256 i = 0; i < shares.length; i++) {
            uint256 payout = (i == shares.length - 1)
                ? netDistributable - allocated
                : (netDistributable * shares[i].bps) / BPS_DENOM;
            allocated += payout;
            claimableUsdg6[shares[i].account] += payout;
        }
        lic.totalGrossUsdg6 += grossUsdg6;

        emit RoyaltyPaid(licenseId, msg.sender, grossUsdg6, netDistributable, osFee);
    }

    function withdrawRoyalty() external nonReentrant {
        uint256 amount = claimableUsdg6[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        claimableUsdg6[msg.sender] = 0;
        if (!usdg.transfer(msg.sender, amount)) revert TransferFailed();
        emit RoyaltyWithdrawn(msg.sender, amount);
    }

    function stakeholderCount(bytes32 licenseId) external view returns (uint256) {
        return _stakeholders[licenseId].length;
    }
}
