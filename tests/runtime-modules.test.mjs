import test from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "ethers";

import { PGADualLaneRouter } from "../src/pga-router.mjs";
import {
  normalizeRawEquityToTokenPrice,
  isPrimaryLiquidityWindowOpen,
  reconcilePrincipalNav,
} from "../src/nav-oracle.mjs";
import { buildDecisionCycleMerkle, verifyMerkleProof } from "../src/audit-merkle.mjs";
import { X402OpExClient } from "../src/x402-opex.mjs";

test("PGADualLaneRouter uses 0 tip on baseline lane and escalates tips on 12s defense-lane drops", async () => {
  const submitted = [];
  let calls = 0;

  const router = new PGADualLaneRouter({
    getBaseFee: async () => 100_000_000n, // 0.1 gwei
    submitTx: async (tx) => {
      submitted.push(tx);
      return { hash: `0xtx${submitted.length}` };
    },
    waitForReceipt: async (_hash, _timeoutMs) => {
      calls += 1;
      // Fail first two defense attempts (simulating 12s sequencer drop), succeed on 3rd
      return calls >= 3 ? { status: 1, blockNumber: 136000010 } : null;
    },
    dropTimeoutMs: 10,
    defenseInitialTipWei: 50_000_000n,
    escalationBps: 15_000n,
    maxTipWei: 2_000_000_000n,
  });

  // Baseline lane fee overrides must have zero priority fee
  const baseFees = await router.buildFeeOverrides("baseline", 0);
  assert.equal(baseFees.maxPriorityFeePerGas, 0n);

  // Defense lane escalates tip across dropped attempts: 50M -> 75M -> 112.5M wei
  const result = await router.submit({ to: "0x0000000000000000000000000000000000000001" }, { lane: "defense" });
  assert.equal(result.status, "INCLUDED");
  assert.equal(result.attempts, 3);
  assert.equal(submitted[0].maxPriorityFeePerGas, 50_000_000n);
  assert.equal(submitted[1].maxPriorityFeePerGas, 75_000_000n);
  assert.equal(submitted[2].maxPriorityFeePerGas, 112_500_000n);
});

test("NAV reconciler normalizes ERC-8056 uiMultiplier and detects 24/5 CET/CEST primary liquidity window", () => {
  // Raw equity $200 with 1.5x ERC-8056 multiplier => $300 token price
  assert.equal(
    normalizeRawEquityToTokenPrice(parseEther("200"), parseEther("1.5")),
    parseEther("300")
  );

  // Tuesday 14:00 UTC -> OPEN; Sunday 14:00 UTC -> CLOSED
  assert.equal(isPrimaryLiquidityWindowOpen(new Date("2026-12-22T14:00:00Z")), true);
  assert.equal(isPrimaryLiquidityWindowOpen(new Date("2026-12-20T14:00:00Z")), false);

  const nav = reconcilePrincipalNav({
    stockHoldings: [
      { symbol: "NVDA", priceSurface: "onchain_chainlink", priceUsd18: parseEther("500"), tokenBalance18: parseEther("10") },
      { symbol: "AAPL", priceSurface: "raw_equity_rest", priceUsd18: parseEther("200"), uiMultiplier18: parseEther("1.25"), tokenBalance18: parseEther("20") },
    ],
    lighterCollateralUsd18: parseEther("10000"),
    lighterUnrealizedPnlUsd18: parseEther("-500"),
    stablecoinReserveUsd18: parseEther("5000"),
    ethGasReserveWei: parseEther("1"),
    ethPriceUsd18: parseEther("3000"),
    asOfDate: new Date("2026-12-22T14:00:00Z"),
  });

  // 10*500 (5000) + 20*250 (5000) + 9500 + 5000 + 3000 = 27,500 USD
  assert.equal(nav.stockTotalUsd18, parseEther("10000"));
  assert.equal(nav.lighterNetUsd18, parseEther("9500"));
  assert.equal(nav.totalNavUsd18, parseEther("27500"));
  assert.equal(nav.primaryLiquidityOpen, true);
});

test("EIP-7623 Merkle audit engine produces 32-byte root with valid inclusion proofs", () => {
  const merkle = buildDecisionCycleMerkle({
    marketSnapshot: { ticker: "NVDA", price: 500.25, uiMultiplier: 1.0 },
    modelDigest: { model: "market-ssm-v1", sha256: "abc123" },
    riskCheck: { approved: true, approvedWeight: 0.15 },
    executionFill: { venue: "lighter", side: "BUY", notionalUsd: 15000 },
  });

  assert.equal(merkle.root.length, 66); // 0x + 64 hex chars (32 bytes)
  for (const leaf of merkle.leaves) {
    assert.equal(verifyMerkleProof(leaf.hash, merkle.proofs[leaf.label], merkle.root), true);
  }
  assert.equal(verifyMerkleProof("0x" + "ff".repeat(32), merkle.proofs.riskCheck, merkle.root), false);
});

test("X402OpExClient enforces per-call cap, daily cap, and halts on kernel insolvency", async () => {
  let insolvent = false;
  const client = new X402OpExClient({
    maxPerCallUsd: 0.5,
    dailyBudgetUsd: 1.0,
    settlePayment: async ({ resourceId }) => `x402-proof-${resourceId}`,
    isKernelInsolvent: () => insolvent,
  });

  const r1 = await client.payForResource({ url: "https://api.data/quote", priceUsd: 0.4, recipient: "0x1", resourceId: "q1" });
  assert.equal(r1.paymentProof, "x402-proof-q1");

  await assert.rejects(
    () => client.payForResource({ url: "https://api.data/heavy", priceUsd: 0.75, recipient: "0x1", resourceId: "q2" }),
    /X402_PER_CALL_CAP/
  );

  await client.payForResource({ url: "https://api.data/quote2", priceUsd: 0.4, recipient: "0x1", resourceId: "q3" });
  await assert.rejects(
    () => client.payForResource({ url: "https://api.data/quote3", priceUsd: 0.3, recipient: "0x1", resourceId: "q4" }),
    /X402_DAILY_BUDGET_EXCEEDED/
  );

  insolvent = true;
  await assert.rejects(
    () => client.payForResource({ url: "https://api.data/quote4", priceUsd: 0.1, recipient: "0x1", resourceId: "q5" }),
    /OPEX_HALTED/
  );
});
