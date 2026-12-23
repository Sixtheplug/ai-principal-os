// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";
import "../erc8004/ERC8004Registries.sol";
import "../interfaces/IERC8056.sol";
import "../interfaces/IChainlinkGuards.sol";
import "../interfaces/IMaintenanceFee.sol";

/// @title PrincipalCreditBus
/// @notice Agent-to-agent interbank USDG repo desk backed by Gatekeeper-notarized ERC-8056 Stock Tokens.
///         Preserves 100% of loan principal and returns RWA collateral directly to the borrower on repayment,
///         while atomically remitting 300 bps (3%) of earned interest in USDG to OSTreasuryRouter.
contract PrincipalCreditBus {
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant BPS_DENOM = 10_000;
    uint256 public constant MAINTENANCE_FEE_BPS = 300;
    uint8 public constant BUCKET_MAINTENANCE_3PCT = 0;
    uint256 public constant WAD = 1e18;
    uint16 public constant MAX_LTV_BPS = 7_000;
    uint16 public constant LIQUIDATION_LTV_BPS = 8_500;
    uint32 public constant ORACLE_HEARTBEAT_SEC = 3_600;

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

    uint256 public nextRepoId = 1;
    uint256 public nextFundedRepoId = 1;
    uint256 public totalFeesRemittedUsdg;
    bool private _locked;

    mapping(uint256 => RepoLoan) private _repos;
    mapping(uint256 => FundedRepo) private _fundedRepos;
    mapping(address => uint256) public claimable;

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
    event MaintenanceFeeRemitted(address indexed account, uint256 feeUsdg, uint256 profitOrPayoutUsdg);
    event Claimed(address indexed recipient, uint256 amount);

    error ZeroAddress();
    error ZeroAmount();
    error Reentrancy();
    error TransferFailed();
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
    }

    /// @notice Opens a live USDG-funded repo backed by escrowed notarized Stock Token RWA collateral.
    function openFundedRepo(
        uint256 lenderAgentId,
        uint256 borrowerAgentId,
        address collateralToken,
        uint256 collateralUnits18,
        uint256 principalUsdg6,
        uint16 rateBps,
        uint64 durationSec
    ) external nonReentrant returns (uint256 fundedRepoId) {
        if (principalUsdg6 == 0 || collateralUnits18 == 0) revert ZeroAmount();
        if (!identityRegistry.isActive(lenderAgentId) || !teeValidator.isAttested(lenderAgentId)) {
            revert UnattestedPrincipal(lenderAgentId);
        }
        if (!identityRegistry.isActive(borrowerAgentId) || !teeValidator.isAttested(borrowerAgentId)) {
            revert UnattestedPrincipal(borrowerAgentId);
        }
        gatekeeper.assertNotarizedAsset(usdg);

        uint256 collateralValueUsd18 = _normalizedCollateralValueUsd18(collateralToken, collateralUnits18);
        uint256 ltvBps = ((principalUsdg6 * 1e12) * BPS_DENOMINATOR) / collateralValueUsd18;
        if (ltvBps > MAX_LTV_BPS) revert LtvExceeded(ltvBps, MAX_LTV_BPS);

        (address lenderAddr, , , ) = identityRegistry.principals(lenderAgentId);
        (address borrowerAddr, , , ) = identityRegistry.principals(borrowerAgentId);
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
            maturity: uint64(block.timestamp) + durationSec,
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

    function getFundedRepo(uint256 fundedRepoId) external view returns (FundedRepo memory) {
        return _fundedRepos[fundedRepoId];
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
        uint256 multiplierWad = IERC8056StockToken(token).uiMultiplier();
        gatekeeper.assertMultiplierInBounds(token, multiplierWad);

        IStockTokenPriceFeed feed = IStockTokenPriceFeed(info.priceFeed);
        if (feed.oraclePaused()) revert OraclePaused(info.priceFeed);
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
