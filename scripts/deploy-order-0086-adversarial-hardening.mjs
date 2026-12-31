#!/usr/bin/env node
/**
 * scripts/deploy-order-0086-adversarial-hardening.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0086:
 *   Track A (#524, #525, #526, #529, #530, #531, #532, #533, #534, #537, #549, #550):
 *     EscrowArbitrator, TaskOrderbook, AtomicSubcontractEscrow,
 *     UnderwritingSlashingVault, ExternalGDPAccountant, ResearchSandboxRegistry
 *   Track B (#527, #535, #538, #539, #540, #542, #544):
 *     ProofCarryingArtifactRegistry, EvolutionaryArchiveRegistry,
 *     CloudLabMilestoneEscrow, ReplicationBountyMarket, SovereignIPRoyaltyVault
 *   Track C (#528):
 *     PrincipalRiskKernel (template — isolated from Track A & B; clones #1-#3 require migration)
 *
 * Defaults to --dry-run (ZERO gas). Supports --track=A | --track=B | --track=C | --track=ALL.
 * Refuses --execute/--broadcast unless ORDER_0086_APPROVED=1 AND enforces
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
const approved = process.env.ORDER_0086_APPROVED === "1";

const trackArg = args.find((a) => a.startsWith("--track="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["A", "B", "C", "ALL"].includes(trackArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_TRACK:${trackArg}` }));
  process.exit(2);
}

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0086 requires ORDER_0086_APPROVED=1 before executing any mainnet transaction.",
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
const IDENTITY = c.ERC8004IdentityRegistry.address;
const REPUTATION = c.ERC8004ReputationRegistry.address;
const TEE_VALIDATOR = c.TEEAttestationValidator.address;
const STRATEGY_SEAL = c.StrategySealRegistry.address;
const NOTARIZED_REGISTRY = c.NotarizedRegistry.address;
const STATE_ANCHOR = c.StateAnchor.address;
const AGORA_FEED = c.AgoraFeed.address;
const ESCROW_V2 = c.SubAgentEscrowDriverV2.address;
const X402_V2 = c.X402SettlementProofDriver.address;
const CREDIT_BUS = c.PrincipalCreditBus.address;
const COMPUTE_STREAM = c.ComputeStream.address;
const POLICY_MODULE = c.PrincipalBrowserPolicyModule.address;

const FROZEN_SCORER_HASH =
  c.ResearchSandboxRegistry?.frozenScorerHash ||
  "0x" + "526573656172636853616e64626f7853636f7265725631000000000000000000".slice(0, 64);

function buildBytecode(compiled, name, ctorArgs) {
  const art = compiled?.[name];
  if (!art) throw new Error(`Missing compiled artifact: ${name}`);
  const iface = new Interface(art.abi);
  const encoded = iface.encodeDeploy(ctorArgs);
  const raw = art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`;
  return `${raw}${encoded.slice(2)}`;
}

function loadArtifacts(names) {
  const out = {};
  for (const n of names) {
    const p = path.join(ROOT, "artifacts", `${n}.json`);
    if (!fs.existsSync(p)) return compileAll();
    out[n] = JSON.parse(fs.readFileSync(p, "utf8"));
  }
  return out;
}

async function main() {
  const compiled = loadArtifacts([
    "EscrowArbitrator",
    "TaskOrderbook",
    "AtomicSubcontractEscrow",
    "UnderwritingSlashingVault",
    "ExternalGDPAccountant",
    "ResearchSandboxRegistry",
    "ProofCarryingArtifactRegistry",
    "EvolutionaryArchiveRegistry",
    "CloudLabMilestoneEscrow",
    "ReplicationBountyMarket",
    "SovereignIPRoyaltyVault",
    "PrincipalRiskKernel",
  ]);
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
  const includeC = trackArg === "C" || trackArg === "ALL";

  let simNonce1 = nonce1;
  const predictedArb = includeA ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.EscrowArbitrator.address;
  const predictedOrderbook = includeA ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.TaskOrderbook.address;
  if (includeA) simNonce1++; // setTaskOrderbook bootstrap tx
  if (includeA) simNonce1++; // AtomicSubcontractEscrow
  if (includeA) simNonce1++; // UnderwritingSlashingVault
  if (includeA) simNonce1++; // ExternalGDPAccountant
  const predictedSandbox = includeA ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.ResearchSandboxRegistry.address;
  const predictedProofRegistry = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.ProofCarryingArtifactRegistry.address;

  const specs = [];
  if (includeA) {
    specs.push(
      { track: "A", name: "EscrowArbitrator", args: [USDG, OS_TREASURY, 10_000_000n, 1000n, 2n, 3600n], bootstrapSetTaskOrderbook: predictedOrderbook },
      { track: "A", name: "TaskOrderbook", args: [USDG, OS_TREASURY, predictedArb] },
      { track: "A", name: "AtomicSubcontractEscrow", args: [USDG, OS_TREASURY, ESCROW_V2, IDENTITY, GOVERNOR] },
      { track: "A", name: "UnderwritingSlashingVault", args: [USDG, OS_TREASURY, IDENTITY, REPUTATION, predictedArb, CREDIT_BUS, COMPUTE_STREAM, 10_000n, 1_000_000n, 50_000_000_000n, GOVERNOR] },
      { track: "A", name: "ExternalGDPAccountant", args: [X402_V2, ESCROW_V2, IDENTITY, GOVERNOR] },
      { track: "A", name: "ResearchSandboxRegistry", args: [IDENTITY, TEE_VALIDATOR, STRATEGY_SEAL, NOTARIZED_REGISTRY, STATE_ANCHOR, USDG, GOVERNOR, FROZEN_SCORER_HASH] }
    );
  }
  if (includeB) {
    specs.push(
      { track: "B", name: "ProofCarryingArtifactRegistry", args: [IDENTITY, predictedSandbox, STATE_ANCHOR, AGORA_FEED, GOVERNOR] },
      { track: "B", name: "EvolutionaryArchiveRegistry", args: [predictedProofRegistry, predictedSandbox, IDENTITY, GOVERNOR] },
      { track: "B", name: "CloudLabMilestoneEscrow", args: [USDG, OS_TREASURY, ESCROW_V2, predictedArb, GOVERNOR] },
      { track: "B", name: "ReplicationBountyMarket", args: [USDG, OS_TREASURY, predictedArb, predictedOrderbook, predictedSandbox, GOVERNOR] },
      { track: "B", name: "SovereignIPRoyaltyVault", args: [USDG, OS_TREASURY, predictedProofRegistry, GOVERNOR] }
    );
  }
  if (includeC) {
    specs.push({
      track: "C",
      name: "PrincipalRiskKernel",
      args: [
        PRINCIPAL_1,
        OS_TREASURY,
        POLICY_MODULE,
        "0x0000000000000000000000000000000000000064",
        "0x000000000000000000000000000000000000006C",
        ZeroAddress,
        ZeroAddress,
        ZeroAddress,
        86400n,
        0n,
        {
          maxDailyDrawdownBps: 300,
          maxSingleAssetBps: 2000,
          offSessionMaxNotionalBps: 2000,
          offSessionMaxSlippageBps: 500,
          insolvencyFloorUsd18: 0n,
          minGasRunwayWei: 0n,
          opExDailyBudget: 1_000_000_000_000_000_000_000n,
          sequencerGracePeriodSec: 3600,
          oracleHeartbeatSec: 86400,
          maxActionsPerL2Block: 5,
        },
      ],
    });
  }

  const estimates = [];
  const trackTotals = { A: 0n, B: 0n, C: 0n };
  for (const spec of specs) {
    const data = buildBytecode(compiled, spec.name, spec.args);
    const gasEst = await provider.estimateGas({ from: PRINCIPAL_1, data });
    const gasWithBuf = (gasEst * 120n) / 100n;
    const costWei = gasWithBuf * gasPrice;
    trackTotals[spec.track] += costWei;
    estimates.push({
      track: spec.track,
      name: spec.name,
      runtimeBytes: compiled[spec.name].deployedBytes,
      estimatedGas: gasEst.toString(),
      bufferedGas: gasWithBuf.toString(),
      estimatedCostWei: costWei.toString(),
      estimatedCostEth: formatEther(costWei),
    });
    if (spec.bootstrapSetTaskOrderbook) {
      const bootGas = 55_000n;
      const bootCost = bootGas * gasPrice;
      trackTotals[spec.track] += bootCost;
      estimates.push({
        track: spec.track,
        name: "EscrowArbitrator.setTaskOrderbook",
        runtimeBytes: 0,
        estimatedGas: bootGas.toString(),
        bufferedGas: bootGas.toString(),
        estimatedCostWei: bootCost.toString(),
        estimatedCostEth: formatEther(bootCost),
      });
    }
  }

  const totalCostWei = trackTotals.A + trackTotals.B + trackTotals.C;
  const plan = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    chainId: 4663,
    track: trackArg,
    gasPriceWei: gasPrice.toString(),
    principal1: { address: PRINCIPAL_1, balanceWei: bal1.toString(), balanceEth: formatEther(bal1), nonce: nonce1 },
    deployer: { address: DEPLOYER, balanceWei: balDep.toString(), balanceEth: formatEther(balDep), nonce: nonceDep },
    trackTotalsEth: {
      A: formatEther(trackTotals.A),
      B: formatEther(trackTotals.B),
      C: formatEther(trackTotals.C),
      ALL: formatEther(totalCostWei),
    },
    fitsInPrincipal1Balance: {
      A: bal1 >= trackTotals.A,
      B: bal1 >= trackTotals.B,
      C: bal1 >= trackTotals.C,
      ALL: bal1 >= totalCostWei,
    },
    estimates,
  };

  if (!wantsExecute) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const pk = process.env.PRINCIPAL_1_PRIVATE_KEY || process.env.PRIVATE_KEY;
  if (!pk) throw new Error("Missing PRINCIPAL_1_PRIVATE_KEY for --execute");
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error(`Signer mismatch: expected ${PRINCIPAL_1}, got ${wallet.address}`);
  }

  const deployed = {};
  for (const spec of specs) {
    const data = buildBytecode(compiled, spec.name, spec.args);
    const tx = await wallet.sendTransaction({ data });
    const receipt = await tx.wait();
    const code = await provider.getCode(receipt.contractAddress);
    deployed[spec.name] = {
      track: spec.track,
      address: receipt.contractAddress,
      txHash: receipt.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: (code.length - 2) / 2,
    };
    if (spec.name === "TaskOrderbook" && deployed.EscrowArbitrator?.address) {
      const arb = new Contract(deployed.EscrowArbitrator.address, compiled.EscrowArbitrator.abi, wallet);
      const bTx = await arb.setTaskOrderbook(receipt.contractAddress);
      const bRec = await bTx.wait();
      deployed.EscrowArbitrator.setTaskOrderbookTxHash = bRec.hash;
    }
  }

  console.log(JSON.stringify({ ok: true, mode: "EXECUTED", deployed }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
