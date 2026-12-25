// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

interface IPOSERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IOSTreasuryDeposit {
    function depositEthRevenue(uint8 bucket) external payable;
}

struct PoolKeyV4 {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct ModifyLiquidityParamsV4 {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IPoolManagerV4 {
    function unlock(bytes calldata data) external returns (bytes memory);
    function initialize(PoolKeyV4 memory key, uint160 sqrtPriceX96) external returns (int24 tick);
    function modifyLiquidity(PoolKeyV4 memory key, ModifyLiquidityParamsV4 memory params, bytes calldata hookData)
        external
        returns (int256 callerDelta, int256 feesAccrued);
    function sync(address currency) external;
    function take(address currency, address to, uint256 amount) external;
    function settle() external payable returns (uint256 paid);
}

library V4Math {
    function amount0(int256 d) internal pure returns (int128) {
        return int128(d >> 128);
    }

    function amount1(int256 d) internal pure returns (int128) {
        return int128(d);
    }

    function abs128(int128 v) internal pure returns (uint256) {
        return v < 0 ? uint256(uint128(-v)) : uint256(uint128(v));
    }

    function sqrt(uint256 x) internal pure returns (uint256 z) {
        if (x == 0) return 0;
        z = x;
        uint256 y = x / 2 + 1;
        while (y < z) {
            z = y;
            y = (x / y + y) / 2;
        }
    }

    function mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0 = a * b;
            uint256 prod1;
            assembly ("memory-safe") {
                let mm := mulmod(a, b, not(0))
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            require(denominator > prod1, "mulDiv");
            if (prod1 == 0) {
                assembly ("memory-safe") {
                    result := div(prod0, denominator)
                }
                return result;
            }
            uint256 remainder;
            assembly ("memory-safe") {
                remainder := mulmod(a, b, denominator)
            }
            assembly ("memory-safe") {
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = (0 - denominator) & denominator;
            assembly ("memory-safe") {
                denominator := div(denominator, twos)
            }
            assembly ("memory-safe") {
                prod0 := div(prod0, twos)
            }
            assembly ("memory-safe") {
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            result = prod0 * inv;
        }
    }
}

/// @title PrincipalOSBondingCurve
/// @notice Constant-product (x * y = k) ETH bonding curve for PrincipalOS (POS) on Robinhood Chain (4663).
///         Forwards a strict 300 bps (3%) trade fee directly to OSTreasuryRouter.depositEthRevenue(1),
///         applies a 5% -> 0% 60s linear anti-snipe decay on buys, and auto-migrates to a permanently
///         locked full-range Uniswap v4 pool (3% LP fee) at 4.20 ETH raised.
contract PrincipalOSBondingCurve {
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 * 1e18;
    uint256 public constant CURVE_SUPPLY = 714_285_714 * 1e18;
    uint256 public constant V4_LP_SUPPLY = 204_081_633 * 1e18;
    uint256 public constant LOCKED_SUPPLY = 81_632_653 * 1e18;

    uint256 public constant FEE_BPS = 300; // 3.00%
    uint256 public constant BPS_DENOM = 10_000;
    uint8 public constant BUCKET_BONDING_CURVE_3PCT = 1;

    uint256 public constant ANTI_SNIPE_WINDOW = 60;
    uint256 public constant MAX_ANTI_SNIPE_BPS = 500; // 5.00% decaying to 0% over 60s

    uint24 public constant V4_LP_FEE = 30_000; // 3.00% graduated Uniswap v4 pool fee
    int24 public constant V4_TICK_SPACING = 60;
    int24 public constant V4_MIN_TICK = -887220;
    int24 public constant V4_MAX_TICK = 887220;

    uint8 private constant UNLOCK_ACTION_SEED = 1;
    uint8 private constant UNLOCK_ACTION_COLLECT = 2;

    address public immutable deployer;
    address public immutable feeRecipient;
    address public immutable lockedHolder;
    address public immutable poolManager;
    address public immutable permanentLocker;
    uint256 public immutable virtualQuote;
    uint256 public immutable graduationThreshold;
    uint256 public immutable deployedAt;

    address public token;
    uint256 public realQuoteCollected;
    uint256 public tokensSold;
    uint256 public totalFeesForwarded;
    bool public graduated;
    bytes32 public uniswapV4PoolId;
    uint128 public lockedLiquidity;

    bool private _locked;
    bool private _tokenInitialized;

    event TokenInitialized(address indexed token);
    event TokenPurchased(address indexed buyer, uint256 grossEth, uint256 netEth, uint256 feeEth, uint256 tokensOut);
    event TokenSold(address indexed seller, uint256 tokensIn, uint256 grossEth, uint256 netEth, uint256 feeEth);
    event Graduated(bytes32 indexed poolId, address indexed poolManager, uint128 liquidity, uint256 ethUsed, uint256 tokensUsed);
    event V4FeesCollected(uint256 ethFeesForwarded, uint256 tokenFeesSent);

    error Reentrancy();
    error ZeroAddress();
    error Unauthorized();
    error AlreadyInitialized();
    error AlreadyGraduated();
    error NotGraduated();
    error ZeroAmount();
    error Slippage();
    error ThresholdNotMet();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(
        address feeRecipient_,
        address lockedHolder_,
        address poolManager_,
        address permanentLocker_,
        uint256 virtualQuote_,
        uint256 graduationThreshold_
    ) {
        if (
            feeRecipient_ == address(0) ||
            lockedHolder_ == address(0) ||
            poolManager_ == address(0) ||
            permanentLocker_ == address(0)
        ) revert ZeroAddress();
        if (virtualQuote_ == 0 || graduationThreshold_ == 0) revert ZeroAmount();

        deployer = msg.sender;
        feeRecipient = feeRecipient_;
        lockedHolder = lockedHolder_;
        poolManager = poolManager_;
        permanentLocker = permanentLocker_;
        virtualQuote = virtualQuote_;
        graduationThreshold = graduationThreshold_;
        deployedAt = block.timestamp;
    }

    function feeBps() external pure returns (uint256) {
        return FEE_BPS;
    }

    function initializeToken(address token_) external {
        if (msg.sender != deployer) revert Unauthorized();
        if (_tokenInitialized) revert AlreadyInitialized();
        if (token_ == address(0)) revert ZeroAddress();
        token = token_;
        _tokenInitialized = true;
        emit TokenInitialized(token_);
    }

    function getVirtualTokens() public view returns (uint256) {
        return (CURVE_SUPPLY * virtualQuote) / graduationThreshold;
    }

    function getCurrentReserves() public view returns (uint256 currentX, uint256 currentY) {
        currentX = (CURVE_SUPPLY + getVirtualTokens()) - tokensSold;
        currentY = virtualQuote + realQuoteCollected;
    }

    function getCurrentPrice() external view returns (uint256) {
        (uint256 x, uint256 y) = getCurrentReserves();
        return (y * 1e18) / x;
    }

    function getAntiSnipeFeeBps() public view returns (uint256) {
        if (block.timestamp >= deployedAt + ANTI_SNIPE_WINDOW) return 0;
        uint256 remaining = (deployedAt + ANTI_SNIPE_WINDOW) - block.timestamp;
        return (MAX_ANTI_SNIPE_BPS * remaining) / ANTI_SNIPE_WINDOW;
    }

    function quoteBuy(uint256 grossEth) public view returns (uint256 tokensOut, uint256 netEth, uint256 fee) {
        if (graduated) revert AlreadyGraduated();
        if (grossEth == 0) revert ZeroAmount();

        uint256 totalBps = FEE_BPS + getAntiSnipeFeeBps();
        uint256 effectiveGross = grossEth;
        if (realQuoteCollected < graduationThreshold) {
            uint256 remainingToTarget = graduationThreshold - realQuoteCollected;
            uint256 maxGrossAccepted = (remainingToTarget * BPS_DENOM) / (BPS_DENOM - totalBps);
            if (grossEth > maxGrossAccepted) {
                effectiveGross = maxGrossAccepted;
            }
        } else {
            effectiveGross = 0;
        }

        fee = (effectiveGross * totalBps) / BPS_DENOM;
        netEth = effectiveGross - fee;

        (uint256 x, uint256 y) = getCurrentReserves();
        tokensOut = (x * netEth) / (y + netEth);
        if (tokensSold + tokensOut > CURVE_SUPPLY) {
            tokensOut = CURVE_SUPPLY - tokensSold;
        }
    }

    function quoteSell(uint256 tokenAmount) public view returns (uint256 grossEth, uint256 netEth, uint256 fee) {
        if (graduated) revert AlreadyGraduated();
        if (tokenAmount == 0 || tokenAmount > tokensSold) revert ZeroAmount();

        (uint256 x, uint256 y) = getCurrentReserves();
        grossEth = (y * tokenAmount) / (x + tokenAmount);
        if (grossEth > realQuoteCollected) {
            grossEth = realQuoteCollected;
        }
        fee = (grossEth * FEE_BPS) / BPS_DENOM;
        netEth = grossEth - fee;
    }

    function buy(uint256 minTokensOut) external payable nonReentrant returns (uint256 tokensOut) {
        if (graduated) revert AlreadyGraduated();
        if (!_tokenInitialized) revert NotGraduated();
        if (msg.value == 0) revert ZeroAmount();

        uint256 netEth;
        uint256 fee;
        (tokensOut, netEth, fee) = quoteBuy(msg.value);
        if (tokensOut < minTokensOut) revert Slippage();

        uint256 totalUsed = netEth + fee;
        tokensSold += tokensOut;
        realQuoteCollected += netEth;

        if (fee > 0) {
            totalFeesForwarded += fee;
            IOSTreasuryDeposit(feeRecipient).depositEthRevenue{value: fee}(BUCKET_BONDING_CURVE_3PCT);
        }

        if (msg.value > totalUsed) {
            (bool okRefund, ) = payable(msg.sender).call{value: msg.value - totalUsed}("");
            if (!okRefund) revert TransferFailed();
        }

        if (!IPOSERC20(token).transfer(msg.sender, tokensOut)) revert TransferFailed();
        emit TokenPurchased(msg.sender, totalUsed, netEth, fee, tokensOut);

        if (realQuoteCollected >= graduationThreshold || tokensSold >= CURVE_SUPPLY) {
            _executeGraduation();
        }
    }

    function sell(uint256 tokenAmount, uint256 minEthOut) external nonReentrant returns (uint256 netEth) {
        if (graduated) revert AlreadyGraduated();
        if (!_tokenInitialized) revert NotGraduated();
        if (tokenAmount == 0) revert ZeroAmount();

        uint256 grossEth;
        uint256 fee;
        (grossEth, netEth, fee) = quoteSell(tokenAmount);
        if (netEth < minEthOut) revert Slippage();

        if (!IPOSERC20(token).transferFrom(msg.sender, address(this), tokenAmount)) revert TransferFailed();

        tokensSold -= tokenAmount;
        realQuoteCollected -= grossEth;

        if (fee > 0) {
            totalFeesForwarded += fee;
            IOSTreasuryDeposit(feeRecipient).depositEthRevenue{value: fee}(BUCKET_BONDING_CURVE_3PCT);
        }

        (bool okSeller, ) = payable(msg.sender).call{value: netEth}("");
        if (!okSeller) revert TransferFailed();

        emit TokenSold(msg.sender, tokenAmount, grossEth, netEth, fee);
    }

    function graduate() external nonReentrant {
        if (graduated) revert AlreadyGraduated();
        if (realQuoteCollected < graduationThreshold && tokensSold < CURVE_SUPPLY) revert ThresholdNotMet();
        _executeGraduation();
    }

    error ManipulatedPoolPrice(uint160 existingSqrtPriceX96, uint160 expectedSqrtPriceX96);

    bytes32 internal constant V4_POOLS_SLOT = bytes32(uint256(6));

    function _readExistingSqrtPriceX96(bytes32 poolId) internal view returns (uint160 existing) {
        bytes32 stateSlot = keccak256(abi.encode(poolId, V4_POOLS_SLOT));
        (bool okEx, bytes memory exData) = poolManager.staticcall(
            abi.encodeWithSignature("extsload(bytes32)", stateSlot)
        );
        if (okEx && exData.length >= 32) {
            uint256 slot0 = abi.decode(exData, (uint256));
            uint160 px = uint160(slot0);
            if (px != 0) return px;
        }
        (bool ok, bytes memory data) = poolManager.staticcall(
            abi.encodeWithSignature("getSlot0(bytes32)", poolId)
        );
        if (ok && data.length >= 32) {
            return abi.decode(data, (uint160));
        }
        return 0;
    }

    function _executeGraduation() internal {
        graduated = true;

        PoolKeyV4 memory key = PoolKeyV4(address(0), token, V4_LP_FEE, V4_TICK_SPACING, address(0));
        bytes32 poolId = keccak256(abi.encode(key));
        uint160 sqrtPriceX96 = uint160(V4Math.sqrt(V4Math.mulDiv(V4_LP_SUPPLY, 1 << 192, realQuoteCollected)));
        try IPoolManagerV4(poolManager).initialize(key, sqrtPriceX96) {} catch {
            uint160 existing = _readExistingSqrtPriceX96(poolId);
            if (existing == 0) revert ManipulatedPoolPrice(0, sqrtPriceX96);
            uint256 diff = existing >= sqrtPriceX96 ? uint256(existing - sqrtPriceX96) : uint256(sqrtPriceX96 - existing);
            // Enforce <= 100 bps (1%) deviation from target graduation sqrtPriceX96
            if (diff * 10_000 > uint256(sqrtPriceX96) * 100) {
                revert ManipulatedPoolPrice(existing, sqrtPriceX96);
            }
        }

        bytes memory used = IPoolManagerV4(poolManager).unlock(
            abi.encode(UNLOCK_ACTION_SEED, key, realQuoteCollected, V4_LP_SUPPLY)
        );
        (uint256 ethUsed, uint256 tokenUsed) = abi.decode(used, (uint256, uint256));
        uniswapV4PoolId = poolId;

        if (V4_LP_SUPPLY > tokenUsed) {
            IPOSERC20(token).transfer(permanentLocker, V4_LP_SUPPLY - tokenUsed);
        }
        if (realQuoteCollected > ethUsed) {
            (bool okDust, ) = payable(permanentLocker).call{value: realQuoteCollected - ethUsed}("");
            if (!okDust) revert TransferFailed();
        }

        emit Graduated(uniswapV4PoolId, poolManager, lockedLiquidity, ethUsed, tokenUsed);
    }

    /// @notice Harvests accrued 3% Uniswap v4 LP fees after graduation and forwards ETH fees to OSTreasuryRouter.
    function collectV4Fees() external nonReentrant returns (uint256 ethFees, uint256 tokenFees) {
        if (!graduated || lockedLiquidity == 0) revert NotGraduated();
        PoolKeyV4 memory key = PoolKeyV4(address(0), token, V4_LP_FEE, V4_TICK_SPACING, address(0));
        bytes memory res = IPoolManagerV4(poolManager).unlock(abi.encode(UNLOCK_ACTION_COLLECT, key, uint256(0), uint256(0)));
        (ethFees, tokenFees) = abi.decode(res, (uint256, uint256));

        if (ethFees > 0) {
            totalFeesForwarded += ethFees;
            IOSTreasuryDeposit(feeRecipient).depositEthRevenue{value: ethFees}(BUCKET_BONDING_CURVE_3PCT);
        }
        if (tokenFees > 0) {
            IPOSERC20(token).transfer(lockedHolder, tokenFees);
        }
        emit V4FeesCollected(ethFees, tokenFees);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != poolManager) revert Unauthorized();
        (uint8 action, PoolKeyV4 memory key, uint256 ethAmt, uint256 tokAmt) =
            abi.decode(data, (uint8, PoolKeyV4, uint256, uint256));

        if (action == UNLOCK_ACTION_SEED) {
            if (!graduated || lockedLiquidity != 0) revert AlreadyGraduated();
            uint256 liquidity = (V4Math.sqrt(ethAmt * tokAmt) * 999_999) / 1_000_000;
            require(liquidity > 0 && liquidity <= type(uint128).max, "liquidity");
            (int256 callerDelta, ) = IPoolManagerV4(poolManager).modifyLiquidity(
                key, ModifyLiquidityParamsV4(V4_MIN_TICK, V4_MAX_TICK, int256(liquidity), bytes32(0)), ""
            );
            lockedLiquidity = uint128(liquidity);
            uint256 used0 = _settleDelta(key.currency0, V4Math.amount0(callerDelta));
            uint256 used1 = _settleDelta(key.currency1, V4Math.amount1(callerDelta));
            return abi.encode(used0, used1);
        }

        if (action == UNLOCK_ACTION_COLLECT) {
            (, int256 feesAccrued) = IPoolManagerV4(poolManager).modifyLiquidity(
                key, ModifyLiquidityParamsV4(V4_MIN_TICK, V4_MAX_TICK, 0, bytes32(0)), ""
            );
            int128 d0 = V4Math.amount0(feesAccrued);
            int128 d1 = V4Math.amount1(feesAccrued);
            uint256 ethOut = d0 > 0 ? uint256(uint128(d0)) : 0;
            uint256 tokOut = d1 > 0 ? uint256(uint128(d1)) : 0;
            if (ethOut > 0) IPoolManagerV4(poolManager).take(key.currency0, address(this), ethOut);
            if (tokOut > 0) IPoolManagerV4(poolManager).take(key.currency1, address(this), tokOut);
            return abi.encode(ethOut, tokOut);
        }

        revert Unauthorized();
    }

    function _settleDelta(address currency, int128 delta) internal returns (uint256 amount) {
        if (delta >= 0) return 0;
        amount = V4Math.abs128(delta);
        if (currency == address(0)) {
            IPoolManagerV4(poolManager).settle{value: amount}();
        } else {
            IPoolManagerV4(poolManager).sync(currency);
            if (!IPOSERC20(currency).transfer(poolManager, amount)) revert TransferFailed();
            IPoolManagerV4(poolManager).settle();
        }
    }

    receive() external payable {}
}
