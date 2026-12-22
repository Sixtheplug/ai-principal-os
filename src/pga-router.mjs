/**
 * Post-PGA (Dec 17, 2026) Dual-Lane Execution Router for Robinhood Chain (4663).
 *
 * Robinhood Chain runs 100 ms Priority Gas Auction (PGA) rounds with a 12-second
 * sequencer drop timeout for unincluded transactions:
 *  - Baseline Lane: maxPriorityFeePerGas = 0n (rebalances, audit roots, OpEx)
 *  - Defense Lane : dynamic EIP-1559 tipping with automated drop-watcher that
 *                   escalates tips and resubmits if unincluded past dropTimeoutMs
 */
export class PGADualLaneRouter {
  constructor({
    submitTx,
    waitForReceipt,
    getBaseFee,
    dropTimeoutMs = 12_000,
    defenseInitialTipWei = 50_000_000n, // 0.05 gwei
    escalationBps = 15_000n,            // 1.5x per drop retry
    maxTipWei = 2_000_000_000n,         // 2.0 gwei cap
    maxRetries = 4,
  }) {
    this.submitTx = submitTx;
    this.waitForReceipt = waitForReceipt;
    this.getBaseFee = getBaseFee;
    this.dropTimeoutMs = dropTimeoutMs;
    this.defenseInitialTipWei = defenseInitialTipWei;
    this.escalationBps = escalationBps;
    this.maxTipWei = maxTipWei;
    this.maxRetries = maxRetries;
  }

  async buildFeeOverrides(lane, attempt = 0) {
    const baseFee = BigInt(await this.getBaseFee());
    if (lane === "baseline") {
      return {
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: baseFee * 2n,
      };
    }

    if (lane !== "defense") {
      throw new Error(`Unknown PGA lane: ${lane}`);
    }

    let tip = this.defenseInitialTipWei;
    for (let i = 0; i < attempt; i += 1) {
      tip = (tip * this.escalationBps) / 10_000n;
    }
    if (tip > this.maxTipWei) {
      tip = this.maxTipWei;
    }
    return {
      maxPriorityFeePerGas: tip,
      maxFeePerGas: baseFee * 2n + tip,
    };
  }

  async submit(txRequest, { lane = "baseline" } = {}) {
    const history = [];
    const maxAttempts = lane === "defense" ? this.maxRetries + 1 : 2;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const fees = await this.buildFeeOverrides(lane, attempt);
      const sent = await this.submitTx({ ...txRequest, ...fees });
      history.push({ attempt, lane, hash: sent.hash, ...fees });

      const receipt = await this.waitForReceipt(sent.hash, this.dropTimeoutMs);
      if (receipt) {
        return {
          status: "INCLUDED",
          lane,
          attempts: attempt + 1,
          receipt,
          history,
        };
      }
      // Dropped after 12s sequencer timeout -> resubmit with same nonce & escalated tip (if defense)
    }

    throw new Error(`PGA_TX_DROPPED: transaction unincluded after ${maxAttempts} attempts on ${lane} lane.`);
  }
}
