/**
 * Layer 5: Closed-Loop OpEx (x402 HTTP 402 Payment-Required stablecoin micropayments).
 * Allows the AI Principal to fund its own inference, market-data APIs, and indexing
 * directly from operating revenue while enforcing hard per-call, daily, and insolvency caps.
 */
export class X402OpExClient {
  constructor({
    maxPerCallUsd = 0.5,
    dailyBudgetUsd = 25.0,
    settlePayment,
    isKernelInsolvent = () => false,
    nowMs = () => Date.now(),
  }) {
    this.maxPerCallUsd = maxPerCallUsd;
    this.dailyBudgetUsd = dailyBudgetUsd;
    this.settlePayment = settlePayment;
    this.isKernelInsolvent = isKernelInsolvent;
    this.nowMs = nowMs;
    this.windowStartMs = nowMs();
    this.spentUsd = 0;
    this.receipts = [];
  }

  _rollWindowIfNeeded() {
    const now = this.nowMs();
    if (now - this.windowStartMs >= 86_400_000) {
      this.windowStartMs = now;
      this.spentUsd = 0;
    }
  }

  async payForResource({ url, priceUsd, recipient, resourceId }) {
    if (this.isKernelInsolvent()) {
      throw new Error("OPEX_HALTED: Principal kernel is INSOLVENT; compute payments frozen.");
    }
    this._rollWindowIfNeeded();

    if (priceUsd <= 0) {
      throw new Error(`Invalid x402 price: ${priceUsd}`);
    }
    if (priceUsd > this.maxPerCallUsd) {
      throw new Error(`X402_PER_CALL_CAP: $${priceUsd} exceeds max $${this.maxPerCallUsd}`);
    }
    if (this.spentUsd + priceUsd > this.dailyBudgetUsd) {
      throw new Error(
        `X402_DAILY_BUDGET_EXCEEDED: requested $${priceUsd}, remaining $${(this.dailyBudgetUsd - this.spentUsd).toFixed(4)}`
      );
    }

    const proof = await this.settlePayment({ url, priceUsd, recipient, resourceId });
    this.spentUsd += priceUsd;
    const receipt = {
      timestampMs: this.nowMs(),
      url,
      recipient,
      resourceId,
      priceUsd,
      paymentProof: proof,
    };
    this.receipts.push(receipt);
    return receipt;
  }
}
