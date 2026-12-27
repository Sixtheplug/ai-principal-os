#!/usr/bin/env node
/**
 * scripts/deploy-order-0058-dcap-verifier.mjs
 *
 * Deterministic dry-run rollout planner for ORDER-0058 (#351):
 * - Deploy fresh IntelTDXDCAPVerifier owned directly by active v3.1.1 PrincipalEvolutionGovernor
 * - Re-wire TEEAttestationValidator.setDcapVerifier(<new>) from Principal #1
 *
 * Defaults strictly to --dry-run and REFUSES --execute/--broadcast fail-closed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
if (args.includes("--execute") || args.includes("--broadcast")) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0058 requires explicit user approval before executing any push or mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const c = active.contracts || {};
const GOV = c.PrincipalEvolutionGovernor?.address || "0xF5cF34DeE6555606d33133859Dd21508FCEE016b";
const TEE_VALIDATOR = c.TEEAttestationValidator?.address || "0x589b211351AEEeb10e991a59a8247037Ad5624a5";
const SUPERSEDED_DCAP = c.IntelTDXDCAPVerifier?.address || "0x6ebe09b4deB346403D2E40245087C4FDbE2E77D2";
const P256_PRECOMPILE = "0x0000000000000000000000000000000000000100";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";

const plan = {
  ok: true,
  mode: "dry-run",
  order: "ORDER-0058",
  issue: 351,
  chainId: 4663,
  maxPriorityFeePerGasWei: "0",
  supersededDcapVerifier: SUPERSEDED_DCAP,
  supersededOwner: "0xdff1b887181f516e4994464b3397DAf7F730D989",
  steps: [
    {
      step: 1,
      action: "deploy",
      contract: "IntelTDXDCAPVerifier",
      from: PRINCIPAL_1,
      constructorArgs: [GOV, P256_PRECOMPILE],
      expectedDeployedBytes: 2929,
      estimatedGas: 720_000,
    },
    {
      step: 2,
      action: "call",
      target: TEE_VALIDATOR,
      signature: "setDcapVerifier(address)",
      from: PRINCIPAL_1,
      args: ["<newIntelTDXDCAPVerifier>"],
      estimatedGas: 45_000,
    },
  ],
  totals: {
    estimatedGasUnits: 765_000,
    estimatedEthAt20Mwei: "0.0000153",
  },
};

console.log(JSON.stringify(plan, null, 2));
