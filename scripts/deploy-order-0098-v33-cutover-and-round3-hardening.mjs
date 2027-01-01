#!/usr/bin/env node
/**
 * scripts/deploy-order-0098-v33-cutover-and-round3-hardening.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0098:
 *   Track A (#666, #669, #667, #668):
 *     - EscrowArbitrator (MIN_JURORS=2 + minQuorumStake in USDG6)
 *     - TaskOrderbook (paired to new EscrowArbitrator)
 *     - DriverPackageStore (constructor-wired USDG + OSTreasuryRouter + neutral arbitrator + contested slash lock)
 *     - SwarmFactory (SwarmTreasury activeMemberCount + active-only recount + effectiveQuorum clamp)
 *   Track B — Option 1 Unified v3.3 Cutover (#695, #696, #395, #398, #429, #563, #620, #628, #662):
 *     - PrincipalEvolutionGovernor v3.3 (#695 lastVerifiedNavAt + MAX_STALE_NAV_AGE_SEC = 7 days)
 *     - Principals #1-#10 migration estimate onto 0xe095...3F86
 *   Option 2 — Fast v3.2 Fallback (--track=OPTION2_V32_FALLBACK):
 *     - Rewire UnderwritingSlashingVault + ExternalGDPAccountant to canonical 0xa9de...1EA5 & 0xF5cF...016b
 *   Optional #670 Seed (--seed-stipend-eth=0.00015):
 *     - Fund Stage0StipendVault (0x7E0a...4066)
 *
 * Defaults to --dry-run (ZERO gas). Refuses --execute/--broadcast unless ORDER_0098_APPROVED=1
 * and enforces _broadcast-guard.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, Contract, formatEther, parseEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url, { historical: false });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0098_APPROVED === "1";

const trackArg = args.find((a) => a.startsWith("--track="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["A", "B", "OPTION2_V32_FALLBACK", "ALL"].includes(trackArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_TRACK:${trackArg}` }));
  process.exit(2);
}

const seedArg = args.find((a) => a.startsWith("--seed-stipend-eth="))?.split("=")[1] || "0.00015";
const seedStipendWei = parseEther(seedArg);

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0098 requires ORDER_0098_APPROVED=1 before executing any mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);
const o96 = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0096.json"), "utf8")
).deployed;
const c = active.contracts || {};
const RPC_URL = process.env.ROBINHOOD_RPC_URL || active.rpcUrl || "https://rpc.mainnet.chain.robinhood.com";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";
const USDG = active.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const OS_TREASURY = c.OSTreasuryRouter.address;
const NOTARIZED_REGISTRY = c.NotarizedRegistry.address;
const TEE_VALIDATOR = c.TEEAttestationValidator.address;
const VALIDATION = c.ERC8004ValidationRegistry.address;
const REPUTATION = c.ERC8004ReputationRegistry.address;
const CREDIT_BUS = c.PrincipalCreditBus.address;
const COMPUTE_STREAM = c.ComputeStream.address;
const ESCROW_V2 = c.SubAgentEscrowDriverV2.address;
const X402_V2 = c.X402SettlementProofDriver.address;
const STIPEND_VAULT = c.Stage0StipendVault.address;

const LEGACY_ID = c.ERC8004IdentityRegistry.address;
const LEGACY_GOV = c.PrincipalEvolutionGovernor.address;
const V33_ID = o96.ERC8004IdentityRegistry.address;
const V33_FACTORY = o96.PrincipalAccountFactoryV32.address;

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
    "DriverPackageStore",
    "SwarmFactory",
    "PrincipalEvolutionGovernor",
    "UnderwritingSlashingVault",
    "ExternalGDPAccountant",
  ]);
  const provider = new JsonRpcProvider(RPC_URL, 4663, { staticNetwork: true });
  const [bal1, balDep, nonce1, feeData] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getFeeData(),
  ]);
  const gasPrice = feeData.gasPrice || 20_020_000n;

  let simNonce = nonce1;
  const predictedArb = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedTask = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedDps = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedSwarm = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedGovV33 = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });

  const idForTrackA = trackArg === "OPTION2_V32_FALLBACK" ? LEGACY_ID : V33_ID;
  const govForTrackA = trackArg === "OPTION2_V32_FALLBACK" ? LEGACY_GOV : predictedGovV33;

  const trackASpecs = [
    {
      track: "A",
      name: "EscrowArbitrator",
      args: [USDG, OS_TREASURY, 10_000_000n, 1000n, 20_000_000n, 86400n],
      postCalls: [{ gas: 55_000n, label: "EscrowArbitrator.setTaskOrderbook" }],
    },
    {
      track: "A",
      name: "TaskOrderbook",
      args: [USDG, OS_TREASURY, predictedArb],
    },
    {
      track: "A",
      name: "DriverPackageStore",
      args: [govForTrackA, VALIDATION, NOTARIZED_REGISTRY, TEE_VALIDATOR, USDG, OS_TREASURY, predictedArb, 10_000_000n, 86400n],
    },
    {
      track: "A",
      name: "SwarmFactory",
      args: [idForTrackA, USDG, OS_TREASURY],
    },
  ];

  const trackBSpecs = [
    {
      track: "B_OPTION1",
      name: "PrincipalEvolutionGovernor",
      args: [PRINCIPAL_1, V33_FACTORY, NOTARIZED_REGISTRY, TEE_VALIDATOR, V33_ID, OS_TREASURY, 259200n, 1n, 3n, 1n],
      postCalls: [
        { gas: 55_000n, label: "PrincipalEvolutionGovernor.setGraduationTargets" },
        { gas: 900_000n, label: "Principals #1-#10 migration -> 0xe095...3F86" },
      ],
    },
  ];

  const option2Specs = [
    {
      track: "OPTION2_V32_FALLBACK",
      name: "UnderwritingSlashingVault",
      args: [USDG, OS_TREASURY, LEGACY_ID, REPUTATION, predictedArb, CREDIT_BUS, COMPUTE_STREAM, 10_000n, 1_000_000n, 50_000_000_000n, LEGACY_GOV],
    },
    {
      track: "OPTION2_V32_FALLBACK",
      name: "ExternalGDPAccountant",
      args: [X402_V2, ESCROW_V2, LEGACY_ID, LEGACY_GOV],
    },
  ];

  const estimates = [];
  const totalsWei = { A: 0n, B_OPTION1: 0n, OPTION2_V32_FALLBACK: 0n, SEED_670: seedStipendWei + 21_000n * gasPrice };

  for (const spec of [...trackASpecs, ...trackBSpecs, ...option2Specs]) {
    const data = buildBytecode(compiled, spec.name, spec.args);
    const gasEst = await provider.estimateGas({ from: PRINCIPAL_1, data });
    const buffered = (gasEst * 120n) / 100n;
    const costWei = buffered * gasPrice;
    totalsWei[spec.track] += costWei;
    estimates.push({
      track: spec.track,
      name: spec.name,
      runtimeBytes: compiled[spec.name].deployedBytes,
      estimatedGas: gasEst.toString(),
      bufferedGas: buffered.toString(),
      estimatedCostWei: costWei.toString(),
      estimatedCostEth: formatEther(costWei),
    });
    for (const pc of spec.postCalls || []) {
      const pcCost = pc.gas * gasPrice;
      totalsWei[spec.track] += pcCost;
      estimates.push({
        track: spec.track,
        name: pc.label,
        runtimeBytes: 0,
        estimatedGas: pc.gas.toString(),
        bufferedGas: pc.gas.toString(),
        estimatedCostWei: pcCost.toString(),
        estimatedCostEth: formatEther(pcCost),
      });
    }
  }

  const allOption1Wei = totalsWei.A + totalsWei.B_OPTION1;
  const allOption1PlusSeedWei = allOption1Wei + totalsWei.SEED_670;
  const option2PlusAWei = totalsWei.A + totalsWei.OPTION2_V32_FALLBACK;

  const plan = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    chainId: 4663,
    track: trackArg,
    gasPriceWei: gasPrice.toString(),
    principal1: { address: PRINCIPAL_1, balanceWei: bal1.toString(), balanceEth: formatEther(bal1), nonce: nonce1 },
    deployer: { address: DEPLOYER, balanceWei: balDep.toString(), balanceEth: formatEther(balDep) },
    totalsEth: {
      trackA: formatEther(totalsWei.A),
      trackB_option1: formatEther(totalsWei.B_OPTION1),
      option1_A_plus_B: formatEther(allOption1Wei),
      option1_A_plus_B_plus_seed670: formatEther(allOption1PlusSeedWei),
      option2_v32_fallback_only: formatEther(totalsWei.OPTION2_V32_FALLBACK),
      option2_plus_trackA: formatEther(option2PlusAWei),
      seed670_eth: formatEther(totalsWei.SEED_670),
    },
    fitsInPrincipal1Balance: {
      trackA: bal1 >= totalsWei.A,
      option1_A_plus_B: bal1 >= allOption1Wei,
      option1_A_plus_B_plus_seed670: bal1 >= allOption1PlusSeedWei,
      option2_v32_fallback_only: bal1 >= totalsWei.OPTION2_V32_FALLBACK,
      option2_plus_trackA: bal1 >= option2PlusAWei,
    },
    shortfallEth: {
      trackA: bal1 >= totalsWei.A ? "0" : formatEther(totalsWei.A - bal1),
      option1_A_plus_B: bal1 >= allOption1Wei ? "0" : formatEther(allOption1Wei - bal1),
      option1_A_plus_B_plus_seed670: bal1 >= allOption1PlusSeedWei ? "0" : formatEther(allOption1PlusSeedWei - bal1),
      option2_v32_fallback_only: bal1 >= totalsWei.OPTION2_V32_FALLBACK ? "0" : formatEther(totalsWei.OPTION2_V32_FALLBACK - bal1),
      option2_plus_trackA: bal1 >= option2PlusAWei ? "0" : formatEther(option2PlusAWei - bal1),
    },
    estimates,
  };

  if (!wantsExecute) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  throw new Error("ORDER-0098 execution requires explicit operator approval.");
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
