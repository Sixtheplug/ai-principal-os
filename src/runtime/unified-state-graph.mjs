import crypto from "node:crypto";

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(",")}}`;
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/**
 * Unified State Graph (macOS Unified Memory / Filesystem equivalent).
 * Combines Chain 4663 spot balances (ERC-8056 uiMultiplier adjusted), Lighter RH zk equity,
 * Morpho USDG yield vault shares, and x402 OpEx burn into one timestamped snapshot.
 */
export class UnifiedStateGraph {
  constructor({ maxFeedAgeMs = 15_000, lighterHaircutBps = 250 } = {}) {
    this.maxFeedAgeMs = maxFeedAgeMs;
    this.lighterHaircutBps = lighterHaircutBps;
    this.multipliers = new Map();
    this.spotPositions = new Map();
    this.lighterState = { equityUsd: 0, deltaUsd: 0, usedMarginUsd: 0, updatedAtMs: 0 };
    this.morphoState = { sharesUsd: 0, updatedAtMs: 0 };
    this.opexState = { reserveUsd: 0, dailyBurnUsd: 0, updatedAtMs: 0 };
    this.chainState = { chainId: 4663, arbBlockNumber: 0, updatedAtMs: 0 };
  }

  ingestChainState({ chainId = 4663, arbBlockNumber, nowMs = Date.now() }) {
    this.chainState = { chainId, arbBlockNumber: Number(arbBlockNumber), updatedAtMs: nowMs };
  }

  applyMultiplierEvent({ token, uiMultiplier, event = "UIMultiplierUpdated" }) {
    const addr = String(token).toLowerCase();
    const mult = Number(uiMultiplier);
    if (!Number.isFinite(mult) || mult <= 0) {
      throw new Error(`INVALID_UI_MULTIPLIER:${token}:${uiMultiplier}`);
    }
    this.multipliers.set(addr, { multiplier: mult, event });
  }

  upsertSpotPosition({ token, symbol, rawUnits, rawPriceUsd, updatedAtMs = Date.now() }) {
    const addr = String(token).toLowerCase();
    this.spotPositions.set(addr, {
      token: addr,
      symbol,
      rawUnits: Number(rawUnits),
      rawPriceUsd: Number(rawPriceUsd),
      updatedAtMs,
    });
  }

  ingestLighterState({ equityUsd, deltaUsd = 0, usedMarginUsd = 0, updatedAtMs = Date.now() }) {
    this.lighterState = {
      equityUsd: Number(equityUsd),
      deltaUsd: Number(deltaUsd),
      usedMarginUsd: Number(usedMarginUsd),
      updatedAtMs,
    };
  }

  ingestMorphoState({ sharesUsd, updatedAtMs = Date.now() }) {
    this.morphoState = { sharesUsd: Number(sharesUsd), updatedAtMs };
  }

  ingestOpexState({ reserveUsd, dailyBurnUsd, updatedAtMs = Date.now() }) {
    this.opexState = {
      reserveUsd: Number(reserveUsd),
      dailyBurnUsd: Number(dailyBurnUsd),
      updatedAtMs,
    };
  }

  snapshot({ nowMs = Date.now() } = {}) {
    const staleFeeds = [];
    if (!this.chainState.updatedAtMs || nowMs - this.chainState.updatedAtMs > this.maxFeedAgeMs) {
      staleFeeds.push("chain_4663");
    }

    let spotEquityUsd = 0;
    const normalizedPositions = [];
    for (const pos of this.spotPositions.values()) {
      const mult = this.multipliers.get(pos.token)?.multiplier ?? 1;
      const effectivePriceUsd = pos.rawPriceUsd * mult;
      const valueUsd = pos.rawUnits * effectivePriceUsd;
      spotEquityUsd += valueUsd;
      if (nowMs - pos.updatedAtMs > this.maxFeedAgeMs) {
        staleFeeds.push(`spot:${pos.symbol}`);
      }
      normalizedPositions.push({
        token: pos.token,
        symbol: pos.symbol,
        rawUnits: pos.rawUnits,
        uiMultiplier: mult,
        normalizedPriceUsd: Number(effectivePriceUsd.toFixed(6)),
        valueUsd: Number(valueUsd.toFixed(2)),
      });
    }

    let lighterEffectiveUsd = this.lighterState.equityUsd;
    if (this.lighterState.equityUsd > 0 && nowMs - this.lighterState.updatedAtMs > this.maxFeedAgeMs) {
      staleFeeds.push("lighter_rh");
      lighterEffectiveUsd = this.lighterState.equityUsd * (1 - this.lighterHaircutBps / 10_000);
    }

    if (this.morphoState.sharesUsd > 0 && nowMs - this.morphoState.updatedAtMs > this.maxFeedAgeMs) {
      staleFeeds.push("morpho_usdg");
    }

    const netEquityUsd = Number(
      (spotEquityUsd + lighterEffectiveUsd + this.morphoState.sharesUsd + this.opexState.reserveUsd).toFixed(2)
    );
    const deltaExposureUsd = Number((spotEquityUsd + this.lighterState.deltaUsd).toFixed(2));
    const marginRatioBps =
      this.lighterState.usedMarginUsd > 0
        ? Math.round((lighterEffectiveUsd / this.lighterState.usedMarginUsd) * 10_000)
        : 10_000;
    const opexRunwayDays =
      this.opexState.dailyBurnUsd > 0
        ? Number((this.opexState.reserveUsd / this.opexState.dailyBurnUsd).toFixed(2))
        : null;

    const body = {
      chainId: this.chainState.chainId,
      arbBlockNumber: this.chainState.arbBlockNumber,
      timestampUtc: new Date(nowMs).toISOString(),
      netEquityUsd,
      spotEquityUsd: Number(spotEquityUsd.toFixed(2)),
      lighterEquityRawUsd: Number(this.lighterState.equityUsd.toFixed(2)),
      lighterEquityEffectiveUsd: Number(lighterEffectiveUsd.toFixed(2)),
      morphoYieldUsd: Number(this.morphoState.sharesUsd.toFixed(2)),
      opexReserveUsd: Number(this.opexState.reserveUsd.toFixed(2)),
      deltaExposureUsd,
      marginRatioBps,
      opexRunwayDays,
      positions: normalizedPositions,
      staleFeeds,
    };

    return {
      ...body,
      snapshotHash: `0x${sha256Hex(canonicalStringify(body))}`,
    };
  }
}
