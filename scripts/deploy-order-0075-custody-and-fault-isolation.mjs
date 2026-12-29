#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { compileAll } from "../src/compile.mjs";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { buildPrincipal1ReanchorPlan } from "./reanchor-order-0075-valid-cid.mjs";

enforceBroadcastGuard(import.meta.url, { historical: false });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACTIVE_PATH = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");

const P1_ADDR = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEP_ADDR = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";

async function main() {
  const execute = process.argv.includes("--execute") || process.argv.includes("--broadcast");
  if (execute && process.env.ORDER_0075_APPROVED !== "1") {
    throw new Error("ORDER_0075_NOT_APPROVED: set ORDER_0075_APPROVED=1 to broadcast after human oversight");
  }

  const active = JSON.parse(fs.readFileSync(ACTIVE_PATH, "utf8"));
  const loadArt = (name) => {
    const p = path.join(ROOT, "artifacts", `${name}.json`);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    return compileAll()[name];
  };
  const provider = new ethers.JsonRpcProvider(active.rpcUrl, active.chainId);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? 30_000_000n;
  const [p1BalWei, depBalWei] = await Promise.all([
    provider.getBalance(P1_ADDR),
    provider.getBalance(DEP_ADDR),
  ]);

  const c = active.contracts;
  const reanchorPlan = buildPrincipal1ReanchorPlan();
  const reanchorGas = await provider.estimateGas({
    from: P1_ADDR,
    to: reanchorPlan.stateAnchor,
    data: reanchorPlan.data,
  });

  const encodeDeploy = (name, args = []) => {
    const art = loadArt(name);
    if (!art) throw new Error(`MISSING_ARTIFACT:${name}`);
    const factory = new ethers.ContractFactory(art.abi, art.bytecode);
    return factory.getDeployTransaction(...args).then((tx) => tx.data);
  };

  const FROZEN_SCORER = ethers.keccak256(ethers.toUtf8Bytes("blood-app-spec-6-frozen-scorer-v1"));
  const deploySpecs = [
    {
      issue: 437,
      name: "ResearchSandboxRegistry",
      key: "ResearchSandboxRegistry",
      args: [
        c.ERC8004IdentityRegistry.address,
        c.TEEAttestationValidator.address,
        c.StrategySealRegistry.address,
        c.NotarizedRegistry.address,
        c.StateAnchor.address,
        active.externalAnchors.usdg,
        c.PrincipalEvolutionGovernor.address,
        FROZEN_SCORER,
      ],
    },
    {
      issue: 429,
      name: "ERC8004IdentityRegistry",
      key: "ERC8004IdentityRegistry",
      args: [c.PrincipalEvolutionGovernor.address],
      note: "Stateful identity registry; requires Principal migration or Governor-coordinated cutover",
    },
    {
      issue: 431,
      name: "EscrowArbitrator",
      key: "EscrowArbitrator",
      args: [active.externalAnchors.usdg, c.OSTreasuryRouter.address, 10_000_000n, 1000n, 2n, 86400n],
    },
    {
      issue: 431,
      name: "TaskOrderbook",
      key: "TaskOrderbook",
      args: [active.externalAnchors.usdg, c.OSTreasuryRouter.address, c.EscrowArbitrator.address],
    },
    {
      issue: 432,
      name: "SubAgentEscrowDriverV2",
      key: "SubAgentEscrowDriverV2",
      args: [
        active.externalAnchors.usdg,
        c.OSTreasuryRouter.address,
        c.ERC8004IdentityRegistry.address,
        c.PrincipalEvolutionGovernor.address,
        1_000_000n,
      ],
    },
  ];

  const trackC = [];
  let trackCTotalWei = 0n;
  for (const spec of deploySpecs) {
    const data = await encodeDeploy(spec.key, spec.args);
    const estGas = await provider.estimateGas({ from: P1_ADDR, data });
    const costWei = estGas * gasPrice;
    trackCTotalWei += costWei;
    trackC.push({
      issue: spec.issue,
      contract: spec.name,
      estimatedGas: estGas.toString(),
      estimatedCostEth: ethers.formatEther(costWei),
      note: spec.note || null,
    });
  }

  const trackBCostWei = reanchorGas * gasPrice;
  const combinedBalWei = p1BalWei + depBalWei;

  const summary = {
    mode: execute ? "execute" : "dry-run",
    order: "ORDER-0075",
    chainId: active.chainId,
    gasPriceWei: gasPrice.toString(),
    liveBalances: {
      principal1: { address: P1_ADDR, eth: ethers.formatEther(p1BalWei) },
      deployer: { address: DEP_ADDR, eth: ethers.formatEther(depBalWei) },
      combinedEth: ethers.formatEther(combinedBalWei),
    },
    trackA_zeroGas: {
      action: "Merge fix/order-0075-signer-remove-sandbox-deposit to ai-principal-browser main (#437 immediate custody lock)",
      estimatedCostEth: "0",
      fitsCurrentBalance: true,
    },
    trackB_reanchor443: {
      action: "StateAnchor.anchorState(1, ...) valid RFC 4648 base32 CIDv1 re-anchor",
      estimatedGas: reanchorGas.toString(),
      estimatedCostEth: ethers.formatEther(trackBCostWei),
      fitsPrincipal1Balance: p1BalWei > trackBCostWei,
    },
    trackC_contractUpgrades: {
      contracts: trackC,
      totalEstimatedCostEth: ethers.formatEther(trackCTotalWei),
      fitsCurrentCombinedBalance: combinedBalWei > trackBCostWei + trackCTotalWei,
      topUpRecommendedEth: combinedBalWei > trackBCostWei + trackCTotalWei
        ? "0"
        : ethers.formatEther((trackBCostWei + trackCTotalWei - combinedBalWei) + 50_000_000_000_000n),
    },
  };

  if (!execute) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  throw new Error("ORDER_0075_EXECUTE_REQUIRES_APPROVAL_AND_CUTOVER_ORCHESTRATION");
}

main().catch((err) => {
  console.error("ERROR:", err?.message || err);
  process.exit(1);
});
