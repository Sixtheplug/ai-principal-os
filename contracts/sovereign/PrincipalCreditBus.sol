// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "../NotarizedRegistry.sol";
import "../erc8004/ERC8004Registries.sol";
import "../interfaces/IERC8056.sol";
import "../interfaces/IChainlinkGuards.sol";

/// @title PrincipalCreditBus
/// @notice Agent-to-agent interbank USDG repo desk backed by Gatekeeper-notarized ERC-8056 Stock Tokens.
///         Requires active ERC-8004 identity and valid TEE attestation for both lender and borrower,
///         enforces 70% max LTV / 85% liquidation LTV, and settles strictly via pull-over-push claims.
contract PrincipalCreditBus {
    uint256 public constant BPS_DENOMINATOR = 10_000;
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

    ERC8004IdentityRegistry public immutable identityRegistry;
    TEEAttestationValidator public immutable teeValidator;
    NotarizedRegistry public immutable gatekeeper;

    uint256 public nextRepoId = 1;
    mapping(uint256 => RepoLoan) private _repos;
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
    event Claimed(address indexed recipient, uint256 amount);

    error ZeroAddress();
    error UnattestedPrincipal(uint256 agentId);
    error OraclePaused(address feed);
    error OracleStale(address feed, uint256 updatedAt);
    error InvalidOraclePrice(address feed, int256 answer);
    error LtvExceeded(uint256 ltvBps, uint256 maxLtvBps);
    error RepoNotFound(uint256 repoId);
    error RepoNotOpen(uint256 repoId);
    error LiquidationNotAllowed(uint256 repoId, uint256 ltvBps);
    error NothingToClaim(address recipient);

    constructor(address identityRegistry_, address teeValidator_, address gatekeeper_) {
        if (identityRegistry_ == address(0) || teeValidator_ == address(0) || gatekeeper_ == address(0)) {
            revert ZeroAddress();
        }
        identityRegistry = ERC8004IdentityRegistry(identityRegistry_);
        teeValidator = TEEAttestationValidator(teeValidator_);
        gatekeeper = NotarizedRegistry(gatekeeper_);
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
