#!/usr/bin/env node
/**
 * ORDER-0043 Deterministic Planner:
 *  - Track A (#240): Wire 12/12 Chainlink stock feeds on PrincipalBrowserPolicyModule (0xC4c2...9AF9)
 *  - Track B (#238): Promote DriverPackageStore v3.1.2 (0xBf6a...25e8) via 1-step transferOwnership + Governor.setGraduationTargets
 *  - Track B (#239): X402SettlementProofDriver v3.1.2 (0x09F4...90e7) Path B (constructor-wired ReputationRegistry)
 *  - Track B (#221): PrincipalAccountFactory v3.1.2 (0xC810...e125) — keep 0xc14C...EC31 active pending Governor quorum + fallback
 *
 * Refuses --execute / --broadcast fail-closed until explicit human approval on [OVERSIGHT] ORDER-0043.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

if (process.argv.includes("--execute") || process.argv.includes("--broadcast")) {
  console.error("REFUSED_FAIL_CLOSED: ORDER-0043 requires explicit human approval before mainnet broadcast.");
  process.exit(1);
}

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const C = active.contracts;

console.log(JSON.stringify({
  mode: "DRY_RUN_ONLY",
  order: "ORDER-0043",
  chainId: 4663,
  trackA_PolicyModule12Feeds: {
    issue: "#240",
    target: (C.PrincipalBrowserPolicyModule || active.stagedOffchainPendingLiveDemand?.PrincipalBrowserPolicyModule).address,
    requiredSender: "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5",
    method: "setStockTokenFeed(address,address)",
    feedCount: 12,
    principal3Note: "Principal #3 clone (0xb56E...e18F) must be self-wired by Principal #3 (0x21a1...04BD); template 0xe498...1e39 is intentionally constructor-locked.",
  },
  trackB_DriverPackageStoreV312: {
    issue: "#238",
    sidecarAddress: "0xBf6ac47AAF0Eb63883911e9d7A3cc14eDca125e8",
    steps: [
      "1. Principal #1 (0x5fFD...b7be) calls DriverPackageStore(0xBf6a...25e8).transferOwnership(0xF5cF34DeE6555606d33133859Dd21508FCEE016b) (1-step! Avoids Governor not auto-accepting pendingGovernance)",
      "2. Principal #1 (bootstrapGuardian) calls PrincipalEvolutionGovernor(0xF5cF...016b).setGraduationTargets(0x609E2ddaE15415B2204Fa790f8120a36B012bA39, 0xBf6ac47AAF0Eb63883911e9d7A3cc14eDca125e8)",
    ],
  },
  trackB_X402SettlementProofDriverV312: {
    issue: "#239",
    sidecarAddress: "0x09F43b33d0C6b582ea94AD91499ae1FeeaA990e7",
    path: "PATH_B_REDEPLOY_REPUTATION_REGISTRY",
    reason: "ERC8004ReputationRegistry.setX402ProofDriver requires msg.sender == identityRegistry.owner() == Governor (quorum-gated). Path B deploys a fresh constructor-wired ERC8004ReputationRegistry pointing to 0xa9de...1EA5 + 0xBC6b...e679 + 0x09F4...90e7.",
  },
  trackB_PrincipalAccountFactoryV312: {
    issue: "#221",
    sidecarAddress: "0xC81009ADC9BeB103EC653eD25Ee6d50664D5e125",
    recommendation: "KEEP_V311_ACTIVE (0xc14Cf8d1d7daA9f7B4F7FfF02DbBd9F003B6EC31)",
    reason: "setKernelImplementation is quorum-gated under Governor, and promoting 0xC810...e125 would orphan principalKernelOf(1|2|3) reads without fallback.",
  },
}, null, 2));
