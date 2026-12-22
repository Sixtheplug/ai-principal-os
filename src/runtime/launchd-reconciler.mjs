/**
 * Deterministic launchd Reconciler (runs continuously outside the LLM reasoning loop).
 * Diffs intended portfolio state against settled onchain + Lighter RH state, cancels
 * orphaned orders, proposes hedge repairs, and enforces cooldown/kill-switch guards.
 */
export class LaunchdReconciler {
  constructor({
    maxDeltaDriftUsd = 500,
    maxOrderAgeMs = 15_000,
    repairCooldownMs = 5_000,
    minMarginRatioBps = 2_000,
  } = {}) {
    this.maxDeltaDriftUsd = maxDeltaDriftUsd;
    this.maxOrderAgeMs = maxOrderAgeMs;
    this.repairCooldownMs = repairCooldownMs;
    this.minMarginRatioBps = minMarginRatioBps;
    this.lastRepairAtMs = 0;
    this.killSwitchEngaged = false;
  }

  reconcile({ intendedDeltaUsd = 0, snapshot, openOrders = [], intendedOrderIds = [], nowMs = Date.now() }) {
    const actions = [];
    const intendedSet = new Set(intendedOrderIds);

    if (this.killSwitchEngaged) {
      return {
        status: "HALTED",
        actions: [{ type: "KILL_SWITCH_ACTIVE", reason: "MANUAL_OR_SOLVENCY_HALT" }],
        nextCheckMs: this.repairCooldownMs,
      };
    }

    if (snapshot.marginRatioBps < this.minMarginRatioBps) {
      this.killSwitchEngaged = true;
      actions.push({
        type: "EMERGENCY_FLATTEN",
        reason: "MARGIN_RATIO_BELOW_FLOOR",
        marginRatioBps: snapshot.marginRatioBps,
        floorBps: this.minMarginRatioBps,
      });
      return { status: "EMERGENCY", actions, nextCheckMs: 1_000 };
    }

    for (const order of openOrders) {
      const ageMs = nowMs - Number(order.createdAtMs || 0);
      if (!intendedSet.has(order.id) || ageMs > this.maxOrderAgeMs) {
        actions.push({
          type: "CANCEL_ORPHAN_ORDER",
          orderId: order.id,
          venue: order.venue || "lighter_rh",
          reason: !intendedSet.has(order.id) ? "UNTRACKED_ORDER" : "ORDER_TTL_EXCEEDED",
        });
      }
    }

    const driftUsd = Number((snapshot.deltaExposureUsd - intendedDeltaUsd).toFixed(2));
    if (Math.abs(driftUsd) > this.maxDeltaDriftUsd) {
      const inCooldown = nowMs - this.lastRepairAtMs < this.repairCooldownMs;
      if (inCooldown) {
        actions.push({
          type: "DEFER_HEDGE_REPAIR",
          reason: "COOLDOWN_ACTIVE",
          driftUsd,
          retryAfterMs: this.repairCooldownMs - (nowMs - this.lastRepairAtMs),
        });
      } else {
        this.lastRepairAtMs = nowMs;
        actions.push({
          type: "REPAIR_HEDGE",
          venue: "lighter_rh",
          side: driftUsd > 0 ? "SELL" : "BUY",
          notionalUsd: Number(Math.abs(driftUsd).toFixed(2)),
          driftUsd,
          reason: "DELTA_DRIFT_EXCEEDED",
        });
      }
    }

    if ((snapshot.staleFeeds || []).length > 0) {
      actions.push({
        type: "BLOCK_NEW_RISK",
        reason: "STALE_FEEDS_DETECTED",
        staleFeeds: snapshot.staleFeeds,
      });
    }

    return {
      status: actions.length === 0 ? "RECONCILED" : "REPAIRING",
      driftUsd,
      actions,
      nextCheckMs: actions.length === 0 ? 1_000 : 250,
    };
  }

  resetKillSwitch() {
    this.killSwitchEngaged = false;
  }
}
