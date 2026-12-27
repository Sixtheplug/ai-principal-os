#!/usr/bin/env node
/**
 * scripts/deploy-v32-and-phase3-civilization.mjs
 *
 * Deterministic dry-run rollout planner for ORDER-0045 (Robinhood Chain 4663).
 * Defaults strictly to --dry-run and REFUSES --execute fail-closed until approved.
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
      error: "OVERSIGHT_REQUIRED: ORDER-0045 requires explicit user approval for Track A/B/C before executing any mainnet transaction.",
    })
  );
  process.exit(2);
}

const activePath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");
const active = JSON.parse(fs.readFileSync(activePath, "utf8"));
const c = active.contracts || active.active || {};

function addr(name, fallback) {
  return c[name]?.address || c[name] || fallback || null;
}

const plan = {
  ok: true,
  mode: "dry-run",
  order: "ORDER-0045",
  chainId: 4663,
  rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  maxPriorityFeePerGasWei: "0",
  tracks: {
    trackA_zeroGas: {
      description: "Merge fix/order-0045-signer-v312-cutover into ai-principal-browser main",
      estimatedEthGas: "0",
      steps: [
        "Purge superseded v3.1.1 targets: DriverPackageStore (0x9f4F...82D6), X402SettlementProofDriver (0x2A95...C069), ERC8004ReputationRegistry (0xD004...f94c)",
        "Allowlist promoted v3.1.2 targets: DriverPackageStore (0xBf6a...25e8), X402SettlementProofDriver (0x09F4...90e7), ERC8004ReputationRegistry (0xfC5d...8E0a, postFeedback only)",
        "Fast-forward merge & push origin main on Sixtheplug/ai-principal-browser (83/83 x2 PASS)",
      ],
    },
    trackB_v32Core: {
      description: "Deploy v3.2 Execution, Mitosis & Sovereign Policy contracts (#200, #215, #216, #218, #221)",
      estimatedGasUnits: 5_200_000,
      estimatedEthAt20Mwei: "0.000104",
      steps: [
        {
          contract: "PolicyModuleFactory",
          issues: ["#200", "#218"],
          constructorArgs: [addr("NotarizedRegistry")],
          estimatedGas: 1_100_000,
        },
        {
          contract: "PrincipalRiskKernel (v3.2 template)",
          issues: ["#215", "#216"],
          note: "MANDATE-00 clone defaults: 300 bps drawdown, 2000 bps singleAsset, 1000e18 floor, 1e14 gas runway, 100e18 opEx, 6 actions/block + owner updateRiskParams",
          estimatedGas: 1_900_000,
        },
        {
          contract: "PrincipalAccountFactory (v3.2 constructor-wired)",
          issues: ["#221"],
          constructorArgs: [addr("ERC8004IdentityRegistry"), "<v3.2_PrincipalRiskKernel_template>"],
          note: "Supports approveChildSpawn / spawnChildPrincipal for distinct child EOA mitosis",
          estimatedGas: 900_000,
        },
        {
          contract: "Factory-aware Capital Drivers (MorphoYieldDriver, UniswapStockSwapDriver, LighterHedgeDriver)",
          issues: ["#215", "#216"],
          note: "primaryFactory + fallbackFactory clone check; SwapDriver default maxAllocationBps=2000",
          estimatedGas: 1_300_000,
        },
      ],
    },
    trackC_phase3Civilization: {
      description: "Deploy Phase-3 Civilization Society Suite (SwarmFactory, RevenueSplitter, AgoraFeed, TaskOrderbook, EscrowArbitrator, ComputeStream, StrategySealRegistry #232, AgentReferralRouter #231)",
      estimatedGasUnits: 6_800_000,
      estimatedEthAt20Mwei: "0.000136",
      steps: [
        { contract: "SwarmFactory", constructorArgs: [addr("ERC8004IdentityRegistry"), addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), addr("OSTreasuryRouter")], estimatedGas: 1_300_000 },
        { contract: "AgoraFeed", constructorArgs: [addr("ERC8004IdentityRegistry"), addr("TEEAttestationValidator")], estimatedGas: 450_000 },
        { contract: "EscrowArbitrator", constructorArgs: [addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), addr("OSTreasuryRouter"), "10000000", 1000], estimatedGas: 900_000 },
        { contract: "TaskOrderbook", constructorArgs: [addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), addr("OSTreasuryRouter"), "<EscrowArbitrator>"], estimatedGas: 1_200_000 },
        { contract: "ComputeStream", constructorArgs: [addr("USDG", "0x5fc5360d0400a0fd4f2af552add042d716f1d168")], estimatedGas: 750_000 },
        { contract: "StrategySealRegistry", issues: ["#232"], constructorArgs: [addr("NotarizedRegistry")], estimatedGas: 700_000 },
        { contract: "AgentReferralRouter", issues: ["#231"], constructorArgs: [addr("SubAgentEscrowDriverV2"), addr("X402SettlementProofDriver"), 1000, 7_776_000], estimatedGas: 650_000 },
      ],
    },
  },
  totals: {
    trackB_plus_trackC_estimatedGasUnits: 12_000_000,
    trackB_plus_trackC_estimatedEthAt20Mwei: "0.000240",
  },
};

console.log(JSON.stringify(plan, null, 2));
