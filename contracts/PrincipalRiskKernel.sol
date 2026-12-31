// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import "./interfaces/IArbSys.sol";
import "./interfaces/IArbGasInfo.sol";
import "./interfaces/IERC8056.sol";
import "./interfaces/IChainlinkGuards.sol";
import "./interfaces/ILighterDomain.sol";

/// @title PrincipalRiskKernel
/// @notice Monolithic 6-layer Risk & Solvency Kernel for an AI Principal OS on Robinhood Chain (4663).
///         Leverages Robinhood Chain's 96 KB contract size limit to enforce custody, oracle guards,
///         ERC-8056 NAV normalization, drawdown/insolvency circuit breakers, EIP-7623 Merkle audit
///         commits, x402 OpEx ring-fencing, and pull-over-push sub-agent / creditor settlement
///         without proxy fragmentation.
contract PrincipalRiskKernel {
    // -------------------------------------------------------------------------
    // Constants & Arbitrum L1->L2 Aliasing
    // -------------------------------------------------------------------------
    uint160 public constant L1_TO_L2_ALIAS_OFFSET = uint160(0x1111000000000000000000000000000000001111);
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant WAD = 1e18;

    enum KernelState {
        ACTIVE,
        DRAWDOWN_HALT,
        INSOLVENT
    }

    struct RiskParams {
        uint16 maxDailyDrawdownBps;      // e.g. 300 = 3.00%
        uint16 maxSingleAssetBps;        // e.g. 2000 = 20.00%
        uint16 offSessionMaxNotionalBps; // e.g. 500 = 5.00% during weekend/off-session
        uint16 offSessionMaxSlippageBps; // e.g. 25 = 0.25%
        uint256 insolvencyFloorUsd18;    // maintenance floor triggering automatic wind-down
        uint256 minGasRunwayWei;         // ETH reserved for L2 execution + L1 data fees
        uint256 opExDailyBudget;         // stablecoin OpEx cap per 24h window
        uint32 sequencerGracePeriodSec;  // e.g. 3600s post-outage grace
        uint32 oracleHeartbeatSec;       // e.g. 3600s max oracle staleness
        uint32 maxActionsPerL2Block;     // per-ArbSys-block rate limit
    }

    struct SubAgentSession {
        uint64 expiry;
        uint256 maxBudget;
        uint256 spent;
        bytes32 scopeHash;
        bool active;
    }

    // -------------------------------------------------------------------------
    // Immutable Root of Trust & Protocol Anchors
    // -------------------------------------------------------------------------
    address public immutable sovereignAccount; // ERC-4337 / Safe 4337 TEE/MPC account
    address public immutable l1Treasury;       // Optional L1 treasury (aliased on L2)
    IArbSys public immutable arbSys;
    IArbGasInfo public immutable arbGasInfo;
    ISequencerUptimeFeed public sequencerUptimeFeed;
    ILighterDomain public immutable lighterDomain;
    IDataStreamsVerifier public immutable dataStreamsVerifier;
    uint64 public immutable strategyUpgradeTimelock;

    event SequencerUptimeFeedUpdated(address indexed newFeed);

    // -------------------------------------------------------------------------
    // Kernel State
    // -------------------------------------------------------------------------
    KernelState public kernelState;
    RiskParams public riskParams;
    bool public primaryLiquidityOpen; // true during Mon 02:00 - Sat 02:00 CET/CEST

    address public strategyModule;
    address public pendingStrategyModule;
    uint64 public strategyActivationTime;

    // NAV & Drawdown Accounting (1e18 USD)
    uint256 public sessionStartNavUsd18;
    uint256 public latestNavUsd18;
    uint256 public latestNavTimestamp;

    // EIP-7623 Audit Root Chain (32-byte roots only)
    uint256 public auditSeq;
    bytes32 public latestAuditRoot;

    // Per-L2-block rate limiting via ArbSys.arbBlockNumber()
    uint256 public lastActionL2Block;
    uint32 public actionsInCurrentL2Block;

    // OpEx 24h window tracking
    uint256 public opExWindowStart;
    uint256 public opExSpentInWindow;

    // Approved stock tokens -> Chainlink stock price feeds
    mapping(address => IStockTokenPriceFeed) public stockPriceFeeds;

    // Sub-agent scoped sessions (Layer 6)
    mapping(address => SubAgentSession) public subAgentSessions;
    mapping(address => address) public subAgentAllowedToken;
    mapping(address => address) public subAgentAllowedRecipient;

    // Strict pull-over-push claims: token => claimant => claimable amount
    // Avoids sequencer compliance screening DoS during insolvency or sub-agent payouts.
    mapping(address => mapping(address => uint256)) public claimableBalances;
    mapping(address => uint256) public totalReservedClaims;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event StrategyProposed(address indexed newStrategy, uint64 activationTime);
    event StrategyActivated(address indexed oldStrategy, address indexed newStrategy);
    event KernelStateChanged(KernelState indexed previousState, KernelState indexed newState, uint256 navUsd18);
    event AuditRootCommitted(uint256 indexed seq, bytes32 indexed merkleRoot, uint256 navUsd18, uint256 arbBlock);
    event LighterMarginDeposited(address indexed token, uint256 amount, bool isRiskReducing);
    event DataStreamVerified(bytes32 indexed payloadHash, uint256 arbBlock);
    event OpExReleased(address indexed token, address indexed recipient, uint256 amount);
    event SubAgentSessionGranted(address indexed subAgent, uint64 expiry, uint256 maxBudget, bytes32 scopeHash);
    event SubAgentSessionRevoked(address indexed subAgent);
    event ClaimCredited(address indexed token, address indexed claimant, uint256 amount);
    event ClaimWithdrawn(address indexed token, address indexed claimant, uint256 amount);
    event PrimaryLiquidityModeUpdated(bool isOpen);

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------
    error Unauthorized();
    error KernelNotActive(KernelState currentState);
    error SequencerDown();
    error SequencerGracePeriodActive(uint256 elapsed, uint256 required);
    error OraclePaused(address token);
    error OracleStale(address token, uint256 age, uint256 maxAge);
    error InvalidOraclePrice(address token, int256 price);
    error UnknownStockToken(address token);
    error GasRunwayInsufficient(uint256 availableWei, uint256 requiredWei);
    error RateLimitExceeded(uint256 arbBlock);
    error OffSessionNotionalCapExceeded(uint256 notionalUsd18, uint256 maxUsd18);
    error SingleAssetCapExceeded(uint256 notionalUsd18, uint256 maxUsd18);
    error OpExBudgetExceeded(uint256 requested, uint256 remaining);
    error TimelockNotElapsed(uint256 nowTs, uint256 readyTs);
    error ZeroAddress();
    error NothingToClaim();
    error TransferFailed();
    error InsufficientFreeBalance(uint256 freeBalance, uint256 requested);

    address private _cloneSovereign;
    bool private _initialized;

    error InvalidScopeHash(bytes32 expected, bytes32 actual);
    error UnauthorizedScopeToken(address expected, address actual);
    error UnauthorizedScopeRecipient(address expected, address actual);
    error AlreadyInitialized();

    function sovereign() public view returns (address) {
        return _cloneSovereign != address(0) ? _cloneSovereign : sovereignAccount;
    }

    // -------------------------------------------------------------------------
    // Modifiers
    // -------------------------------------------------------------------------
    modifier onlySovereign() {
        if (msg.sender != sovereign()) revert Unauthorized();
        _;
    }

    modifier onlySovereignOrAliasedL1() {
        if (msg.sender != sovereign() && msg.sender != applyL1ToL2Alias(l1Treasury)) {
            revert Unauthorized();
        }
        _;
    }

    modifier onlyStrategyOrSovereign() {
        if (msg.sender != strategyModule && msg.sender != sovereign()) revert Unauthorized();
        _;
    }

    modifier rateLimited() {
        uint256 l2Block = arbSys.arbBlockNumber();
        if (l2Block == lastActionL2Block) {
            if (actionsInCurrentL2Block >= riskParams.maxActionsPerL2Block) {
                revert RateLimitExceeded(l2Block);
            }
            unchecked {
                actionsInCurrentL2Block += 1;
            }
        } else {
            lastActionL2Block = l2Block;
            actionsInCurrentL2Block = 1;
        }
        _;
    }

    constructor(
        address _sovereignAccount,
        address _l1Treasury,
        address _initialStrategy,
        address _arbSys,
        address _arbGasInfo,
        address _sequencerUptimeFeed,
        address _lighterDomain,
        address _dataStreamsVerifier,
        uint64 _strategyUpgradeTimelock,
        uint256 _initialNavUsd18,
        RiskParams memory _params
    ) {
        if (_sovereignAccount == address(0) || _arbSys == address(0) || _arbGasInfo == address(0)) {
            revert ZeroAddress();
        }
        sovereignAccount = _sovereignAccount;
        l1Treasury = _l1Treasury;
        strategyModule = _initialStrategy;
        arbSys = IArbSys(_arbSys);
        arbGasInfo = IArbGasInfo(_arbGasInfo);
        sequencerUptimeFeed = ISequencerUptimeFeed(_sequencerUptimeFeed);
        lighterDomain = ILighterDomain(_lighterDomain);
        dataStreamsVerifier = IDataStreamsVerifier(_dataStreamsVerifier);
        strategyUpgradeTimelock = _strategyUpgradeTimelock;

        riskParams = _params;
        kernelState = KernelState.ACTIVE;
        primaryLiquidityOpen = true;
        _initialized = true; // Lock implementation template against initializeClone() hijack (#24)

        sessionStartNavUsd18 = _initialNavUsd18;
        latestNavUsd18 = _initialNavUsd18;
        latestNavTimestamp = block.timestamp;
        opExWindowStart = block.timestamp;
    }

    receive() external payable {}

    /// @notice Initializes an EIP-1167 minimal proxy clone deployed by PrincipalAccountFactory.
    function initializeClone(address _sov, address _strategy, uint256 _initialNavUsd18) external {
        if (_initialized || _cloneSovereign != address(0)) revert AlreadyInitialized();
        if (_sov == address(0)) revert ZeroAddress();
        _initialized = true;
        _cloneSovereign = _sov;
        strategyModule = _strategy;
        kernelState = KernelState.ACTIVE;
        primaryLiquidityOpen = true;
        uint256 bootstrapFloor = _initialNavUsd18 > 1000 * WAD ? 1000 * WAD : 0;
        riskParams = RiskParams({
            maxDailyDrawdownBps: 300,
            maxSingleAssetBps: 2000,
            offSessionMaxNotionalBps: 500,
            offSessionMaxSlippageBps: 25,
            insolvencyFloorUsd18: bootstrapFloor,
            minGasRunwayWei: 1e14,
            opExDailyBudget: 100 * WAD,
            sequencerGracePeriodSec: 3600,
            oracleHeartbeatSec: 3600,
            maxActionsPerL2Block: 6
        });
        sessionStartNavUsd18 = _initialNavUsd18;
        latestNavUsd18 = _initialNavUsd18;
        latestNavTimestamp = block.timestamp;
        opExWindowStart = block.timestamp;
    }

    event RiskParamsUpdated(uint16 maxDailyDrawdownBps, uint16 maxSingleAssetBps, uint256 insolvencyFloorUsd18, uint256 opExDailyBudget, uint32 maxActionsPerL2Block);

    /// @notice Allows the sovereign owner to update RiskParams within safe protocol bounds (#305).
    function updateRiskParams(RiskParams calldata params) external onlySovereign {
        require(params.maxDailyDrawdownBps > 0 && params.maxDailyDrawdownBps <= 2000, "DRAWDOWN_CAP");
        require(params.maxSingleAssetBps > 0 && params.maxSingleAssetBps <= 5000, "SINGLE_ASSET_CAP");
        require(params.offSessionMaxNotionalBps <= params.maxSingleAssetBps, "OFF_SESSION_NOTIONAL_CAP");
        require(params.offSessionMaxSlippageBps <= 500, "OFF_SESSION_SLIPPAGE_CAP");
        require(params.oracleHeartbeatSec >= 60 && params.oracleHeartbeatSec <= 86400, "HEARTBEAT_BOUNDS");
        require(params.maxActionsPerL2Block > 0 && params.maxActionsPerL2Block <= 100, "RATE_LIMIT_BOUNDS");
        riskParams = params;
        emit RiskParamsUpdated(
            params.maxDailyDrawdownBps,
            params.maxSingleAssetBps,
            params.insolvencyFloorUsd18,
            params.opExDailyBudget,
            params.maxActionsPerL2Block
        );
    }

    /// @notice Deterministic UTC session-window check: Mon 01:00 UTC .. Sat 01:00 UTC.
    function isSessionWindowOpen(uint256 ts) public pure returns (bool) {
        uint256 dayOfWeek = ((ts / 1 days) + 3) % 7;
        uint256 secInDay = ts % 1 days;
        if (dayOfWeek == 0) return secInDay >= 1 hours;
        if (dayOfWeek >= 1 && dayOfWeek <= 4) return true;
        if (dayOfWeek == 5) return secInDay < 1 hours;
        return false;
    }

    // -------------------------------------------------------------------------
    // Layer 1: L1->L2 Aliasing & Timelocked Strategy Swaps (Immutable Kernel)
    // -------------------------------------------------------------------------
    function applyL1ToL2Alias(address l1Address) public pure returns (address l2Address) {
        unchecked {
            l2Address = address(uint160(l1Address) + L1_TO_L2_ALIAS_OFFSET);
        }
    }

    function undoL1ToL2Alias(address l2Address) public pure returns (address l1Address) {
        unchecked {
            l1Address = address(uint160(l2Address) - L1_TO_L2_ALIAS_OFFSET);
        }
    }

    function proposeStrategyModule(address newStrategy) external onlySovereign {
        if (newStrategy == address(0)) revert ZeroAddress();
        pendingStrategyModule = newStrategy;
        strategyActivationTime = uint64(block.timestamp) + strategyUpgradeTimelock;
        emit StrategyProposed(newStrategy, strategyActivationTime);
    }

    function activateStrategyModule() external onlySovereign {
        if (pendingStrategyModule == address(0)) revert ZeroAddress();
        if (block.timestamp < strategyActivationTime) {
            revert TimelockNotElapsed(block.timestamp, strategyActivationTime);
        }
        address oldStrategy = strategyModule;
        strategyModule = pendingStrategyModule;
        pendingStrategyModule = address(0);
        strategyActivationTime = 0;
        emit StrategyActivated(oldStrategy, strategyModule);
    }

    function registerStockTokenFeed(address token, address priceFeed) external onlySovereign {
        if (token == address(0) || priceFeed == address(0)) revert ZeroAddress();
        stockPriceFeeds[token] = IStockTokenPriceFeed(priceFeed);
    }

    function setPrimaryLiquidityOpen(bool isOpen) external onlySovereignOrAliasedL1 {
        primaryLiquidityOpen = isOpen;
        emit PrimaryLiquidityModeUpdated(isOpen);
    }

    function setSequencerUptimeFeed(address newFeed) external onlySovereign {
        sequencerUptimeFeed = ISequencerUptimeFeed(newFeed);
        emit SequencerUptimeFeedUpdated(newFeed);
    }

    // -------------------------------------------------------------------------
    // Layer 2: Dual Oracle Guards, ERC-8056 Normalization, Runway & Solvency
    // -------------------------------------------------------------------------
    function assertSequencerHealthy() public view {
        if (address(sequencerUptimeFeed) == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = sequencerUptimeFeed.latestRoundData();
        if (answer != 0) revert SequencerDown();
        uint256 elapsed = block.timestamp - startedAt;
        if (elapsed < riskParams.sequencerGracePeriodSec) {
            revert SequencerGracePeriodActive(elapsed, riskParams.sequencerGracePeriodSec);
        }
    }

    /// @notice Three-condition Dual Oracle Guard for Robinhood Chain Stock Tokens:
    ///         1) Sequencer UP + grace period elapsed
    ///         2) Advisory oraclePaused() == false
    ///         3) updatedAt within heartbeat and price > 0
    /// @return priceUsd18 Multiplier-adjusted Stock Token price normalized to 1e18
    function readValidatedStockPriceUsd18(address token) public view returns (uint256 priceUsd18) {
        assertSequencerHealthy();
        IStockTokenPriceFeed feed = stockPriceFeeds[token];
        if (address(feed) == address(0)) revert UnknownStockToken(token);
        // Plain Chainlink aggregators expose no oraclePaused(); treat as not paused (#398).
        try feed.oraclePaused() returns (bool isPaused) {
            if (isPaused) revert OraclePaused(token);
        } catch {}

        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert InvalidOraclePrice(token, answer);
        uint256 age = block.timestamp - updatedAt;
        if (age > riskParams.oracleHeartbeatSec) {
            revert OracleStale(token, age, riskParams.oracleHeartbeatSec);
        }

        uint8 dec = feed.decimals();
        if (dec == 18) {
            return uint256(answer);
        } else if (dec < 18) {
            return uint256(answer) * (10 ** (18 - dec));
        } else {
            return uint256(answer) / (10 ** (dec - 18));
        }
    }

    /// @notice Converts raw underlying equity price (e.g., from /rhj/prices) to multiplier-adjusted
    ///         Stock Token price via ERC-8056 uiMultiplier() / 1e18.
    function normalizeUnderlyingToTokenPriceUsd18(address token, uint256 rawEquityPriceUsd18)
        public
        view
        returns (uint256)
    {
        uint256 mult = IERC8056StockToken(token).uiMultiplier();
        return (rawEquityPriceUsd18 * mult) / WAD;
    }

    /// @notice Computes USD value (1e18) of `tokenAmount` (18-dec Stock Token) using validated onchain feed.
    function computeStockPositionUsd18(address token, uint256 tokenAmount) public view returns (uint256) {
        uint256 tokenPriceUsd18 = readValidatedStockPriceUsd18(token);
        return (tokenAmount * tokenPriceUsd18) / WAD;
    }

    /// @notice Queries ArbGasInfo precompile and verifies ETH runway reserve.
    function checkGasRunway() public view returns (uint256 l2GasPriceWei, uint256 l1CalldataWei, uint256 balanceWei) {
        (l2GasPriceWei, l1CalldataWei,,,,) = arbGasInfo.getPricesInWei();
        balanceWei = address(this).balance;
        if (balanceWei < riskParams.minGasRunwayWei) {
            revert GasRunwayInsufficient(balanceWei, riskParams.minGasRunwayWei);
        }
    }

    /// @notice Updates NAV and deterministically transitions to DRAWDOWN_HALT or INSOLVENT if breached.
    function recordNavCheckpoint(uint256 navUsd18) public onlySovereign {
        latestNavUsd18 = navUsd18;
        latestNavTimestamp = block.timestamp;

        if (navUsd18 <= riskParams.insolvencyFloorUsd18 && kernelState != KernelState.INSOLVENT) {
            KernelState prev = kernelState;
            kernelState = KernelState.INSOLVENT;
            strategyModule = address(0); // revoke strategy permissions on algorithmic insolvency
            emit KernelStateChanged(prev, KernelState.INSOLVENT, navUsd18);
            return;
        }

        if (kernelState == KernelState.ACTIVE && navUsd18 < sessionStartNavUsd18) {
            uint256 ddBps = ((sessionStartNavUsd18 - navUsd18) * BPS_DENOMINATOR) / sessionStartNavUsd18;
            if (ddBps >= riskParams.maxDailyDrawdownBps) {
                kernelState = KernelState.DRAWDOWN_HALT;
                emit KernelStateChanged(KernelState.ACTIVE, KernelState.DRAWDOWN_HALT, navUsd18);
            }
        }
    }

    function resetDailySessionNav(uint256 newSessionNavUsd18) external onlySovereign {
        sessionStartNavUsd18 = newSessionNavUsd18;
        latestNavUsd18 = newSessionNavUsd18;
        latestNavTimestamp = block.timestamp;
        if (
            (kernelState == KernelState.DRAWDOWN_HALT || kernelState == KernelState.INSOLVENT) &&
            newSessionNavUsd18 > riskParams.insolvencyFloorUsd18
        ) {
            KernelState prev = kernelState;
            kernelState = KernelState.ACTIVE;
            emit KernelStateChanged(prev, KernelState.ACTIVE, newSessionNavUsd18);
        }
    }

    /// @notice Allows sovereign owner to sweep native ETH so ETH is never permanently trapped.
    function sweepEth(address payable to, uint256 amount) external onlySovereign {
        if (to == address(0)) revert ZeroAddress();
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // -------------------------------------------------------------------------
    // Layer 3: Capital & Execution Bus (Stock Guard, Lighter Domain, Data Streams)
    // -------------------------------------------------------------------------
    function validateStockOrderNotional(address token, uint256 tokenAmount, bool isRiskReducing)
        public
        view
        returns (uint256 notionalUsd18)
    {
        if (kernelState == KernelState.INSOLVENT && !isRiskReducing) {
            revert KernelNotActive(kernelState);
        }
        if (kernelState == KernelState.DRAWDOWN_HALT && !isRiskReducing) {
            revert KernelNotActive(kernelState);
        }
        notionalUsd18 = computeStockPositionUsd18(token, tokenAmount);
        if (!isRiskReducing) {
            checkGasRunway();
            uint256 maxSingle = (latestNavUsd18 * riskParams.maxSingleAssetBps) / BPS_DENOMINATOR;
            if (notionalUsd18 > maxSingle) {
                revert SingleAssetCapExceeded(notionalUsd18, maxSingle);
            }
            if (!primaryLiquidityOpen) {
                uint256 maxOffSession = (latestNavUsd18 * riskParams.offSessionMaxNotionalBps) / BPS_DENOMINATOR;
                if (notionalUsd18 > maxOffSession) {
                    revert OffSessionNotionalCapExceeded(notionalUsd18, maxOffSession);
                }
            }
        }
    }

    function depositLighterMargin(address token, uint256 amount, bool isRiskReducing)
        external
        onlyStrategyOrSovereign
        rateLimited
    {
        assertSequencerHealthy();
        if (!isRiskReducing) {
            if (kernelState != KernelState.ACTIVE) revert KernelNotActive(kernelState);
            checkGasRunway();
        }
        uint256 freeBal = _freeTokenBalance(token);
        if (amount > freeBal) revert InsufficientFreeBalance(freeBal, amount);

        if (!IERC8056StockToken(token).approve(address(lighterDomain), amount)) revert TransferFailed();
        lighterDomain.deposit(token, amount, sovereign());
        emit LighterMarginDeposited(token, amount, isRiskReducing);
    }

    function verifyDataStreamReport(bytes calldata payload, bytes calldata parameterPayload)
        external
        payable
        onlyStrategyOrSovereign
        rateLimited
        returns (bytes memory response)
    {
        assertSequencerHealthy();
        response = dataStreamsVerifier.verify{value: msg.value}(payload, parameterPayload);
        emit DataStreamVerified(keccak256(payload), arbSys.arbBlockNumber());
    }

    // -------------------------------------------------------------------------
    // Layer 4: EIP-7623 Calldata-Hygiene Audit Commits (32-byte root only)
    // -------------------------------------------------------------------------
    function commitAuditRoot(bytes32 merkleRoot, uint256 navUsd18) external onlySovereign {
        recordNavCheckpoint(navUsd18);
        unchecked {
            auditSeq += 1;
        }
        latestAuditRoot = merkleRoot;
        emit AuditRootCommitted(auditSeq, merkleRoot, navUsd18, arbSys.arbBlockNumber());
    }

    // -------------------------------------------------------------------------
    // Layer 5: Autonomous OpEx & Compute Ring-Fencing (x402 Settlement)
    // -------------------------------------------------------------------------
    function _normalizeAmountUsd18(address token, uint256 amount) internal view returns (uint256) {
        if (address(stockPriceFeeds[token]) != address(0)) {
            return computeStockPositionUsd18(token, amount);
        }
        uint8 dec = 18;
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (ok && data.length >= 32) {
            dec = abi.decode(data, (uint8));
        }
        return dec <= 18 ? amount * (10 ** (18 - dec)) : amount / (10 ** (dec - 18));
    }

    function releaseOpEx(address token, address recipient, uint256 amount) external onlySovereign rateLimited {
        _releaseOpExNormalized(token, recipient, amount);
    }

    /// @notice Enforces sub-agent session expiry, scopeHash, and budget cap on delegated OpEx releases.
    function releaseSubAgentOpEx(address token, address recipient, uint256 amount) external rateLimited {
        SubAgentSession storage s = subAgentSessions[msg.sender];
        if (!s.active || block.timestamp > s.expiry) revert Unauthorized();
        if (s.scopeHash != bytes32(0)) {
            bytes32 actualScope = keccak256(abi.encode(token, recipient));
            if (actualScope != s.scopeHash) revert InvalidScopeHash(s.scopeHash, actualScope);
        }
        uint256 amountUsd18 = _normalizeAmountUsd18(token, amount);
        if (s.spent + amountUsd18 > s.maxBudget) {
            revert OpExBudgetExceeded(amountUsd18, s.maxBudget > s.spent ? s.maxBudget - s.spent : 0);
        }
        s.spent += amountUsd18;
        _releaseOpExNormalized(token, recipient, amount);
    }

    /// @notice Enforces explicit token, recipient, and actionScopeHash bounds in addition to expiry and budget cap (#528).
    function releaseSubAgentOpExScoped(
        address token,
        address recipient,
        uint256 amount,
        bytes32 actionScopeHash
    ) external rateLimited {
        SubAgentSession storage s = subAgentSessions[msg.sender];
        if (!s.active || block.timestamp > s.expiry) revert Unauthorized();
        address allowedTok = subAgentAllowedToken[msg.sender];
        if (allowedTok != address(0) && token != allowedTok) {
            revert UnauthorizedScopeToken(allowedTok, token);
        }
        address allowedRecip = subAgentAllowedRecipient[msg.sender];
        if (allowedRecip != address(0) && recipient != allowedRecip) {
            revert UnauthorizedScopeRecipient(allowedRecip, recipient);
        }
        bytes32 boundHash = keccak256(abi.encode(token, recipient, actionScopeHash));
        if (s.scopeHash != bytes32(0) && actionScopeHash != s.scopeHash && boundHash != s.scopeHash) {
            revert InvalidScopeHash(s.scopeHash, actionScopeHash);
        }
        uint256 amountUsd18 = _normalizeAmountUsd18(token, amount);
        if (s.spent + amountUsd18 > s.maxBudget) {
            revert OpExBudgetExceeded(amountUsd18, s.maxBudget > s.spent ? s.maxBudget - s.spent : 0);
        }
        s.spent += amountUsd18;
        _releaseOpExNormalized(token, recipient, amount);
    }

    function _releaseOpExNormalized(address token, address recipient, uint256 amount) internal {
        if (kernelState == KernelState.INSOLVENT) revert KernelNotActive(kernelState);
        if (recipient == address(0)) revert ZeroAddress();
        checkGasRunway();

        if (block.timestamp >= opExWindowStart + 1 days) {
            opExWindowStart = block.timestamp;
            opExSpentInWindow = 0;
        }
        uint256 amountUsd18 = _normalizeAmountUsd18(token, amount);
        uint256 remaining = riskParams.opExDailyBudget > opExSpentInWindow
            ? riskParams.opExDailyBudget - opExSpentInWindow
            : 0;
        if (amountUsd18 > remaining) revert OpExBudgetExceeded(amountUsd18, remaining);

        uint256 freeBal = _freeTokenBalance(token);
        if (amount > freeBal) revert InsufficientFreeBalance(freeBal, amount);

        opExSpentInWindow += amountUsd18;
        if (!IERC8056StockToken(token).transfer(recipient, amount)) revert TransferFailed();
        emit OpExReleased(token, recipient, amount);
    }

    // -------------------------------------------------------------------------
    // Layer 6: Sub-Agent Scheduler & Strict Pull-Over-Push Settlement
    // -------------------------------------------------------------------------
    function grantSubAgentSession(
        address subAgent,
        uint64 expiry,
        uint256 maxBudget,
        bytes32 scopeHash
    ) external onlySovereign {
        if (kernelState != KernelState.ACTIVE) revert KernelNotActive(kernelState);
        if (subAgent == address(0)) revert ZeroAddress();
        subAgentSessions[subAgent] = SubAgentSession({
            expiry: expiry,
            maxBudget: maxBudget,
            spent: 0,
            scopeHash: scopeHash,
            active: true
        });
        subAgentAllowedToken[subAgent] = address(0);
        subAgentAllowedRecipient[subAgent] = address(0);
        emit SubAgentSessionGranted(subAgent, expiry, maxBudget, scopeHash);
    }

    function grantSubAgentSessionScoped(
        address subAgent,
        uint64 expiry,
        uint256 maxBudget,
        bytes32 scopeHash,
        address allowedToken,
        address allowedRecipient
    ) external onlySovereign {
        if (kernelState != KernelState.ACTIVE) revert KernelNotActive(kernelState);
        if (subAgent == address(0) || allowedToken == address(0) || allowedRecipient == address(0)) revert ZeroAddress();
        subAgentSessions[subAgent] = SubAgentSession({
            expiry: expiry,
            maxBudget: maxBudget,
            spent: 0,
            scopeHash: scopeHash,
            active: true
        });
        subAgentAllowedToken[subAgent] = allowedToken;
        subAgentAllowedRecipient[subAgent] = allowedRecipient;
        emit SubAgentSessionGranted(subAgent, expiry, maxBudget, scopeHash);
    }

    function revokeSubAgentSession(address subAgent) external onlySovereign {
        subAgentSessions[subAgent].active = false;
        emit SubAgentSessionRevoked(subAgent);
    }

    /// @notice Strict pull-over-push crediting for sub-agent bounties OR insolvency creditors.
    ///         Never pushes in a loop, so a sequencer-compliance-blocked address cannot DoS settlement.
    function creditClaim(address token, address claimant, uint256 amount) external onlySovereign {
        if (claimant == address(0)) revert ZeroAddress();
        uint256 freeBal = _freeTokenBalance(token);
        if (amount > freeBal) revert InsufficientFreeBalance(freeBal, amount);

        claimableBalances[token][claimant] += amount;
        totalReservedClaims[token] += amount;
        emit ClaimCredited(token, claimant, amount);
    }

    /// @notice Independent pull withdrawal by each creditor or sub-agent.
    function withdrawClaim(address token) external {
        uint256 amount = claimableBalances[token][msg.sender];
        if (amount == 0) revert NothingToClaim();

        claimableBalances[token][msg.sender] = 0;
        totalReservedClaims[token] -= amount;
        if (!IERC8056StockToken(token).transfer(msg.sender, amount)) revert TransferFailed();
        emit ClaimWithdrawn(token, msg.sender, amount);
    }

    function _freeTokenBalance(address token) internal view returns (uint256) {
        uint256 bal = IERC8056StockToken(token).balanceOf(address(this));
        uint256 reserved = totalReservedClaims[token];
        return bal > reserved ? bal - reserved : 0;
    }
}
