const WAD = 10n ** 18n;

/**
 * Normalizes a raw underlying equity price (e.g. from /rhj/prices) into the
 * ERC-8056 multiplier-adjusted Stock Token price (1e18 USD).
 * Never mix unadjusted REST equity quotes with onchain Chainlink Stock Token feeds!
 */
export function normalizeRawEquityToTokenPrice(rawEquityPriceUsd18, uiMultiplier18) {
  return (BigInt(rawEquityPriceUsd18) * BigInt(uiMultiplier18)) / WAD;
}

/**
 * Checks whether Robinhood Chain's 24/5 primary market-maker mint/burn window
 * (Monday 02:00 - Saturday 02:00 Europe/Berlin CET/CEST) is currently open.
 */
export function isPrimaryLiquidityWindowOpen(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Berlin",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = get("weekday");
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  const minutesOfDay = hour * 60 + minute;

  if (weekday === "Sun") return false;
  if (weekday === "Mon") return minutesOfDay >= 120; // >= 02:00 CET/CEST
  if (weekday === "Sat") return minutesOfDay < 120;  // < 02:00 CET/CEST
  return true; // Tue, Wed, Thu, Fri
}

/**
 * Reconciles total Principal NAV (1e18 USD) across:
 *  - ERC-8056 Stock Token holdings (supporting either onchain multiplier-adjusted feeds OR normalized raw equity quotes)
 *  - Lighter Domain collateral + unrealized PnL
 *  - ETH gas runway & stablecoin OpEx reserves
 */
export function reconcilePrincipalNav({
  stockHoldings = [],
  lighterCollateralUsd18 = 0n,
  lighterUnrealizedPnlUsd18 = 0n,
  stablecoinReserveUsd18 = 0n,
  ethGasReserveWei = 0n,
  ethPriceUsd18 = 0n,
  asOfDate = new Date(),
}) {
  let stockTotalUsd18 = 0n;
  const normalizedPositions = [];

  for (const pos of stockHoldings) {
    let tokenPriceUsd18;
    if (pos.priceSurface === "onchain_chainlink") {
      tokenPriceUsd18 = BigInt(pos.priceUsd18);
    } else if (pos.priceSurface === "raw_equity_rest") {
      if (pos.uiMultiplier18 === undefined) {
        throw new Error(`Missing ERC-8056 uiMultiplier18 for raw_equity_rest price on ${pos.symbol}`);
      }
      tokenPriceUsd18 = normalizeRawEquityToTokenPrice(pos.priceUsd18, pos.uiMultiplier18);
    } else {
      throw new Error(`Unknown priceSurface '${pos.priceSurface}' on ${pos.symbol}`);
    }

    const valueUsd18 = (BigInt(pos.tokenBalance18) * tokenPriceUsd18) / WAD;
    stockTotalUsd18 += valueUsd18;
    normalizedPositions.push({
      symbol: pos.symbol,
      tokenPriceUsd18,
      valueUsd18,
    });
  }

  const lighterNetUsd18 = BigInt(lighterCollateralUsd18) + BigInt(lighterUnrealizedPnlUsd18);
  const ethReserveUsd18 = (BigInt(ethGasReserveWei) * BigInt(ethPriceUsd18)) / WAD;
  const totalNavUsd18 = stockTotalUsd18 + lighterNetUsd18 + BigInt(stablecoinReserveUsd18) + ethReserveUsd18;

  return {
    totalNavUsd18,
    stockTotalUsd18,
    lighterNetUsd18,
    stablecoinReserveUsd18: BigInt(stablecoinReserveUsd18),
    ethReserveUsd18,
    primaryLiquidityOpen: isPrimaryLiquidityWindowOpen(asOfDate),
    positions: normalizedPositions,
  };
}
