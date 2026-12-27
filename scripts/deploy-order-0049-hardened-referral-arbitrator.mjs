#!/usr/bin/env node
/**
 * scripts/deploy-order-0049-hardened-referral-arbitrator.mjs
 *
 * Deterministic dry-run rollout planner for ORDER-0049 (#320, #321).
 * Defaults strictly to --dry-run and REFUSES --execute/--broadcast fail-closed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
if (args.includes("--execute") || args.includes("--broadcast")) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0049 requires explicit user approval before executing any push or mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const c = active.contracts || {};
const addr = (n, fb) => c[n]?.address || fb;

const plan = {
  ok: true,
  mode: "dry-run",
  order: "ORDER-0049",
  chainId: 4663,
  maxPriorityFeePerGasWei: "0",
  note: "TaskOrderbook.arbitrator() is immutable, so a companion TaskOrderbook is included to bind 1:1 with the hardened EscrowArbitrator.",
  steps: [
    {
      contract: "AgentReferralRouter",
      issue: "#320",
      constructorArgs: [
        addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"),
        addr("SubAgentEscrowDriverV2"),
        addr("X402SettlementProofDriver"),
        1000,
        7_776_000,
      ],
      estimatedGas: 900_000,
    },
    {
      contract: "EscrowArbitrator",
      issue: "#321",
      constructorArgs: [
        addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"),
        addr("OSTreasuryRouter"),
        "10000000",
        1000,
        2,
        3600,
      ],
      estimatedGas: 900_000,
    },
    {
      contract: "TaskOrderbook (companion — arbitrator() is immutable)",
      issue: "#321",
      constructorArgs: [
        addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"),
        addr("OSTreasuryRouter"),
        "<EscrowArbitrator>",
      ],
      estimatedGas: 880_000,
    },
    {
      wire: "EscrowArbitrator.setTaskOrderbook(<TaskOrderbook>) [one-time lock + owner=address(0)]",
      issue: "#321",
      estimatedGas: 50_000,
    },
  ],
  totals: {
    estimatedGasUnits: 2_730_000,
    estimatedEthAt20Mwei: "0.000055",
  },
};

console.log(JSON.stringify(plan, null, 2));
