#!/usr/bin/env node
/**
 * ORDER-0041 v3.1.2 On-Chain Remediation Planner (Dry-Run Default).
 * Refuses --execute fail-closed until explicit human oversight approval.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

if (process.argv.includes("--execute") || process.argv.includes("--broadcast")) {
  console.error("REFUSED_FAIL_CLOSED: ORDER-0041 requires explicit human oversight approval before mainnet broadcast.");
  process.exit(1);
}

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const C = active.contracts;

console.log(JSON.stringify({
  mode: "DRY_RUN_ONLY",
  order: "ORDER-0041",
  chainId: 4663,
  trackA_ConfigOnly: [
    { issue: "#214", target: C.PrincipalRiskKernel.liveClones["1"], action: "setStockPriceFeed(token, chainlinkFeed)" },
    { issue: "#214", target: C.PrincipalRiskKernel.liveClones["2"], action: "setStockPriceFeed(token, chainlinkFeed)" },
    { issue: "#214", target: C.PrincipalBrowserPolicyModule.address, action: "setStockTokenFeed(token, chainlinkFeed)" },
    { issue: "#216", target: C.PrincipalRiskKernel.liveClones["1"], action: "updateRiskParams(300, 2000, 1000e18, 1e14, 100e18, 6)" },
    { issue: "#216", target: C.UniswapStockSwapDriver.address, action: "setMaxAllocationBps(2000)" },
    { issue: "#218", target: C.PrincipalBrowserPolicyModule.address, action: "setPrimaryLiquidityOpen(bool) via session-window keeper" },
  ],
  trackB_ContractUpgrades: [
    { issue: "#228", contract: "DriverPackageStore", change: "Fail closed in submitPackage when usdg == address(0)" },
    { issue: "#222", contract: "X402SettlementProofDriver", change: "Revert ZeroAmount() when netUsdg6 == 0 (reject 1-unit dust)" },
    { issue: "#221", contract: "PrincipalAccountFactory", change: "Add approveChildSpawn(parentAgentId, child, approved) for lineage spawning" },
    { issue: "#215", contract: "Drivers (Morpho/Swap/Lighter)", change: "Optionally redeploy bound to active v3.1.1 kernel/factory (currently 0 USDG on Morpho/Swap/Lighter; 5 USDG on legacy Escrow V1)" },
    { issue: "#220", contract: "PrincipalRiskKernel", change: "No leak: sovereign() already returns _cloneSovereign; sovereignAccount is template immutable" },
  ],
}, null, 2));
