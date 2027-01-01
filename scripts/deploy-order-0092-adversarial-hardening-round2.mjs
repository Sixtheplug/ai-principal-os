#!/usr/bin/env node
/**
 * scripts/deploy-order-0092-adversarial-hardening-round2.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0092:
 *   Track A (#613, #614, #615):
 *     - In-place setKernelFactories(FACTORY_V32, LEGACY_FACTORY) on UniswapStockSwapDriverV32,
 *       MorphoYieldDriverV32, LighterHedgeDriverV32 (signed by Principal #1)
 *     - Redeploy Stage0StipendVault & AgentReferralRouter wired to active SubAgentEscrowDriverV2 / X402SettlementProofDriver
 *   Track B (#568-#575, #577, #578, #580, #612):
 *     - ResearchSandboxRegistry, EscrowArbitrator, TaskOrderbook (+ setTaskOrderbook),
 *       ProofCarryingArtifactRegistry, EvolutionaryArchiveRegistry, ReplicationBountyMarket,
 *       CloudLabMilestoneEscrow, SovereignIPRoyaltyVault, ExternalGDPAccountant, SwarmFactory
 *   Track C (#620, #628, #629):
 *     - DriverPackageStore, PrincipalEvolutionGovernor (staged for sovereign governance cutover)
 *
 * Defaults to --dry-run (ZERO gas). Supports --track=A | --track=B | --track=C | --track=APPROVED | --track=ALL.
 * Refuses --execute/--broadcast unless ORDER_0092_APPROVED=1 AND enforces
 * _broadcast-guard.mjs (blocks broadcast under NODE_TEST_CONTEXT / CI).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, Contract, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0092_APPROVED === "1";

const trackArg = args.find((a) => a.startsWith("--track="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["A", "B", "C", "APPROVED", "ALL"].includes(trackArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_TRACK:${trackArg}` }));
  process.exit(2);
}

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0092 requires ORDER_0092_APPROVED=1 before executing any mainnet transaction.",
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
const VALIDATION = c.ERC8004ValidationRegistry.address;
const TEE_VALIDATOR = c.TEEAttestationValidator.address;
const STRATEGY_SEAL = c.StrategySealRegistry.address;
const NOTARIZED_REGISTRY = c.NotarizedRegistry.address;
const STATE_ANCHOR = c.StateAnchor.address;
const AGORA_FEED = c.AgoraFeed.address;
const ESCROW_V2 = c.SubAgentEscrowDriverV2.address;
const X402_V2 = c.X402SettlementProofDriver.address;
const FACTORY_V32 = c.PrincipalAccountFactoryV32.address;
const LEGACY_FACTORY = c.PrincipalAccountFactory?.address || "0xc14Cf8d1d7daA9f7B4F7FfF02DbBd9F003B6EC31";
const SWAP_V32 = c.UniswapStockSwapDriverV32.address;
const MORPHO_V32 = c.MorphoYieldDriverV32.address;
const LIGHTER_V32 = c.LighterHedgeDriverV32.address;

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
    "Stage0StipendVault",
    "AgentReferralRouter",
    "ResearchSandboxRegistry",
    "EscrowArbitrator",
    "TaskOrderbook",
    "ProofCarryingArtifactRegistry",
    "EvolutionaryArchiveRegistry",
    "ReplicationBountyMarket",
    "CloudLabMilestoneEscrow",
    "SovereignIPRoyaltyVault",
    "ExternalGDPAccountant",
    "SwarmFactory",
    "DriverPackageStore",
    "PrincipalEvolutionGovernor",
  ]);
  const provider = new JsonRpcProvider(RPC_URL, 4663, { staticNetwork: true });

  const [bal1, balDep, nonce1, nonceDep, feeData] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getTransactionCount(DEPLOYER),
    provider.getFeeData(),
  ]);
  const gasPrice = feeData.gasPrice || 100_000_000n;

  const includeA = trackArg === "A" || trackArg === "APPROVED" || trackArg === "ALL";
  const includeB = trackArg === "B" || trackArg === "APPROVED" || trackArg === "ALL";
  const includeDriverPackageStore = trackArg === "C" || trackArg === "APPROVED" || trackArg === "ALL";
  const includeGovernor = trackArg === "C" || trackArg === "ALL";

  let simNonce1 = nonce1;
  if (includeA) {
    simNonce1 += 3; // 3x setKernelFactories config txs
    simNonce1 += 2; // Stage0StipendVault + AgentReferralRouter
  }
  const predictedArb = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.EscrowArbitrator.address;
  const predictedOrderbook = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.TaskOrderbook.address;
  if (includeB) simNonce1++; // EscrowArbitrator.setTaskOrderbook bootstrap tx
  const predictedSandbox = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.ResearchSandboxRegistry.address;
  const predictedProofRegistry = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce1++ }) : c.ProofCarryingArtifactRegistry.address;

  const configOps = [];
  const specs = [];

  if (includeA) {
    const setFactoriesIface = new Interface(["function setKernelFactories(address primary_, address fallback_)"]);
    const calldata = setFactoriesIface.encodeFunctionData("setKernelFactories", [FACTORY_V32, LEGACY_FACTORY]);
    configOps.push(
      { track: "A", name: "UniswapStockSwapDriverV32.setKernelFactories", to: SWAP_V32, data: calldata },
      { track: "A", name: "MorphoYieldDriverV32.setKernelFactories", to: MORPHO_V32, data: calldata },
      { track: "A", name: "LighterHedgeDriverV32.setKernelFactories", to: LIGHTER_V32, data: calldata }
    );
    specs.push(
      { track: "A", name: "Stage0StipendVault", args: [ESCROW_V2, ESCROW_V2, GOVERNOR] },
      { track: "A", name: "AgentReferralRouter", args: [USDG, ESCROW_V2, X402_V2, 1000n, 7776000n] }
    );
  }

  if (includeB) {
    specs.push(
      { track: "B", name: "EscrowArbitrator", args: [USDG, OS_TREASURY, 10_000_000n, 1000n, 2n, 3600n], bootstrapSetTaskOrderbook: predictedOrderbook },
      { track: "B", name: "TaskOrderbook", args: [USDG, OS_TREASURY, predictedArb] },
      { track: "B", name: "ResearchSandboxRegistry", args: [IDENTITY, TEE_VALIDATOR, STRATEGY_SEAL, NOTARIZED_REGISTRY, STATE_ANCHOR, USDG, GOVERNOR, FROZEN_SCORER_HASH] },
      { track: "B", name: "ProofCarryingArtifactRegistry", args: [IDENTITY, predictedSandbox, STATE_ANCHOR, AGORA_FEED, GOVERNOR] },
      { track: "B", name: "EvolutionaryArchiveRegistry", args: [predictedProofRegistry, predictedSandbox, IDENTITY, GOVERNOR] },
      { track: "B", name: "ReplicationBountyMarket", args: [USDG, OS_TREASURY, predictedArb, predictedOrderbook, predictedSandbox, IDENTITY, TEE_VALIDATOR, GOVERNOR] },
      { track: "B", name: "CloudLabMilestoneEscrow", args: [USDG, OS_TREASURY, ESCROW_V2, predictedArb, GOVERNOR] },
      { track: "B", name: "SovereignIPRoyaltyVault", args: [USDG, OS_TREASURY, predictedProofRegistry, GOVERNOR] },
      { track: "B", name: "ExternalGDPAccountant", args: [X402_V2, ESCROW_V2, IDENTITY, GOVERNOR] },
      { track: "B", name: "SwarmFactory", args: [IDENTITY, USDG, OS_TREASURY] }
    );
  }

  if (includeDriverPackageStore) {
    specs.push(
      { track: "C", name: "DriverPackageStore", args: [GOVERNOR, VALIDATION, NOTARIZED_REGISTRY, TEE_VALIDATOR, 10_000_000n, 86400n] }
    );
  }
  if (includeGovernor) {
    specs.push(
      { track: "C", name: "PrincipalEvolutionGovernor", args: [PRINCIPAL_1, FACTORY_V32, NOTARIZED_REGISTRY, TEE_VALIDATOR, IDENTITY, OS_TREASURY, 259200n, 1n, 3n, 1n] }
    );
  }

  const estimates = [];
  const trackTotals = { A: 0n, B: 0n, C: 0n };

  for (const op of configOps) {
    let gasEst = 45_000n;
    try {
      gasEst = await provider.estimateGas({ from: PRINCIPAL_1, to: op.to, data: op.data });
    } catch {
      gasEst = 45_000n;
    }
    const gasWithBuf = (gasEst * 120n) / 100n;
    const costWei = gasWithBuf * gasPrice;
    trackTotals[op.track] += costWei;
    estimates.push({
      track: op.track,
      name: op.name,
      runtimeBytes: 0,
      estimatedGas: gasEst.toString(),
      bufferedGas: gasWithBuf.toString(),
      estimatedCostWei: costWei.toString(),
      estimatedCostEth: formatEther(costWei),
    });
  }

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
  for (const op of configOps) {
    const tx = await wallet.sendTransaction({ to: op.to, data: op.data });
    const receipt = await tx.wait();
    deployed[op.name] = {
      track: op.track,
      to: op.to,
      txHash: receipt.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
    };
  }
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
