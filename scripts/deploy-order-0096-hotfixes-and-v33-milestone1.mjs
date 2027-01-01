#!/usr/bin/env node
/**
 * scripts/deploy-order-0096-hotfixes-and-v33-milestone1.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0096:
 *   Track A (#663 HIGH, #664 LOW):
 *     - UnderwritingSlashingVault wired to active EscrowArbitrator (0xC275D73873C7487A33172a7418cf5F8854BAc1b8)
 *     - ExternalGDPAccountant with #664 cross-principal affiliate _isInternalFlow fix
 *   Track B (v3.3 Milestone 1 — #395, #398, #563, #429, #620, #628, #662):
 *     - ERC8004IdentityRegistry v3.3 (#429 24h timelocked sovereign key rotation)
 *     - PrincipalAccountFactoryV32 (#398/#563 rebindPrincipalKernel, wired to PrincipalRiskKernelV321 0x8097...5070)
 *     - PrincipalEvolutionGovernor v3.3 (#395 quorum=1, #620, #628, #662 DriverPackageStore 0x8d5e...C21C, CrisisCoordinatorLease)
 *
 * Defaults to --dry-run (ZERO gas). Supports --track=A | --track=B | --track=ALL.
 * Refuses --execute/--broadcast unless ORDER_0096_APPROVED=1 AND enforces
 * _broadcast-guard.mjs (blocks broadcast under NODE_TEST_CONTEXT / CI).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, Contract, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url, { historical: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0096_APPROVED === "1";

const trackArg = args.find((a) => a.startsWith("--track="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["A", "B", "ALL"].includes(trackArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_TRACK:${trackArg}` }));
  process.exit(2);
}

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0096 requires ORDER_0096_APPROVED=1 before executing any mainnet transaction.",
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
const NOTARIZED_REGISTRY = c.NotarizedRegistry.address;
const ESCROW_V2 = c.SubAgentEscrowDriverV2.address;
const X402_V2 = c.X402SettlementProofDriver.address;
const ESCROW_ARB = c.EscrowArbitrator.address;
const CREDIT_BUS = c.PrincipalCreditBus.address;
const COMPUTE_STREAM = c.ComputeStream.address;
const DRIVER_PACKAGE_STORE = c.DriverPackageStore.address;
const KERNEL_V321 = c.PrincipalRiskKernelV321.address;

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
    "UnderwritingSlashingVault",
    "ExternalGDPAccountant",
    "ERC8004IdentityRegistry",
    "PrincipalAccountFactory",
    "PrincipalEvolutionGovernor",
  ]);
  const provider = new JsonRpcProvider(RPC_URL, 4663, { staticNetwork: true });
  const [bal1, balDep, nonce1, feeData] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getFeeData(),
  ]);
  const gasPrice = feeData.gasPrice || 20_026_000n;

  const includeA = trackArg === "A" || trackArg === "ALL";
  const includeB = trackArg === "B" || trackArg === "ALL";

  let simNonce = nonce1;
  if (includeA) simNonce += 2;
  const predictedId = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ }) : IDENTITY;
  const predictedFactory = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ }) : c.PrincipalAccountFactoryV32.address;
  const predictedGov = includeB ? getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ }) : GOVERNOR;

  const specs = [];
  if (includeA) {
    specs.push(
      {
        track: "A",
        name: "UnderwritingSlashingVault",
        args: [
          USDG,
          OS_TREASURY,
          predictedId,
          REPUTATION,
          ESCROW_ARB,
          CREDIT_BUS,
          COMPUTE_STREAM,
          10_000n,
          1_000_000n,
          50_000_000_000n,
          predictedGov,
        ],
      },
      {
        track: "A",
        name: "ExternalGDPAccountant",
        args: [X402_V2, ESCROW_V2, predictedId, predictedGov],
      }
    );
  }
  if (includeB) {
    specs.push(
      {
        track: "B",
        name: "ERC8004IdentityRegistry",
        args: [PRINCIPAL_1],
        bootstrapIdentitySetup: { factory: predictedFactory, governor: predictedGov },
      },
      {
        track: "B",
        name: "PrincipalAccountFactory",
        args: [predictedId, KERNEL_V321],
        label: "PrincipalAccountFactoryV32",
      },
      {
        track: "B",
        name: "PrincipalEvolutionGovernor",
        args: [PRINCIPAL_1, predictedFactory, NOTARIZED_REGISTRY, TEE_VALIDATOR, predictedId, OS_TREASURY, 259200n, 1n, 3n, 1n],
        bootstrapSetGraduationTargets: [VALIDATION, DRIVER_PACKAGE_STORE],
      }
    );
  }

  const estimates = [];
  const trackTotals = { A: 0n, B: 0n };
  for (const spec of specs) {
    const data = buildBytecode(compiled, spec.name, spec.args);
    const gasEst = await provider.estimateGas({ from: PRINCIPAL_1, data });
    const buffered = (gasEst * 120n) / 100n;
    const costWei = buffered * gasPrice;
    trackTotals[spec.track] += costWei;
    estimates.push({
      track: spec.track,
      name: spec.label || spec.name,
      runtimeBytes: compiled[spec.name].deployedBytes,
      estimatedGas: gasEst.toString(),
      bufferedGas: buffered.toString(),
      estimatedCostWei: costWei.toString(),
      estimatedCostEth: formatEther(costWei),
    });
    if (spec.bootstrapIdentitySetup) {
      const idGas = 75_000n;
      const idCost = idGas * gasPrice;
      trackTotals[spec.track] += idCost;
      estimates.push({
        track: spec.track,
        name: "ERC8004IdentityRegistry.setAccountFactory+transferOwnership",
        runtimeBytes: 0,
        estimatedGas: idGas.toString(),
        bufferedGas: idGas.toString(),
        estimatedCostWei: idCost.toString(),
        estimatedCostEth: formatEther(idCost),
      });
    }
    if (spec.bootstrapSetGraduationTargets) {
      const bootGas = 55_000n;
      const bootCost = bootGas * gasPrice;
      trackTotals[spec.track] += bootCost;
      estimates.push({
        track: spec.track,
        name: "PrincipalEvolutionGovernor.setGraduationTargets",
        runtimeBytes: 0,
        estimatedGas: bootGas.toString(),
        bufferedGas: bootGas.toString(),
        estimatedCostWei: bootCost.toString(),
        estimatedCostEth: formatEther(bootCost),
      });
    }
  }

  const totalCostWei = trackTotals.A + trackTotals.B;
  const plan = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    chainId: 4663,
    track: trackArg,
    gasPriceWei: gasPrice.toString(),
    principal1: { address: PRINCIPAL_1, balanceWei: bal1.toString(), balanceEth: formatEther(bal1), nonce: nonce1 },
    deployer: { address: DEPLOYER, balanceWei: balDep.toString(), balanceEth: formatEther(balDep) },
    trackTotalsEth: {
      A: formatEther(trackTotals.A),
      B: formatEther(trackTotals.B),
      ALL: formatEther(totalCostWei),
    },
    fitsInPrincipal1Balance: {
      A: bal1 >= trackTotals.A,
      B: bal1 >= trackTotals.B,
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
    const key = spec.label || spec.name;
    deployed[key] = {
      track: spec.track,
      address: receipt.contractAddress,
      txHash: receipt.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: (code.length - 2) / 2,
    };
  }
  for (const spec of specs) {
    const key = spec.label || spec.name;
    if (spec.bootstrapIdentitySetup) {
      const idReg = new Contract(deployed[key].address, compiled.ERC8004IdentityRegistry.abi, wallet);
      const fTx = await idReg.setAccountFactory(spec.bootstrapIdentitySetup.factory);
      const fRec = await fTx.wait();
      const oTx = await idReg.transferOwnership(spec.bootstrapIdentitySetup.governor);
      const oRec = await oTx.wait();
      deployed[key].setAccountFactoryTxHash = fRec.hash;
      deployed[key].transferOwnershipTxHash = oRec.hash;
    }
    if (spec.bootstrapSetGraduationTargets) {
      const gov = new Contract(deployed[key].address, compiled.PrincipalEvolutionGovernor.abi, wallet);
      const gTx = await gov.setGraduationTargets(...spec.bootstrapSetGraduationTargets);
      const gRec = await gTx.wait();
      deployed[key].setGraduationTargetsTxHash = gRec.hash;
    }
  }
  console.log(JSON.stringify({ ok: true, mode: "EXECUTED", deployed }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
