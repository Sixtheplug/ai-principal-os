#!/usr/bin/env node
/**
 * scripts/deploy-order-0047-hardened-v32.mjs
 *
 * Deterministic dry-run rollout planner for ORDER-0047 (#291, #302-#307).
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
      error: "OVERSIGHT_REQUIRED: ORDER-0047 requires explicit user approval before executing any push or mainnet transaction.",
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
  order: "ORDER-0047",
  chainId: 4663,
  maxPriorityFeePerGasWei: "0",
  tracks: {
    trackA_zeroGas: {
      description: "Merge fix/order-0047-signer-hardening (#291) into ai-principal-browser main",
      estimatedEthGas: "0",
      branch: "fix/order-0047-signer-hardening",
      commit: "31bae2f",
    },
    trackB_redeploySixPatchedContracts: {
      description: "Redeploy ONLY the 6 patched contracts (#302-#307) — reuse SwarmFactory, AgoraFeed, ComputeStream & unaffected drivers",
      estimatedGasUnits: 7_200_000,
      estimatedEthAt20Mwei: "0.000144",
      steps: [
        { contract: "PolicyModuleFactory", issue: "#306", constructorArgs: [addr("NotarizedRegistry")], estimatedGas: 950_000 },
        { contract: "PrincipalRiskKernel (v3.2.1 template)", issue: "#305", note: "Fixes newborn $1 clone insolvency trap + bounds updateRiskParams", estimatedGas: 2_950_000 },
        { contract: "EscrowArbitrator", issue: "#303", constructorArgs: [addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), addr("OSTreasuryRouter"), "10000000", 1000, 2, 3600], estimatedGas: 850_000 },
        { contract: "TaskOrderbook", issue: "#304", constructorArgs: [addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), addr("OSTreasuryRouter"), "<EscrowArbitrator>"], estimatedGas: 850_000 },
        { wire: "EscrowArbitrator.setTaskOrderbook(<TaskOrderbook>)", issue: "#303", estimatedGas: 50_000 },
        { contract: "StrategySealRegistry", issue: "#307", constructorArgs: [addr("NotarizedRegistry"), 300, 86400, 3600], estimatedGas: 750_000 },
        { contract: "AgentReferralRouter", issue: "#302", constructorArgs: [addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), addr("SubAgentEscrowDriverV2"), addr("X402SettlementProofDriver"), 1000, 7_776_000], estimatedGas: 800_000 },
      ],
    },
  },
};

console.log(JSON.stringify(plan, null, 2));
