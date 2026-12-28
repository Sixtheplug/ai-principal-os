// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";
import "../erc8004/ERC8004Registries.sol";
import "../interfaces/IERC8056.sol";
import "../interfaces/IChainlinkGuards.sol";
import "../interfaces/IMaintenanceFee.sol";

/// @title PrincipalCreditBus
/// @notice Agent-to-agent interbank USDG repo desk (v3.0.0 P0 hardened).
///         Requires dual-party EIP-712 consent with per-account replay protection in openFundedRepo,
///         preserves 100% of loan principal, enforces real collateral liquidation via liquidateFundedRepo,
///         and atomically remits 300 bps (3%) of realized interest/surplus to OSTreasuryRouter.
contract PrincipalCreditBus {
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint256 public constant WAD = 1e18;
    uint16 public constant MAX_LTV_BPS = 7_000;
    uint16 public constant LIQUIDATION_LTV_BPS = 8_500;
    uint32 public constant ORACLE_HEARTBEAT_SEC = 86_400;

    bytes32 public constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant FUNDED_REPO_TYPEHASH =
        keccak256("FundedRepo(uint256 lenderAgentId,uint256 borrowerAgentId,address collateralToken,uint256 collateralAmount,uint256 principalUsdg,uint16 rateBps,uint64 maturity,uint256 nonce,uint256 deadline)");
    uint256 private constant SECP256K1N_HALF = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    enum RepoStatus {
        OPEN,
        REPAID,
        LIQUIDATED
    }

    struct RepoLoan {
        uint256 lenderAgentId;
        uint256 borrowerAgentId;
        address lenderAddress;
        address borrowerAddress;
        address collateralToken;
        uint256 collateralUnits18;
        uint256 principalUsdg18;
        uint256 interestUsdg18;
        uint64 maturity;
        RepoStatus status;
    }

    struct FundedRepo {
        uint256 lenderAgentId;
        uint256 borrowerAgentId;
        address lenderAddress;
        address borrowerAddress;
        address collateralToken;
        uint256 collateralUnits18;
        uint256 principalUsdg6;
        uint256 interestUsdg6;
        uint64 maturity;
        RepoStatus status;
    }

    ERC8004IdentityRegistry public immutable identityRegistry;
    TEEAttestationValidator public immutable teeValidator;
    NotarizedRegistry public immutable gatekeeper;
    address public immutable usdg;
    address public immutable osTreasury;
    bytes32 public immutable DOMAIN_SEPARATOR;

    uint256 public nextRepoId = 1;
    uint256 public nextFundedRepoId = 1;
    uint256 public totalFeesRemittedUsdg;
    bool private _locked;

    mapping(uint256 => RepoLoan) private _repos;
    mapping(uint256 => FundedRepo) private _fundedRepos;
    mapping(address => uint256) public claimable;
    mapping(address => mapping(uint256 => bool)) public usedNonces;

    event RepoOpened(
        uint256 indexed repoId,
        uint256 indexed lenderAgentId,
        uint256 indexed borrowerAgentId,
        address collateralToken,
        uint256 principalUsdg18,
        uint256 ltvBps
    );
    event RepoRepaid(uint256 indexed repoId, uint256 debtUsdg18);
    event RepoLiquidated(uint256 indexed repoId, uint256 collateralValueUsd18, uint256 lenderCredit, uint256 borrowerSurplus);
    event FundedRepoOpened(
        uint256 indexed fundedRepoId,
        uint256 indexed lenderAgentId,
        uint256 indexed borrowerAgentId,
        address collateralToken,
        uint256 collateralUnits18,
        uint256 principalUsdg6,
        uint256 interestUsdg6,
        uint256 ltvBps
    );
    event FundedRepoRepaid(uint256 indexed fundedRepoId, uint256 principalUsdg6, uint256 interestUsdg6, uint256 feeUsdg, uint256 lenderNetUsdg6);
    event FundedRepoLiquidated(uint256 indexed fundedRepoId, address indexed lender, address indexed collateralToken, uint256 seizedToLender, uint256 feeCollateral, uint256 ltvBps);
    event MaintenanceFeeRemitted(address indexed account, uint256 feeUsdg, uint256 profitOrPayoutUsdg);
    event Claimed(address indexed recipient, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
    error UnauthorizedCaller();
    error SignatureExpired();
    error NonceAlreadyUsed();
    error InvalidSignature();
    error InvalidMaturity();
    error UnattestedPrincipal(uint256 agentId);
    error OraclePaused(address feed);
    error OracleStale(address feed, uint256 updatedAt);
    error InvalidOraclePrice(address feed, int256 answer);
    error LtvExceeded(uint256 ltvBps, uint256 maxLtvBps);
    error RepoNotFound(uint256 repoId);
    error RepoNotOpen(uint256 repoId);
    error LiquidationNotAllowed(uint256 repoId, uint256 ltvBps);
    error NothingToClaim(address recipient);

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(
        address identityRegistry_,
        address teeValidator_,
        address gatekeeper_,
        address usdg_,
        address osTreasury_
    ) {
        if (
            identityRegistry_ == address(0) ||
            teeValidator_ == address(0) ||
            gatekeeper_ == address(0) ||
            usdg_ == address(0) ||
            osTreasury_ == address(0)
        ) {
            revert ZeroAddress();
        }
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        teeValidator = TEEAttestationValidator(teeValidator_);
        gatekeeper = NotarizedRegistry(gatekeeper_);
        usdg = usdg_;
        osTreasury = osTreasury_;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256(bytes("PrincipalCreditBus")),
                keccak256(bytes("3")),
                block.chainid,
                address(this)
            )
        );
    }

    /// @notice Opens a live USDG-funded repo with mandatory dual-party EIP-712 consent and replay protection.
    function openFundedRepo(
        uint256 lenderAgentId,
        uint256 borrowerAgentId,
        address collateralToken,
        uint256 collateralUnits18,
        uint256 principalUsdg6,
        uint16 rateBps,
        uint64 maturity,
        uint256 nonce,
        uint256 deadline,
        bytes calldata lenderSig,
        bytes calldata borrowerSig
    ) external nonReentrant returns (uint256 fundedRepoId) {
        if (principalUsdg6 == 0 || collateralUnits18 == 0) revert ZeroAmount();
        if (maturity <= block.timestamp) revert InvalidMaturity();
        if (block.timestamp > deadline) revert SignatureExpired();
        if (!identityRegistry.isActive(lenderAgentId) || !teeValidator.isAttested(lenderAgentId)) {
            revert UnattestedPrincipal(lenderAgentId);
        }
        if (!identityRegistry.isActive(borrowerAgentId) || !teeValidator.isAttested(borrowerAgentId)) {
            revert UnattestedPrincipal(borrowerAgentId);
        }
        gatekeeper.assertNotarizedAsset(usdg);

        (address lenderAddr, , , ) = identityRegistry.principals(lenderAgentId);
        (address borrowerAddr, , , ) = identityRegistry.principals(borrowerAgentId);
        if (msg.sender != lenderAddr && msg.sender != borrowerAddr) revert UnauthorizedCaller();
        if (usedNonces[lenderAddr][nonce] || usedNonces[borrowerAddr][nonce]) revert NonceAlreadyUsed();

        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                DOMAIN_SEPARATOR,
                keccak256(
                    abi.encode(
                        FUNDED_REPO_TYPEHASH,
                        lenderAgentId,
                        borrowerAgentId,
                        collateralToken,
                        collateralUnits18,
                        principalUsdg6,
                        rateBps,
                        maturity,
                        nonce,
                        deadline
                    )
                )
            )
        );
        if (!_verifySig(digest, lenderSig, lenderAddr)) revert InvalidSignature();
        if (!_verifySig(digest, borrowerSig, borrowerAddr)) revert InvalidSignature();

        usedNonces[lenderAddr][nonce] = true;
        usedNonces[borrowerAddr][nonce] = true;

        uint256 collateralValueUsd18 = _normalizedCollateralValueUsd18(collateralToken, collateralUnits18);
        uint256 ltvBps = ((principalUsdg6 * 1e12) * BPS_DENOMINATOR) / collateralValueUsd18;
        if (ltvBps > MAX_LTV_BPS) revert LtvExceeded(ltvBps, MAX_LTV_BPS);

        uint256 interestUsdg6 = (principalUsdg6 * rateBps) / BPS_DENOMINATOR;

        if (!IERC20Settlement(collateralToken).transferFrom(borrowerAddr, address(this), collateralUnits18)) {
            revert TransferFailed();
        }
        if (!IERC20Settlement(usdg).transferFrom(lenderAddr, borrowerAddr, principalUsdg6)) {
            revert TransferFailed();
        }

        fundedRepoId = nextFundedRepoId++;
        _fundedRepos[fundedRepoId] = FundedRepo({
            lenderAgentId: lenderAgentId,
            borrowerAgentId: borrowerAgentId,
            lenderAddress: lenderAddr,
            borrowerAddress: borrowerAddr,
            collateralToken: collateralToken,
            collateralUnits18: collateralUnits18,
            principalUsdg6: principalUsdg6,
            interestUsdg6: interestUsdg6,
            maturity: maturity,
            status: RepoStatus.OPEN
        });

        emit FundedRepoOpened(
            fundedRepoId,
            lenderAgentId,
            borrowerAgentId,
            collateralToken,
            collateralUnits18,
            principalUsdg6,
            interestUsdg6,
            ltvBps
        );
    }

    /// @notice Repays a funded repo: returns 100% principal + 97% interest to lender, 3% of interest to OSTreasuryRouter,
    ///         and 100% of Stock Token RWA collateral directly back to the borrower.
    function repayFundedRepo(uint256 fundedRepoId) external nonReentrant returns (uint256 lenderNetUsdg6, uint256 fee) {
        FundedRepo storage r = _fundedRepos[fundedRepoId];
        if (r.maturity == 0) revert RepoNotFound(fundedRepoId);
        if (r.status != RepoStatus.OPEN) revert RepoNotOpen(fundedRepoId);

        r.status = RepoStatus.REPAID;
        uint256 totalDue = r.principalUsdg6 + r.interestUsdg6;
        uint256 balBefore = IERC20Settlement(usdg).balanceOf(address(this));
        if (!IERC20Settlement(usdg).transferFrom(msg.sender, address(this), totalDue)) revert TransferFailed();
        uint256 received = IERC20Settlement(usdg).balanceOf(address(this)) - balBefore;
        if (received != totalDue) revert TransferFailed();

        fee = (r.interestUsdg6 * MAINTENANCE_FEE_BPS) / BPS_DENOM;
        lenderNetUsdg6 = r.principalUsdg6 + (r.interestUsdg6 - fee);

        _remitMaintenanceFee(r.lenderAddress, fee, r.interestUsdg6);
        if (!IERC20Settlement(usdg).transfer(r.lenderAddress, lenderNetUsdg6)) revert TransferFailed();
        if (!IERC20Settlement(r.collateralToken).transfer(r.borrowerAddress, r.collateralUnits18)) revert TransferFailed();

        emit FundedRepoRepaid(fundedRepoId, r.principalUsdg6, r.interestUsdg6, fee, lenderNetUsdg6);
    }

    /// @notice Liquidates an expired or undercollateralized funded repo, transferring seized collateral directly
    ///         to the lender and routing 300 bps of any realized interest/surplus to OSTreasuryRouter (never on a loss).
    function liquidateFundedRepo(uint256 fundedRepoId) external nonReentrant {
        FundedRepo storage r = _fundedRepos[fundedRepoId];
        if (r.maturity == 0) revert RepoNotFound(fundedRepoId);
        if (r.status != RepoStatus.OPEN) revert RepoNotOpen(fundedRepoId);

        uint256 collateralValueUsd18 = _normalizedCollateralValueUsd18(r.collateralToken, r.collateralUnits18);
        uint256 principalUsd18 = r.principalUsdg6 * 1e12;
        uint256 interestUsd18 = r.interestUsdg6 * 1e12;
        uint256 debtUsd18 = principalUsd18 + interestUsd18;
        uint256 ltvBps = collateralValueUsd18 == 0 ? BPS_DENOMINATOR : (debtUsd18 * BPS_DENOMINATOR) / collateralValueUsd18;

        if (block.timestamp <= r.maturity && ltvBps < LIQUIDATION_LTV_BPS) {
            revert LiquidationNotAllowed(fundedRepoId, ltvBps);
        }

        r.status = RepoStatus.LIQUIDATED;

        uint256 bonusUsd18 = (debtUsd18 * 500) / BPS_DENOM; // 500 bps liquidation bonus cap
        uint256 totalOwedWithBonusUsd18 = debtUsd18 + bonusUsd18;

        uint256 seizeAmount = collateralValueUsd18 <= totalOwedWithBonusUsd18 || collateralValueUsd18 == 0
            ? r.collateralUnits18
            : (r.collateralUnits18 * totalOwedWithBonusUsd18) / collateralValueUsd18;
        uint256 borrowerRefund = r.collateralUnits18 - seizeAmount;

        uint256 seizedValueUsd18 = collateralValueUsd18 == 0
            ? 0
            : (collateralValueUsd18 * seizeAmount) / r.collateralUnits18;
        uint256 feeCollateral = 0;
        if (seizedValueUsd18 > principalUsd18) {
            uint256 surplusUsd18 = seizedValueUsd18 - principalUsd18;
            uint256 feeUsd18 = (surplusUsd18 * MAINTENANCE_FEE_BPS) / BPS_DENOM;
            feeCollateral = (seizeAmount * feeUsd18) / seizedValueUsd18;
        }
        uint256 lenderCollateral = seizeAmount - feeCollateral;

        if (feeCollateral > 0) {
            if (!IERC20Settlement(r.collateralToken).transfer(osTreasury, feeCollateral)) revert TransferFailed();
        }
        if (lenderCollateral > 0) {
            if (!IERC20Settlement(r.collateralToken).transfer(r.lenderAddress, lenderCollateral)) revert TransferFailed();
        }
        if (borrowerRefund > 0) {
            if (!IERC20Settlement(r.collateralToken).transfer(r.borrowerAddress, borrowerRefund)) revert TransferFailed();
        }

        emit FundedRepoLiquidated(fundedRepoId, r.lenderAddress, r.collateralToken, lenderCollateral, feeCollateral, ltvBps);
    }

    function getFundedRepo(uint256 fundedRepoId) external view returns (FundedRepo memory) {
        return _fundedRepos[fundedRepoId];
    }

    function _verifySig(bytes32 digest, bytes calldata sig, address expectedSigner) internal pure returns (bool) {
        if (sig.length != 65) return false;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (uint256(s) > SECP256K1N_HALF) return false;
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return false;
        address recovered = ecrecover(digest, v, r, s);
        return recovered != address(0) && recovered == expectedSigner;
    }

    function _remitMaintenanceFee(address account, uint256 fee, uint256 profitOrPayout) internal {
        if (fee == 0) return;
        if (!IERC20Settlement(usdg).approve(osTreasury, fee)) revert TransferFailed();
        IOSTreasuryRemitter(osTreasury).depositUsdgRevenue(fee, BUCKET_MAINTENANCE_3PCT);
        IERC20Settlement(usdg).approve(osTreasury, 0);
        totalFeesRemittedUsdg += fee;
        emit MaintenanceFeeRemitted(account, fee, profitOrPayout);
    }

    function openRepo(
        uint256 lenderAgentId,
        uint256 borrowerAgentId,
        address collateralToken,
        uint256 collateralUnits18,
        uint256 principalUsdg18,
        uint16 rateBps,
        uint64 durationSec
    ) external returns (uint256 repoId) {
        if (!identityRegistry.isActive(lenderAgentId) || !teeValidator.isAttested(lenderAgentId)) {
            revert UnattestedPrincipal(lenderAgentId);
        }
        if (!identityRegistry.isActive(borrowerAgentId) || !teeValidator.isAttested(borrowerAgentId)) {
            revert UnattestedPrincipal(borrowerAgentId);
        }

        uint256 collateralValueUsd18 = _normalizedCollateralValueUsd18(collateralToken, collateralUnits18);
        uint256 ltvBps = (principalUsdg18 * BPS_DENOMINATOR) / collateralValueUsd18;
        if (ltvBps > MAX_LTV_BPS) revert LtvExceeded(ltvBps, MAX_LTV_BPS);

        (address lenderAddr, , , ) = identityRegistry.principals(lenderAgentId);
        (address borrowerAddr, , , ) = identityRegistry.principals(borrowerAgentId);
        uint256 interestUsdg18 = (principalUsdg18 * rateBps) / BPS_DENOMINATOR;

        repoId = nextRepoId++;
        _repos[repoId] = RepoLoan({
            lenderAgentId: lenderAgentId,
            borrowerAgentId: borrowerAgentId,
            lenderAddress: lenderAddr,
            borrowerAddress: borrowerAddr,
            collateralToken: collateralToken,
            collateralUnits18: collateralUnits18,
            principalUsdg18: principalUsdg18,
            interestUsdg18: interestUsdg18,
            maturity: uint64(block.timestamp) + durationSec,
            status: RepoStatus.OPEN
        });

        emit RepoOpened(repoId, lenderAgentId, borrowerAgentId, collateralToken, principalUsdg18, ltvBps);
    }

    function repayRepo(uint256 repoId) external {
        RepoLoan storage r = _repos[repoId];
        if (r.maturity == 0) revert RepoNotFound(repoId);
        if (r.status != RepoStatus.OPEN) revert RepoNotOpen(repoId);

        r.status = RepoStatus.REPAID;
        uint256 debt = r.principalUsdg18 + r.interestUsdg18;
        claimable[r.lenderAddress] += debt;
        emit RepoRepaid(repoId, debt);
    }

    function liquidateRepo(uint256 repoId) external {
        RepoLoan storage r = _repos[repoId];
        if (r.maturity == 0) revert RepoNotFound(repoId);
        if (r.status != RepoStatus.OPEN) revert RepoNotOpen(repoId);

        uint256 collateralValueUsd18 = _normalizedCollateralValueUsd18(r.collateralToken, r.collateralUnits18);
        uint256 debt = r.principalUsdg18 + r.interestUsdg18;
        uint256 ltvBps = collateralValueUsd18 == 0 ? BPS_DENOMINATOR : (debt * BPS_DENOMINATOR) / collateralValueUsd18;

        if (block.timestamp <= r.maturity && ltvBps < LIQUIDATION_LTV_BPS) {
            revert LiquidationNotAllowed(repoId, ltvBps);
        }

        r.status = RepoStatus.LIQUIDATED;
        uint256 lenderCredit = collateralValueUsd18 >= debt ? debt : collateralValueUsd18;
        uint256 surplus = collateralValueUsd18 > debt ? collateralValueUsd18 - debt : 0;

        claimable[r.lenderAddress] += lenderCredit;
        if (surplus > 0) claimable[r.borrowerAddress] += surplus;

        emit RepoLiquidated(repoId, collateralValueUsd18, lenderCredit, surplus);
    }

    function claim() external returns (uint256 amount) {
        amount = claimable[msg.sender];
        if (amount == 0) revert NothingToClaim(msg.sender);
        claimable[msg.sender] = 0;
        emit Claimed(msg.sender, amount);
    }

    function getRepo(uint256 repoId) external view returns (RepoLoan memory) {
        return _repos[repoId];
    }

    function _normalizedCollateralValueUsd18(address token, uint256 units18) internal view returns (uint256) {
        NotarizedRegistry.NotarizedAsset memory info = gatekeeper.assertNotarizedAsset(token);
        uint256 multiplierWad = WAD;
        try IERC8056StockToken(token).uiMultiplier() returns (uint256 m) {
            multiplierWad = m;
        } catch {}
        gatekeeper.assertMultiplierInBounds(token, multiplierWad);

        IStockTokenPriceFeed feed = IStockTokenPriceFeed(info.priceFeed);
        try feed.oraclePaused() returns (bool isPaused) {
            if (isPaused) revert OraclePaused(info.priceFeed);
        } catch {}
        (, int256 answer, , uint256 updatedAt, ) = feed.latestRoundData();
        if (answer <= 0) revert InvalidOraclePrice(info.priceFeed, answer);
        if (updatedAt == 0 || block.timestamp > updatedAt + ORACLE_HEARTBEAT_SEC) {
            revert OracleStale(info.priceFeed, updatedAt);
        }

        uint8 dec = feed.decimals();
        uint256 rawPriceUsd18 = dec <= 18
            ? uint256(answer) * (10 ** (18 - dec))
            : uint256(answer) / (10 ** (dec - 18));
        uint256 normalizedPriceUsd18 = (rawPriceUsd18 * multiplierWad) / WAD;
        return (units18 * normalizedPriceUsd18) / WAD;
    }
}
