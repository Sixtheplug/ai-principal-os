#!/usr/bin/env node
/**
 * scripts/deploy-order-0100-v331-protocol-unification.mjs
 *
 * Dry-run deploy planner & 48-contract unification auditor for ORDER-0100 (v3.3.1):
 *   Wave 1 (#714, #710):
 *     - Patched ERC8004IdentityRegistry (one-shot ID-preserving importLegacyPrincipals + sealLegacyImport)
 *     - Legacy #1-#10 import + seal + ownership handoff to active PrincipalEvolutionGovernor (0x5584...3879)
 *     - Zero-redeploy proposeGovernance / transferGovernance for NotarizedRegistry, OSTreasuryRouter, TEEAttestationValidator
 *   Wave 2 (#715):
 *     - Patched EscrowArbitrator (openCanarySlashDispute / castCanaryVote / resolveCanaryDispute / finalizeUnresolvedCanaryDispute)
 *     - TaskOrderbook (paired to new EscrowArbitrator)
 *     - DriverPackageStore (constructor-wired to new EscrowArbitrator & V33 Governor)
 *     - Constructor/bootstrap wiring: setDriverPackageStore -> setTaskOrderbook
 *   Wave 3 (#709, #710, #670):
 *     - Remaining mismatched active contracts unified onto v3.3.1 Identity, Arbitrator, Orderbook, and Governor
 *     - Optional #670 Stage0StipendVault seed (--seed-stipend-eth=0.00015)
 *
 * Defaults to --dry-run (ZERO gas). Refuses --execute/--broadcast unless ORDER_0100_APPROVED=1
 * and enforces _broadcast-guard.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, Contract, JsonRpcProvider, formatEther, parseEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url, { historical: true, order: "ORDER-0100" });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0100_APPROVED === "1";

const waveArg = args.find((a) => a.startsWith("--wave="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["1", "2", "3", "ALL"].includes(waveArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_WAVE:${waveArg}` }));
  process.exit(2);
}

const seedArg = args.find((a) => a.startsWith("--seed-stipend-eth="))?.split("=")[1] || "0.00015";
const seedStipendWei = parseEther(seedArg);

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0100 requires ORDER_0100_APPROVED=1 before executing any mainnet transaction.",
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

const V33_GOV = c.PrincipalEvolutionGovernor.address; // 0x5584...3879
const V33_ID = c.ERC8004IdentityRegistry.address; // 0xe095...3F86
const V33_FACTORY = c.PrincipalAccountFactoryV32.address;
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

const SELECTORS = {
  owner: "0x8da5cb5b",
  governance: "0x5aa6e675",
  pendingGovernance: "0xf39c38a0",
  identityRegistry: "0x534597cf",
  escrowArbitrator: "0x7e4e9d8d",
  arbitrator: "0x11108515",
  taskOrderbook: "0x65d581b7",
};

function decodeAddressWord(hex) {
  if (!hex || hex === "0x" || hex.length < 66) return null;
  const addr = "0x" + hex.slice(-40);
  return addr.toLowerCase();
}

async function probeAddress(provider, target, selector) {
  try {
    const res = await provider.call({ to: target, data: selector });
    return decodeAddressWord(res);
  } catch {
    return null;
  }
}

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
  let missing = false;
  for (const n of names) {
    const p = path.join(ROOT, "artifacts", `${n}.json`);
    if (!fs.existsSync(p)) {
      missing = true;
      break;
    }
    out[n] = JSON.parse(fs.readFileSync(p, "utf8"));
  }
  return missing ? compileAll() : out;
}

async function audit48Contracts(provider) {
  const entries = Object.entries(c);
  const matrix = [];
  for (const [name, info] of entries) {
    const addr = info.address;
    const [ownerVal, govVal, pendingGov, idReg, arb1, arb2, orderbook] = await Promise.all([
      probeAddress(provider, addr, SELECTORS.owner),
      probeAddress(provider, addr, SELECTORS.governance),
      probeAddress(provider, addr, SELECTORS.pendingGovernance),
      probeAddress(provider, addr, SELECTORS.identityRegistry),
      probeAddress(provider, addr, SELECTORS.escrowArbitrator),
      probeAddress(provider, addr, SELECTORS.arbitrator),
      probeAddress(provider, addr, SELECTORS.taskOrderbook),
    ]);

    const effectiveOwner = ownerVal || govVal;
    const effectiveArb = arb1 || arb2;
    const mismatches = [];
    if (effectiveOwner && effectiveOwner !== V33_GOV.toLowerCase()) {
      mismatches.push(`owner=${effectiveOwner}`);
    }
    if (idReg && idReg !== V33_ID.toLowerCase()) {
      mismatches.push(`identityRegistry=${idReg}`);
    }
    if (effectiveArb && effectiveArb !== c.EscrowArbitrator.address.toLowerCase()) {
      mismatches.push(`arbitrator=${effectiveArb}`);
    }
    if (orderbook && orderbook !== c.TaskOrderbook.address.toLowerCase()) {
      mismatches.push(`taskOrderbook=${orderbook}`);
    }

    let method = "ALIGNED";
    if (name === "ERC8004IdentityRegistry") {
      method = "METHOD_C_STATEFUL_MIGRATION";
    } else if (["NotarizedRegistry", "OSTreasuryRouter", "TEEAttestationValidator"].includes(name)) {
      method = "METHOD_A_IN_PLACE_SETTER";
    } else if (["EscrowArbitrator", "TaskOrderbook", "DriverPackageStore"].includes(name)) {
      method = "METHOD_B_STATELESS_REDEPLOY";
    } else if (mismatches.length > 0) {
      method = effectiveOwner === PRINCIPAL_1.toLowerCase() ? "METHOD_A_IN_PLACE_SETTER" : "METHOD_B_STATELESS_REDEPLOY";
    }

    matrix.push({
      name,
      address: addr,
      owner: effectiveOwner,
      pendingGovernance: pendingGov,
      identityRegistry: idReg,
      arbitrator: effectiveArb,
      taskOrderbook: orderbook,
      mismatches,
      method,
    });
  }
  return matrix;
}

async function main() {
  const compiled = loadArtifacts([
    "ERC8004IdentityRegistry",
    "EscrowArbitrator",
    "TaskOrderbook",
    "DriverPackageStore",
    "SwarmFactory",
    "UnderwritingSlashingVault",
    "ExternalGDPAccountant",
    "PnLRevenueSplitter",
    "AtomicSubcontractEscrow",
    "ComputeStream",
    "ResearchSandboxRegistry",
    "PrincipalCreditBus",
    "RevenueSplitter",
    "ERC8004ReputationRegistry",
    "ERC8004ValidationRegistry",
    "NotarizedRegistry",
    "OSTreasuryRouter",
    "TEEAttestationValidator",
  ]);

  const provider = new JsonRpcProvider(RPC_URL, 4663, { staticNetwork: true });
  const [bal1, balDep, nonce1, feeData, matrix] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getFeeData(),
    audit48Contracts(provider),
  ]);
  const gasPrice = feeData.gasPrice || 20_020_000n;

  let simNonce = nonce1;
  const predictedIdV331 = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedArbV331 = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedTaskV331 = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });
  const predictedDpsV331 = getCreateAddress({ from: PRINCIPAL_1, nonce: simNonce++ });

  const specs = [
    // Wave 1 (#714, #710)
    {
      wave: "1",
      name: "ERC8004IdentityRegistry",
      args: [PRINCIPAL_1],
      postCalls: [
        { gas: 850_000n, label: "ERC8004IdentityRegistry.importLegacyPrincipals (#1-#10)" },
        { gas: 45_000n, label: "ERC8004IdentityRegistry.sealLegacyImport" },
        { gas: 50_000n, label: "ERC8004IdentityRegistry.setAccountFactory(V33_FACTORY)" },
        { gas: 45_000n, label: "ERC8004IdentityRegistry.transferOwnership(V33_GOV)" },
        { gas: 55_000n, label: "NotarizedRegistry.proposeGovernance(V33_GOV)" },
        { gas: 55_000n, label: "OSTreasuryRouter.proposeGovernance(V33_GOV)" },
        { gas: 55_000n, label: "TEEAttestationValidator.proposeGovernance(V33_GOV)" },
      ],
    },
    // Wave 2 (#715)
    {
      wave: "2",
      name: "EscrowArbitrator",
      args: [USDG, OS_TREASURY, 10_000_000n, 1000n, 20_000_000n, 86400n],
      postCalls: [
        { gas: 55_000n, label: "EscrowArbitrator.setDriverPackageStore(predictedDpsV331)" },
        { gas: 55_000n, label: "EscrowArbitrator.setTaskOrderbook(predictedTaskV331)" },
      ],
    },
    {
      wave: "2",
      name: "TaskOrderbook",
      args: [USDG, OS_TREASURY, predictedArbV331],
    },
    {
      wave: "2",
      name: "DriverPackageStore",
      args: [V33_GOV, VALIDATION, NOTARIZED_REGISTRY, TEE_VALIDATOR, USDG, OS_TREASURY, predictedArbV331, 10_000_000n, 86400n],
    },
    // Wave 3 (#709, #710)
    {
      wave: "3",
      name: "SwarmFactory",
      args: [predictedIdV331, USDG, OS_TREASURY],
    },
    {
      wave: "3",
      name: "UnderwritingSlashingVault",
      args: [USDG, OS_TREASURY, predictedIdV331, REPUTATION, predictedArbV331, CREDIT_BUS, COMPUTE_STREAM, 10_000n, 1_000_000n, 50_000_000_000n, V33_GOV],
    },
    {
      wave: "3",
      name: "ExternalGDPAccountant",
      args: [X402_V2, ESCROW_V2, predictedIdV331, V33_GOV],
    },
    {
      wave: "3",
      name: "AtomicSubcontractEscrow",
      args: [USDG, OS_TREASURY, ESCROW_V2, predictedIdV331, V33_GOV],
    },
    {
      wave: "3",
      name: "ComputeStream",
      args: [USDG],
    },
    {
      wave: "3",
      name: "ResearchSandboxRegistry",
      args: [
        predictedIdV331,
        TEE_VALIDATOR,
        c.StrategySealRegistry.address,
        NOTARIZED_REGISTRY,
        c.StateAnchor.address,
        USDG,
        V33_GOV,
        "0x" + "11".repeat(32),
      ],
    },
  ];

  const estimates = [];
  const totalsWei = {
    "1": 0n,
    "2": 0n,
    "3": 0n,
    SEED_670: seedStipendWei + 21_000n * gasPrice,
  };

  for (const spec of specs) {
    const data = buildBytecode(compiled, spec.name, spec.args);
    const gasEst = await provider.estimateGas({ from: PRINCIPAL_1, data });
    const buffered = (gasEst * 120n) / 100n;
    const costWei = buffered * gasPrice;
    totalsWei[spec.wave] += costWei;
    estimates.push({
      wave: spec.wave,
      name: spec.name,
      runtimeBytes: compiled[spec.name].deployedBytes,
      estimatedGas: gasEst.toString(),
      bufferedGas: buffered.toString(),
      estimatedCostWei: costWei.toString(),
      estimatedCostEth: formatEther(costWei),
    });
    for (const pc of spec.postCalls || []) {
      const pcCost = pc.gas * gasPrice;
      totalsWei[spec.wave] += pcCost;
      estimates.push({
        wave: spec.wave,
        name: pc.label,
        runtimeBytes: 0,
        estimatedGas: pc.gas.toString(),
        bufferedGas: pc.gas.toString(),
        estimatedCostWei: pcCost.toString(),
        estimatedCostEth: formatEther(pcCost),
      });
    }
  }

  const allWavesWei = totalsWei["1"] + totalsWei["2"] + totalsWei["3"];
  const allPlusSeedWei = allWavesWei + totalsWei.SEED_670;

  const plan = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    chainId: 4663,
    wave: waveArg,
    gasPriceWei: gasPrice.toString(),
    principal1: { address: PRINCIPAL_1, balanceWei: bal1.toString(), balanceEth: formatEther(bal1), nonce: nonce1 },
    deployer: { address: DEPLOYER, balanceWei: balDep.toString(), balanceEth: formatEther(balDep) },
    predictedAddresses: {
      ERC8004IdentityRegistryV331: predictedIdV331,
      EscrowArbitratorV331: predictedArbV331,
      TaskOrderbookV331: predictedTaskV331,
      DriverPackageStoreV331: predictedDpsV331,
    },
    totalsEth: {
      wave1: formatEther(totalsWei["1"]),
      wave2: formatEther(totalsWei["2"]),
      wave3: formatEther(totalsWei["3"]),
      allWaves: formatEther(allWavesWei),
      seed670: formatEther(totalsWei.SEED_670),
      allWavesPlusSeed670: formatEther(allPlusSeedWei),
    },
    fitsInPrincipal1Balance: {
      wave1: bal1 >= totalsWei["1"],
      wave2: bal1 >= totalsWei["2"],
      wave3: bal1 >= totalsWei["3"],
      allWaves: bal1 >= allWavesWei,
      allWavesPlusSeed670: bal1 >= allPlusSeedWei,
    },
    shortfallEth: {
      wave1: bal1 >= totalsWei["1"] ? "0" : formatEther(totalsWei["1"] - bal1),
      wave2: bal1 >= totalsWei["2"] ? "0" : formatEther(totalsWei["2"] - bal1),
      wave3: bal1 >= totalsWei["3"] ? "0" : formatEther(totalsWei["3"] - bal1),
      allWaves: bal1 >= allWavesWei ? "0" : formatEther(allWavesWei - bal1),
      allWavesPlusSeed670: bal1 >= allPlusSeedWei ? "0" : formatEther(allPlusSeedWei - bal1),
    },
    matrix48Summary: {
      totalContracts: matrix.length,
      aligned: matrix.filter((m) => m.method === "ALIGNED").length,
      methodA: matrix.filter((m) => m.method === "METHOD_A_IN_PLACE_SETTER").length,
      methodB: matrix.filter((m) => m.method === "METHOD_B_STATELESS_REDEPLOY").length,
      methodC: matrix.filter((m) => m.method === "METHOD_C_STATEFUL_MIGRATION").length,
    },
    matrix48: matrix,
    estimates,
  };

  if (!wantsExecute) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const csvPath = process.env.RESOURCES_CSV_PATH || "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";
  const walletMap = new Map();
  if (fs.existsSync(csvPath)) {
    const csv = fs.readFileSync(csvPath, "utf8");
    for (const pk of csv.match(/0x[0-9a-fA-F]{64}/g) || []) {
      const w = new Wallet(pk, provider);
      walletMap.set(w.address.toLowerCase(), w);
    }
  }
  const p1Wallet = process.env.PRINCIPAL_1_PK
    ? new Wallet(process.env.PRINCIPAL_1_PK, provider)
    : walletMap.get(PRINCIPAL_1.toLowerCase());
  const depWallet = process.env.DEPLOYER_PK
    ? new Wallet(process.env.DEPLOYER_PK, provider)
    : walletMap.get(DEPLOYER.toLowerCase());

  if (!p1Wallet || p1Wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error("MISSING_PRINCIPAL_1_KEY");
  }
  if (!depWallet || depWallet.address.toLowerCase() !== DEPLOYER.toLowerCase()) {
    throw new Error("MISSING_DEPLOYER_KEY");
  }

  const deployed = {};
  const txs = [];
  let p1Nonce = await provider.getTransactionCount(PRINCIPAL_1, "latest");
  let depNonce = await provider.getTransactionCount(DEPLOYER, "latest");

  async function deployFromP1(name, ctorArgs) {
    const data = buildBytecode(compiled, name, ctorArgs);
    const [est, fd] = await Promise.all([
      provider.estimateGas({ from: PRINCIPAL_1, data }),
      provider.getFeeData(),
    ]);
    const base = fd.gasPrice || gasPrice;
    const maxFeePerGas = (base * 115n) / 100n;
    const gasLimit = (est * 108n) / 100n;
    const tx = await p1Wallet.sendTransaction({
      data,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas: 0n,
      nonce: p1Nonce++,
    });
    const rcpt = await tx.wait();
    if (!rcpt || rcpt.status !== 1) throw new Error(`DEPLOY_FAILED:${name}:${tx.hash}`);
    const code = await provider.getCode(rcpt.contractAddress);
    const deployedBytes = (code.length - 2) / 2;
    deployed[name] = {
      address: rcpt.contractAddress,
      txHash: tx.hash,
      blockNumber: rcpt.blockNumber,
      gasUsed: rcpt.gasUsed.toString(),
      deployedBytes,
    };
    txs.push({ label: `deploy:${name}`, txHash: tx.hash, blockNumber: rcpt.blockNumber, gasUsed: rcpt.gasUsed.toString() });
    return rcpt.contractAddress;
  }

  async function sendCall(wallet, label, to, iface, fn, fnArgs = [], value = 0n) {
    const data = iface ? iface.encodeFunctionData(fn, fnArgs) : "0x";
    const isP1 = wallet.address.toLowerCase() === PRINCIPAL_1.toLowerCase();
    const [est, fd] = await Promise.all([
      provider.estimateGas({ from: wallet.address, to, data, value }),
      provider.getFeeData(),
    ]);
    const base = fd.gasPrice || gasPrice;
    const maxFeePerGas = (base * 115n) / 100n;
    const gasLimit = (est * 112n) / 100n;
    const tx = await wallet.sendTransaction({
      to,
      data,
      value,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas: 0n,
      nonce: isP1 ? p1Nonce++ : depNonce++,
    });
    const rcpt = await tx.wait();
    if (!rcpt || rcpt.status !== 1) throw new Error(`TX_FAILED:${label}:${tx.hash}`);
    txs.push({ label, txHash: tx.hash, blockNumber: rcpt.blockNumber, gasUsed: rcpt.gasUsed.toString() });
    return rcpt;
  }

  const runWave1 = waveArg === "1" || waveArg === "ALL";
  const runWave2 = waveArg === "2" || waveArg === "ALL";
  const runWave3 = waveArg === "3" || waveArg === "ALL";

  const existingIdArg = args.find((a) => a.startsWith("--existing-id="))?.split("=")[1];
  let activeIdAddr = existingIdArg || V33_ID;
  let activeArbAddr = c.EscrowArbitrator.address;

  if (runWave1) {
    if (existingIdArg) {
      const code = await provider.getCode(existingIdArg);
      deployed.ERC8004IdentityRegistry = {
        address: existingIdArg,
        reusedFromWave1Bootstrap: true,
        deployedBytes: (code.length - 2) / 2,
      };
    } else {
      const v32IdIface = new Interface([
        "function principals(uint256) view returns (address sovereignAccount, string agentUri, uint64 registeredAt, bool active)",
      ]);
      const v32Id = new Contract("0xa9de6799ADDa97Bf948c598E98bbF69216eE1EA5", v32IdIface, provider);
      const ids = [];
      const sovereigns = [];
      const uris = [];
      for (let i = 1; i <= 10; i++) {
        const rec = await v32Id.principals(i);
        ids.push(BigInt(i));
        sovereigns.push(rec.sovereignAccount);
        uris.push(rec.agentUri);
      }

      activeIdAddr = await deployFromP1("ERC8004IdentityRegistry", [PRINCIPAL_1]);
      const idIface = new Interface(compiled.ERC8004IdentityRegistry.abi);
      await sendCall(p1Wallet, "ERC8004IdentityRegistry.importLegacyPrincipals", activeIdAddr, idIface, "importLegacyPrincipals", [ids, sovereigns, uris]);
      await sendCall(p1Wallet, "ERC8004IdentityRegistry.sealLegacyImport", activeIdAddr, idIface, "sealLegacyImport", []);
      await sendCall(p1Wallet, "ERC8004IdentityRegistry.setAccountFactory", activeIdAddr, idIface, "setAccountFactory", [V33_FACTORY]);
      await sendCall(p1Wallet, "ERC8004IdentityRegistry.transferOwnership", activeIdAddr, idIface, "transferOwnership", [V33_GOV]);
    }

    const nrIface = new Interface(compiled.NotarizedRegistry.abi);
    const trIface = new Interface(compiled.OSTreasuryRouter.abi);
    const tvIface = new Interface(compiled.TEEAttestationValidator.abi);
    await sendCall(depWallet, "NotarizedRegistry.transferGovernance", NOTARIZED_REGISTRY, nrIface, "transferGovernance", [V33_GOV]);
    await sendCall(depWallet, "OSTreasuryRouter.transferGovernance", OS_TREASURY, trIface, "transferGovernance", [V33_GOV]);
    await sendCall(p1Wallet, "TEEAttestationValidator.transferGovernance", TEE_VALIDATOR, tvIface, "transferGovernance", [V33_GOV]);
  }

  let activeTaskAddr = c.TaskOrderbook.address;
  let activeDpsAddr = c.DriverPackageStore.address;

  if (runWave2) {
    activeArbAddr = await deployFromP1("EscrowArbitrator", [USDG, OS_TREASURY, 10_000_000n, 1000n, 20_000_000n, 86400n]);
    activeTaskAddr = await deployFromP1("TaskOrderbook", [USDG, OS_TREASURY, activeArbAddr]);
    activeDpsAddr = await deployFromP1("DriverPackageStore", [V33_GOV, VALIDATION, NOTARIZED_REGISTRY, TEE_VALIDATOR, USDG, OS_TREASURY, activeArbAddr, 10_000_000n, 86400n]);

    const arbIface = new Interface(compiled.EscrowArbitrator.abi);
    await sendCall(p1Wallet, "EscrowArbitrator.setDriverPackageStore", activeArbAddr, arbIface, "setDriverPackageStore", [activeDpsAddr]);
    await sendCall(p1Wallet, "EscrowArbitrator.setTaskOrderbook", activeArbAddr, arbIface, "setTaskOrderbook", [activeTaskAddr]);
  }

  if (runWave3) {
    await deployFromP1("SwarmFactory", [activeIdAddr, USDG, OS_TREASURY]);
    await deployFromP1("UnderwritingSlashingVault", [USDG, OS_TREASURY, activeIdAddr, REPUTATION, activeArbAddr, CREDIT_BUS, COMPUTE_STREAM, 10_000n, 1_000_000n, 50_000_000_000n, V33_GOV]);
    await deployFromP1("ExternalGDPAccountant", [X402_V2, ESCROW_V2, activeIdAddr, V33_GOV]);
    await deployFromP1("AtomicSubcontractEscrow", [USDG, OS_TREASURY, ESCROW_V2, activeIdAddr, V33_GOV]);
    await deployFromP1("ComputeStream", [USDG]);
    await deployFromP1("ResearchSandboxRegistry", [
      activeIdAddr,
      TEE_VALIDATOR,
      c.StrategySealRegistry.address,
      NOTARIZED_REGISTRY,
      c.StateAnchor.address,
      USDG,
      V33_GOV,
      "0x" + "11".repeat(32),
    ]);
    if (seedStipendWei > 0n) {
      await sendCall(p1Wallet, "Stage0StipendVault.seedEth", STIPEND_VAULT, null, null, [], seedStipendWei);
    }
  }

  // Live on-chain read-back verification
  const readBacks = {};
  if (runWave1) {
    const idC = new Contract(activeIdAddr, compiled.ERC8004IdentityRegistry.abi, provider);
    const [nextId, sealed, idOwner, p2] = await Promise.all([
      idC.nextAgentId(),
      idC.legacyImportSealed(),
      idC.owner(),
      idC.principals(2),
    ]);
    readBacks.wave1 = {
      nextAgentId: nextId.toString(),
      legacyImportSealed: sealed,
      owner: idOwner,
      principal2Sovereign: p2.sovereignAccount,
    };
  }
  if (runWave2) {
    const arbC = new Contract(activeArbAddr, compiled.EscrowArbitrator.abi, provider);
    const taskC = new Contract(activeTaskAddr, compiled.TaskOrderbook.abi, provider);
    const dpsC = new Contract(activeDpsAddr, compiled.DriverPackageStore.abi, provider);
    const [arbDps, arbTask, taskArb, dpsArb, dpsOwner] = await Promise.all([
      arbC.driverPackageStore(),
      arbC.taskOrderbook(),
      taskC.arbitrator(),
      dpsC.arbitrator(),
      dpsC.owner(),
    ]);
    readBacks.wave2 = {
      escrowArbitratorDriverPackageStore: arbDps,
      escrowArbitratorTaskOrderbook: arbTask,
      taskOrderbookArbitrator: taskArb,
      driverPackageStoreArbitrator: dpsArb,
      driverPackageStoreOwner: dpsOwner,
    };
  }

  const [bal1After, balDepAfter] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
  ]);

  const receipt = {
    ok: true,
    order: "ORDER-0100",
    chainId: 4663,
    wave: waveArg,
    executedAt: new Date().toISOString(),
    balancesBeforeEth: { principal1: formatEther(bal1), deployer: formatEther(balDep) },
    balancesAfterEth: { principal1: formatEther(bal1After), deployer: formatEther(balDepAfter) },
    deployed,
    txs,
    readBacks,
  };

  fs.writeFileSync(
    path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0100.json"),
    JSON.stringify(receipt, null, 2) + "\n"
  );
  console.log(JSON.stringify(receipt, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
});
