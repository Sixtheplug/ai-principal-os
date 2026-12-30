#!/usr/bin/env node
/**
 * scripts/deploy-order-0076-vericoding-cloudlab-ip.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0076 (#286-#290, #308-#311):
 *   1. ProofCarryingArtifactRegistry (#287, #308, #310)
 *   2. EvolutionaryArchiveRegistry (#290, #310)
 *   3. ReplicationBountyMarket (#288, #311)
 *   4. CloudLabMilestoneEscrow (#289, #311)
 *   5. SovereignIPRoyaltyVault (#286, #309)
 *
 * Defaults to --dry-run (ZERO gas). Refuses --execute/--broadcast unless ORDER_0076_APPROVED=1
 * AND enforces _broadcast-guard.mjs (blocks broadcast under NODE_TEST_CONTEXT / CI).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url, { historical: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0076_APPROVED === "1";

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0076 requires ORDER_0076_APPROVED=1 before executing any mainnet transaction.",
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

async function main() {
  const compiled = compileAll();
  const provider = new JsonRpcProvider(RPC_URL, 4663);
  try {
    const [bal1, balDep, nonce1, nonceDep, feeData] = await Promise.all([
      provider.getBalance(PRINCIPAL_1),
      provider.getBalance(DEPLOYER),
      provider.getTransactionCount(PRINCIPAL_1),
      provider.getTransactionCount(DEPLOYER),
      provider.getFeeData(),
    ]);
    const gasPrice = feeData.gasPrice || 100_000_000n;

    // Predict ProofCarryingArtifactRegistry address (deployed first by Principal #1 at nonce1)
    const predictedProofReg = getCreateAddress({ from: PRINCIPAL_1, nonce: nonce1 });

    const planSpecs = [
      {
        name: "ProofCarryingArtifactRegistry",
        args: [
          c.ERC8004IdentityRegistry.address,
          c.ResearchSandboxRegistry.address,
          c.StateAnchor.address,
          c.AgoraFeed.address,
          GOVERNOR,
        ],
      },
      {
        name: "EvolutionaryArchiveRegistry",
        args: [
          predictedProofReg,
          c.ResearchSandboxRegistry.address,
          c.ERC8004IdentityRegistry.address,
          GOVERNOR,
        ],
      },
      {
        name: "ReplicationBountyMarket",
        args: [
          USDG,
          c.OSTreasuryRouter.address,
          c.EscrowArbitrator.address,
          c.TaskOrderbook.address,
          c.ResearchSandboxRegistry.address,
          GOVERNOR,
        ],
      },
      {
        name: "CloudLabMilestoneEscrow",
        args: [
          USDG,
          c.OSTreasuryRouter.address,
          c.SubAgentEscrowDriverV2.address,
          c.EscrowArbitrator.address,
          GOVERNOR,
        ],
      },
      {
        name: "SovereignIPRoyaltyVault",
        args: [
          USDG,
          c.OSTreasuryRouter.address,
          predictedProofReg,
          GOVERNOR,
        ],
      },
    ];

    const estimates = [];
    let totalGas = 0n;
    for (let i = 0; i < planSpecs.length; i++) {
      const spec = planSpecs[i];
      const art = compiled[spec.name];
      if (!art) throw new Error(`Missing compiled artifact for ${spec.name}`);
      const iface = new Interface(art.abi);
      const rawBytecode = art.bytecode.startsWith("0x") ? art.bytecode : "0x" + art.bytecode;
      const deployData = rawBytecode + iface.encodeDeploy(spec.args).slice(2);
      const gas = await provider.estimateGas({ from: PRINCIPAL_1, data: deployData });
      totalGas += gas;
      const depBytes = (art.deployedBytecode.startsWith("0x") ? art.deployedBytecode.length - 2 : art.deployedBytecode.length) / 2;
      estimates.push({
        name: spec.name,
        predictedAddress: getCreateAddress({ from: PRINCIPAL_1, nonce: nonce1 + i }),
        runtimeBytes: depBytes,
        estimatedGas: gas.toString(),
        estimatedCostEth: formatEther(gas * gasPrice),
      });
    }

    const totalCostWei = totalGas * gasPrice;
    const combinedBal = bal1 + balDep;
    const summary = {
      ok: true,
      mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
      chainId: 4663,
      gasPriceWei: gasPrice.toString(),
      balances: {
        principal1Eth: formatEther(bal1),
        deployerEth: formatEther(balDep),
        combinedEth: formatEther(combinedBal),
      },
      totalEstimatedGas: totalGas.toString(),
      totalEstimatedCostEth: formatEther(totalCostWei),
      fitsInPrincipal1: bal1 >= totalCostWei,
      fitsInCombined: combinedBal >= totalCostWei,
      topUpRecommendedEth: bal1 >= totalCostWei ? "0" : formatEther(totalCostWei + 50_000_000_000_000n - bal1),
      contracts: estimates,
    };

    if (!wantsExecute) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const pk = process.env.PRINCIPAL_1_PRIVATE_KEY || process.env.PRIVATE_KEY;
    if (!pk) throw new Error("Missing PRINCIPAL_1_PRIVATE_KEY for --execute");
    const wallet = new Wallet(pk, provider);
    if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
      throw new Error(`Signer mismatch: expected ${PRINCIPAL_1}, got ${wallet.address}`);
    }

    const deployed = {};
    for (let i = 0; i < planSpecs.length; i++) {
      const spec = planSpecs[i];
      const art = compiled[spec.name];
      const iface = new Interface(art.abi);
      const rawBytecode = art.bytecode.startsWith("0x") ? art.bytecode : "0x" + art.bytecode;
      const deployData = rawBytecode + iface.encodeDeploy(spec.args).slice(2);
      const tx = await wallet.sendTransaction({ data: deployData });
      const receipt = await tx.wait();
      const code = await provider.getCode(receipt.contractAddress);
      deployed[spec.name] = {
        address: receipt.contractAddress,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        gasUsed: receipt.gasUsed.toString(),
        deployedBytes: (code.length - 2) / 2,
      };
    }

    console.log(JSON.stringify({ ok: true, mode: "EXECUTED", deployed }, null, 2));
  } finally {
    provider.destroy();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
