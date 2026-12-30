#!/usr/bin/env node
/**
 * scripts/deploy-order-0078-bounty-and-core-patches.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0078:
 *   Track A (#468): ReplicationBountyMarket (patched non-reproducing settlement)
 *   Track B (#463, #459): EscrowArbitrator, TaskOrderbook, X402SettlementProofDriver
 *
 * Defaults to --dry-run (ZERO gas). Supports --track=A | --track=B | --track=ALL.
 * Refuses --execute/--broadcast unless ORDER_0078_APPROVED=1 AND enforces
 * _broadcast-guard.mjs (blocks broadcast under NODE_TEST_CONTEXT / CI).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0078_APPROVED === "1";

const trackArg = args.find((a) => a.startsWith("--track="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["A", "B", "ALL"].includes(trackArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_TRACK:${trackArg}` }));
  process.exit(2);
}

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0078 requires ORDER_0078_APPROVED=1 before executing any mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);
const c = active.contracts || {};
const RPC_URL = process.env.ROBINHOOD_RPC_URL || active.rpcUrl || "https://rpc.mainnet.chain.robinhood.com";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";
const USDG = active.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const GOVERNOR = c.PrincipalEvolutionGovernor.address;
const OS_TREASURY = c.OSTreasuryRouter.address;

async function main() {
  const compiled = compileAll();
  const provider = new JsonRpcProvider(RPC_URL, 4663);

  const [bal1, balDep, nonce1, nonceDep, feeData] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getTransactionCount(DEPLOYER),
    provider.getFeeData(),
  ]);
  const gasPrice = feeData.gasPrice || 100_000_000n;

  const includeA = trackArg === "A" || trackArg === "ALL";
  const includeB = trackArg === "B" || trackArg === "ALL";

  let simNonce1 = nonce1;
  const predictedArb = includeB
    ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1 + (includeA ? 1 : 0) })
    : c.EscrowArbitrator.address;
  const predictedOrderbook = includeB
    ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1 + (includeA ? 2 : 1) })
    : c.TaskOrderbook.address;

  const specs = [];
  if (includeA) {
    specs.push({
      track: "A",
      name: "ReplicationBountyMarket",
      args: [
        USDG,
        OS_TREASURY,
        predictedArb,
        predictedOrderbook,
        c.ResearchSandboxRegistry.address,
        GOVERNOR,
      ],
    });
  }
  if (includeB) {
    specs.push(
      {
        track: "B",
        name: "EscrowArbitrator",
        args: [USDG, OS_TREASURY, 10_000_000n, 2500n, 2n, 86400n],
      },
      {
        track: "B",
        name: "TaskOrderbook",
        args: [USDG, OS_TREASURY, predictedArb],
      },
      {
        track: "B",
        name: "X402SettlementProofDriver",
        args: [USDG, OS_TREASURY],
      }
    );
  }

  let totalGas = 0n;
  let trackAGas = 0n;
  let trackBGas = 0n;
  const breakdown = [];

  for (const spec of specs) {
    const art = compiled[spec.name];
    if (!art) throw new Error(`MISSING_ARTIFACT:${spec.name}`);
    const iface = new Interface(art.abi);
    const data = `0x${art.bytecode}` + iface.encodeDeploy(spec.args).slice(2);
    let estGas = 0n;
    try {
      estGas = await provider.estimateGas({ from: PRINCIPAL_1, data });
    } catch {
      estGas = BigInt(Math.ceil((art.bytecode.length / 2) * 230 + 120_000));
    }
    const costWei = estGas * gasPrice;
    totalGas += estGas;
    if (spec.track === "A") trackAGas += estGas;
    else trackBGas += estGas;
    breakdown.push({
      track: spec.track,
      name: spec.name,
      runtimeBytes: art.bytecode.length / 2,
      estimatedGas: estGas.toString(),
      estimatedEth: formatEther(costWei),
    });
  }

  if (includeB) {
    // Include one-time bind EscrowArbitrator.setTaskOrderbook(predictedOrderbook)
    const bindGas = 55_000n;
    totalGas += bindGas;
    trackBGas += bindGas;
    breakdown.push({
      track: "B",
      name: "EscrowArbitrator.setTaskOrderbook",
      runtimeBytes: 0,
      estimatedGas: bindGas.toString(),
      estimatedEth: formatEther(bindGas * gasPrice),
    });
  }

  const totalCostWei = totalGas * gasPrice;
  const trackACostWei = trackAGas * gasPrice;
  const trackBCostWei = trackBGas * gasPrice;
  const combinedLiveWei = bal1 + balDep;

  const summary = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    track: trackArg,
    chainId: 4663,
    gasPriceWei: gasPrice.toString(),
    wallets: {
      principal1: { address: PRINCIPAL_1, balanceWei: bal1.toString(), balanceEth: formatEther(bal1), nonce: nonce1 },
      deployer: { address: DEPLOYER, balanceWei: balDep.toString(), balanceEth: formatEther(balDep), nonce: nonceDep },
      combinedEth: formatEther(combinedLiveWei),
    },
    estimates: {
      trackA: { gas: trackAGas.toString(), eth: formatEther(trackACostWei), fitsPrincipal1: bal1 >= trackACostWei },
      trackB: { gas: trackBGas.toString(), eth: formatEther(trackBCostWei), fitsPrincipal1: bal1 >= trackBCostWei },
      total: { gas: totalGas.toString(), eth: formatEther(totalCostWei), fitsPrincipal1: bal1 >= totalCostWei, fitsCombined: combinedLiveWei >= totalCostWei },
    },
    breakdown,
  };

  if (!wantsExecute) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const pk = process.env.PRINCIPAL_1_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("MISSING_PRIVATE_KEY");
  const signer = new Wallet(pk, provider);
  console.log(JSON.stringify({ ...summary, signer: signer.address, note: "Ready to execute approved tracks" }, null, 2));
}

main().catch((err) => {
  console.error("ORDER_0078_DEPLOY_ERROR:", err?.message || err);
  process.exit(1);
});
