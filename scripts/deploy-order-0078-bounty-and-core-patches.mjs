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
import { Interface, Wallet, JsonRpcProvider, Contract, ZeroAddress, formatEther, getCreateAddress } from "ethers";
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
    const data = (art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`) + iface.encodeDeploy(spec.args).slice(2);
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

  const pk = process.env.PRINCIPAL_1_PRIVATE_KEY;
  if (!pk) throw new Error("MISSING_PRINCIPAL_1_PRIVATE_KEY");
  const signer = new Wallet(pk, provider);
  if (signer.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error(`SIGNER_MISMATCH: expected ${PRINCIPAL_1}, got ${signer.address}`);
  }
  if (bal1 < totalCostWei) {
    throw new Error(`INSUFFICIENT_ETH: need ${formatEther(totalCostWei)}, have ${formatEther(bal1)}`);
  }

  let nextNonce = nonce1;
  const deployed = {};
  let totalGasUsed = 0n;
  const freshFee = await provider.getFeeData();
  const txGasPrice = ((freshFee.maxFeePerGas || freshFee.gasPrice || gasPrice) * 150n) / 100n;

  for (const spec of specs) {
    const art = compiled[spec.name];
    const iface = new Interface(art.abi);
    const data = (art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`) + iface.encodeDeploy(spec.args).slice(2);
    const expectedAddr = getCreateAddress({ from: PRINCIPAL_1, nonce: nextNonce });
    const estGas = await provider.estimateGas({ from: PRINCIPAL_1, data });
    const gasLimit = (estGas * 125n) / 100n;
    const tx = await signer.sendTransaction({
      data,
      nonce: nextNonce++,
      gasLimit,
      gasPrice: txGasPrice,
      chainId: 4663,
    });
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`DEPLOY_FAILED:${spec.name}:${tx.hash}`);
    }
    const addr = receipt.contractAddress || expectedAddr;
    const code = await provider.getCode(addr);
    if (!code || code === "0x") {
      throw new Error(`EMPTY_CODE:${spec.name}:${addr}`);
    }
    totalGasUsed += receipt.gasUsed;
    deployed[spec.name] = {
      track: spec.track,
      address: addr,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: (code.length - 2) / 2,
      deployer: PRINCIPAL_1,
    };
  }

  let bindReceipt = null;
  if (includeB) {
    const arbContract = new Contract(deployed.EscrowArbitrator.address, compiled.EscrowArbitrator.abi, signer);
    const bindTx = await arbContract.setTaskOrderbook(deployed.TaskOrderbook.address, {
      nonce: nextNonce++,
      gasLimit: 80_000n,
      gasPrice: txGasPrice,
    });
    const r = await bindTx.wait(1);
    if (!r || r.status !== 1) throw new Error(`BIND_FAILED:${bindTx.hash}`);
    totalGasUsed += r.gasUsed;
    bindReceipt = {
      txHash: r.hash,
      blockNumber: r.blockNumber,
      gasUsed: r.gasUsed.toString(),
    };
  }

  const readBacks = {};
  if (includeA) {
    const bounty = new Contract(deployed.ReplicationBountyMarket.address, compiled.ReplicationBountyMarket.abi, provider);
    const [bOwner, bTreasury, bArb, bOrderbook, bFeeBps] = await Promise.all([
      bounty.owner(),
      bounty.osTreasury(),
      bounty.arbitrator(),
      bounty.orderbook(),
      bounty.OS_FEE_BPS(),
    ]);
    if (bOwner.toLowerCase() !== GOVERNOR.toLowerCase()) throw new Error(`BOUNTY_OWNER_MISMATCH:${bOwner}`);
    if (bTreasury.toLowerCase() !== OS_TREASURY.toLowerCase()) throw new Error(`BOUNTY_TREASURY_MISMATCH:${bTreasury}`);
    readBacks.ReplicationBountyMarket = {
      owner: bOwner,
      osTreasury: bTreasury,
      arbitrator: bArb,
      orderbook: bOrderbook,
      osFeeBps: bFeeBps.toString(),
    };
  }
  if (includeB) {
    const arb = new Contract(deployed.EscrowArbitrator.address, compiled.EscrowArbitrator.abi, provider);
    const ob = new Contract(deployed.TaskOrderbook.address, compiled.TaskOrderbook.abi, provider);
    const x402 = new Contract(deployed.X402SettlementProofDriver.address, compiled.X402SettlementProofDriver.abi, provider);
    const [arbOrderbook, arbOwner, obArb, p1Nonce] = await Promise.all([
      arb.taskOrderbook(),
      arb.owner(),
      ob.arbitrator(),
      x402.payerNonces(PRINCIPAL_1),
    ]);
    if (arbOrderbook.toLowerCase() !== deployed.TaskOrderbook.address.toLowerCase()) {
      throw new Error(`ARB_ORDERBOOK_MISMATCH:${arbOrderbook}`);
    }
    if (arbOwner !== ZeroAddress) throw new Error(`ARB_OWNER_NOT_RENOUNCED:${arbOwner}`);
    if (obArb.toLowerCase() !== deployed.EscrowArbitrator.address.toLowerCase()) {
      throw new Error(`OB_ARBITRATOR_MISMATCH:${obArb}`);
    }
    readBacks.EscrowArbitrator = { taskOrderbook: arbOrderbook, owner: arbOwner };
    readBacks.TaskOrderbook = { arbitrator: obArb };
    readBacks.X402SettlementProofDriver = { payerNoncePrincipal1: p1Nonce.toString() };
  }

  const postBal1 = await provider.getBalance(PRINCIPAL_1);
  const receiptDoc = {
    orderId: "ORDER-0078",
    network: "Robinhood Chain Mainnet",
    chainId: 4663,
    executedAtUtc: new Date().toISOString(),
    track: trackArg,
    deployer: PRINCIPAL_1,
    totalGasUsed: totalGasUsed.toString(),
    preDeployBalanceWei: bal1.toString(),
    postDeployBalanceWei: postBal1.toString(),
    postDeployBalanceEth: formatEther(postBal1),
    contracts: deployed,
    bootstrapBind: bindReceipt,
    readBacks,
  };
  const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0078.json");
  fs.writeFileSync(outPath, JSON.stringify(receiptDoc, null, 2) + "\n");
  console.log(JSON.stringify({ ok: true, receiptPath: outPath, ...receiptDoc }, null, 2));
}

main().catch((err) => {
  console.error("ORDER_0078_DEPLOY_ERROR:", err?.message || err);
  process.exit(1);
});
