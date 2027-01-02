#!/usr/bin/env node
/**
 * ORDER-0104: Lean 26-Contract Core Bottom-Up DAG & Governance Unification
 *
 * TIER: 2_OVERSIGHT_REQUIRED — defaults to --dry-run (0 gas).
 * Refuses --execute / --broadcast unless ORDER_0104_APPROVED=1 is explicitly set.
 *
 * Deploys ONLY the minimal 8-contract bottom-up DAG while preserving live stateful roots:
 *   - ERC8004IdentityRegistry (0xA9Bce721b91f75d1D8BFA53244c4f26209aE88EB, #1-#10 sealed)
 *   - StateAnchor (live continuity epochs)
 *   - TEEAttestationValidator (live hardware attestations)
 *   - ComputeStream (0xE313083044E4b66A36c58b3c3D403a396a21F3AF)
 *   - PrincipalRiskKernelV321 (0x80976c5F662559CB4FeB76bBb726e0C3f9A95070)
 *   - OSTreasuryRouter (0x18A0a42E554877602606c981F466E72919F1B072)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, ZeroAddress, formatEther, keccak256, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";

enforceBroadcastGuard(import.meta.url, { historical: false });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const EXPECTED_CHAIN_ID = 4663;
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const REVOKED_COMPUTE_STREAM = "0xe5940c7640f6f8ec91367237f60622cb11706861";

const executeMode = process.argv.includes("--execute") || process.argv.includes("--broadcast");
if (executeMode && process.env.ORDER_0104_APPROVED !== "1") {
  console.error("REFUSED_FAIL_CLOSED: ORDER-0104 requires ORDER_0104_APPROVED=1 and explicit oversight approval.");
  process.exit(1);
}

const loadJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));

export function buildOrder0104Plan() {
  const activeDoc = loadJson("deployments/robinhood-mainnet-4663-active.json");
  const C = activeDoc.contracts || {};
  const allC = {
    ...(activeDoc.retiredCounterPurpose || {}),
    ...(activeDoc.decommissionedLegacyDuplicates || {}),
    ...(activeDoc.stagedOffchainPendingLiveDemand || {}),
    ...C,
  };

  const identityRegistry = C.ERC8004IdentityRegistry.address;
  const kernelV321 = C.PrincipalRiskKernelV321.address;
  const osTreasury = C.OSTreasuryRouter.address;
  const teeValidator = C.TEEAttestationValidator.address;
  const stateAnchor = C.StateAnchor.address;
  const computeStream = C.ComputeStream.address;
  const creditBus = C.PrincipalCreditBus.address;
  const reputationRegistry = allC.ERC8004ReputationRegistry.address;
  const validationRegistry = allC.ERC8004ValidationRegistry.address;
  const notarizedRegistry = allC.NotarizedRegistry.address;
  const strategySealRegistry = allC.StrategySealRegistry.address;
  const agoraFeed = allC.AgoraFeed.address;
  const usdg = activeDoc.externalAnchors?.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

  if (computeStream.toLowerCase() === REVOKED_COMPUTE_STREAM) {
    throw new Error("REVOKED_COMPUTE_STREAM_DETECTED");
  }

  const scorerBytes = fs.readFileSync(path.join(ROOT, "specs", "research-scorer-v1.json"));
  const frozenScorerHash = keccak256(scorerBytes).toLowerCase();
  if (/^0x([0-9a-f]{2})\1{31}$/i.test(frozenScorerHash)) {
    throw new Error("PLACEHOLDER_SCORER_HASH");
  }

  return {
    order: "ORDER-0104",
    chainId: EXPECTED_CHAIN_ID,
    deployerWallet: PRINCIPAL_1,
    keptInPlace: {
      ERC8004IdentityRegistry: identityRegistry,
      StateAnchor: stateAnchor,
      TEEAttestationValidator: teeValidator,
      ComputeStream: computeStream,
      PrincipalRiskKernelV321: kernelV321,
      OSTreasuryRouter: osTreasury,
      PrincipalCreditBus: creditBus,
    },
    frozenScorerHash,
    anchors: {
      identityRegistry,
      kernelV321,
      osTreasury,
      teeValidator,
      stateAnchor,
      computeStream,
      creditBus,
      reputationRegistry,
      validationRegistry,
      notarizedRegistry,
      strategySealRegistry,
      agoraFeed,
      usdg,
    },
    dagOrder: [
      { step: 1, name: "PrincipalAccountFactoryV32", artifact: "PrincipalAccountFactory", estGas: 1_550_000n },
      { step: 2, name: "EscrowArbitrator", artifact: "EscrowArbitrator", estGas: 2_100_000n },
      { step: 3, name: "DriverPackageStore", artifact: "DriverPackageStore", estGas: 2_250_000n },
      { step: 4, name: "TaskOrderbook", artifact: "TaskOrderbook", estGas: 1_850_000n },
      { step: 5, name: "UnderwritingSlashingVault", artifact: "UnderwritingSlashingVault", estGas: 2_550_000n },
      { step: 6, name: "ResearchSandboxRegistry", artifact: "ResearchSandboxRegistry", estGas: 2_100_000n },
      { step: 7, name: "ProofCarryingArtifactRegistry", artifact: "ProofCarryingArtifactRegistry", estGas: 1_250_000n },
      { step: 8, name: "PrincipalEvolutionGovernor", artifact: "PrincipalEvolutionGovernor", estGas: 3_100_000n },
    ],
    wiringTxs: [
      { label: "EscrowArbitrator.setTaskOrderbook(newOrderbook)", estGas: 55_000n },
      { label: "EscrowArbitrator.setDriverPackageStore(newDPS)", estGas: 55_000n },
      { label: "EscrowArbitrator.transferOwnership(newGovernor)", estGas: 45_000n },
      { label: "PrincipalAccountFactoryV32.transferOwnership(newGovernor)", estGas: 45_000n },
      { label: "PrincipalEvolutionGovernor.setGraduationTargets(newFactory, newDPS)", estGas: 75_000n },
      { label: "OSTreasuryRouter.acceptGovernance() / IdentityRegistry handover", estGas: 95_000n },
    ],
  };
}

async function rpcCall(method, params) {
  const res = await fetch(DEFAULT_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
  return body.result;
}

async function main() {
  const plan = buildOrder0104Plan();
  const [balHex, gasPriceHex] = await Promise.all([
    rpcCall("eth_getBalance", [PRINCIPAL_1, "latest"]),
    rpcCall("eth_gasPrice", []),
  ]);
  const balanceWei = BigInt(balHex);
  const gasPriceWei = BigInt(gasPriceHex);

  const deployGas = plan.dagOrder.reduce((acc, s) => acc + s.estGas, 0n);
  const wiringGas = plan.wiringTxs.reduce((acc, s) => acc + s.estGas, 0n);
  const totalRawGas = deployGas + wiringGas;
  const totalBufferedGas = (totalRawGas * 120n) / 100n;
  const totalBufferedWei = totalBufferedGas * gasPriceWei;
  const shortfallWei = totalBufferedWei > balanceWei ? totalBufferedWei - balanceWei : 0n;

  if (!executeMode) {
    console.log(JSON.stringify({
      mode: "DRY_RUN_ONLY",
      order: plan.order,
      chainId: plan.chainId,
      deployerWallet: plan.deployerWallet,
      frozenScorerHash: plan.frozenScorerHash,
      computeStream: plan.anchors.computeStream,
      dagContractsCount: plan.dagOrder.length,
      perContractGas: plan.dagOrder.map((d) => ({
        step: d.step,
        name: d.name,
        estGas: d.estGas.toString(),
        bufferedEth: formatEther(((d.estGas * 120n) / 100n) * gasPriceWei),
      })),
      wiringGas: wiringGas.toString(),
      totalRawGas: totalRawGas.toString(),
      totalBufferedGas: totalBufferedGas.toString(),
      liveGasPriceWei: gasPriceWei.toString(),
      livePrincipal1BalanceEth: formatEther(balanceWei),
      totalBufferedCostEth: formatEther(totalBufferedWei),
      minimalEthTopUpRequired: formatEther(shortfallWei),
    }, null, 2));
    return;
  }

  const pk = process.env.PRINCIPAL_1_PRIVATE_KEY;
  if (!pk) throw new Error("MISSING_PRINCIPAL_1_PRIVATE_KEY");
  const provider = new JsonRpcProvider(DEFAULT_RPC_URL, EXPECTED_CHAIN_ID);
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error(`SIGNER_MISMATCH:${wallet.address}`);
  }
  const balanceBeforeWei = (await provider.getBalance(wallet.address)).toString();
  const nonce0 = await provider.getTransactionCount(wallet.address, "pending");
  const predictedGovernor = getCreateAddress({ from: wallet.address, nonce: nonce0 + 7 });

  const deploy = async (name, artifactName, args) => {
    const art = loadJson(`artifacts/${artifactName}.json`);
    const factory = new ContractFactory(art.abi, art.bytecode, wallet);
    const contract = await factory.deploy(...args);
    const tx = contract.deploymentTransaction();
    const receipt = await tx.wait();
    const address = await contract.getAddress();
    const code = await provider.getCode(address);
    const deployedBytes = Math.max(0, (code.length - 2) / 2);
    if (deployedBytes === 0) throw new Error(`EMPTY_CODE:${name}:${address}`);
    return {
      name,
      address,
      txHash: tx.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes,
      abi: art.abi,
    };
  };

  const a = plan.anchors;
  const factoryRec = await deploy("PrincipalAccountFactoryV32", "PrincipalAccountFactory", [a.identityRegistry, a.kernelV321]);
  const arbitratorRec = await deploy("EscrowArbitrator", "EscrowArbitrator", [a.usdg, a.osTreasury, 10_000_000n, 1000n, 20_000_000n, 3600n]);
  const dpsRec = await deploy("DriverPackageStore", "DriverPackageStore", [predictedGovernor, a.validationRegistry, a.notarizedRegistry, a.teeValidator, a.usdg, a.osTreasury, arbitratorRec.address, 10_000_000n, 3600n]);
  const orderbookRec = await deploy("TaskOrderbook", "TaskOrderbook", [a.usdg, a.osTreasury, arbitratorRec.address]);
  const vaultRec = await deploy("UnderwritingSlashingVault", "UnderwritingSlashingVault", [a.usdg, a.osTreasury, a.identityRegistry, a.reputationRegistry, arbitratorRec.address, a.creditBus, a.computeStream, 1000n, 5_000_000n, 50_000_000n, predictedGovernor]);
  const sandboxRec = await deploy("ResearchSandboxRegistry", "ResearchSandboxRegistry", [a.identityRegistry, a.teeValidator, a.strategySealRegistry, a.notarizedRegistry, a.stateAnchor, a.usdg, predictedGovernor, plan.frozenScorerHash]);
  const proofRegRec = await deploy("ProofCarryingArtifactRegistry", "ProofCarryingArtifactRegistry", [a.identityRegistry, sandboxRec.address, a.stateAnchor, a.agoraFeed, predictedGovernor]);
  const governorRec = await deploy("PrincipalEvolutionGovernor", "PrincipalEvolutionGovernor", [PRINCIPAL_1, factoryRec.address, a.notarizedRegistry, a.teeValidator, a.identityRegistry, a.osTreasury, 86_400n, 1n, 3n, 1n]);

  if (governorRec.address.toLowerCase() !== predictedGovernor.toLowerCase()) {
    throw new Error(`GOVERNOR_PREDICTION_MISMATCH:${governorRec.address}!=${predictedGovernor}`);
  }

  // Post-deploy wiring (strict order: setDriverPackageStore BEFORE setTaskOrderbook which renounces owner)
  const sendWire = async (label, contractAddr, abi, method, args) => {
    const c = new Contract(contractAddr, abi, wallet);
    const tx = await c[method](...args);
    const receipt = await tx.wait();
    return { label, txHash: tx.hash, blockNumber: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() };
  };

  const wiring = [];
  wiring.push(await sendWire("EscrowArbitrator.setDriverPackageStore", arbitratorRec.address, arbitratorRec.abi, "setDriverPackageStore", [dpsRec.address]));
  wiring.push(await sendWire("EscrowArbitrator.setTaskOrderbook", arbitratorRec.address, arbitratorRec.abi, "setTaskOrderbook", [orderbookRec.address]));
  wiring.push(await sendWire("PrincipalAccountFactory.transferOwnership", factoryRec.address, factoryRec.abi, "transferOwnership", [governorRec.address]));
  wiring.push(await sendWire("PrincipalEvolutionGovernor.setGraduationTargets", governorRec.address, governorRec.abi, "setGraduationTargets", [factoryRec.address, dpsRec.address]));

  // Live on-chain read-back verification
  const arbC = new Contract(arbitratorRec.address, arbitratorRec.abi, provider);
  const facC = new Contract(factoryRec.address, factoryRec.abi, provider);
  const vaultC = new Contract(vaultRec.address, vaultRec.abi, provider);
  const sbC = new Contract(sandboxRec.address, sandboxRec.abi, provider);
  const govC = new Contract(governorRec.address, governorRec.abi, provider);

  const readbacks = {
    arbitratorDriverPackageStore: await arbC.driverPackageStore(),
    arbitratorTaskOrderbook: await arbC.taskOrderbook(),
    arbitratorOwner: await arbC.owner(),
    factoryOwner: await facC.owner(),
    vaultComputeStream: await vaultC.computeStream(),
    sandboxFrozenScorerHash: await sbC.frozenScorerHash(),
    governorFactory: await govC.principalAccountFactory(),
    governorDps: await govC.driverPackageStore(),
  };

  if (readbacks.arbitratorDriverPackageStore.toLowerCase() !== dpsRec.address.toLowerCase()) throw new Error("READBACK_ARB_DPS_MISMATCH");
  if (readbacks.arbitratorTaskOrderbook.toLowerCase() !== orderbookRec.address.toLowerCase()) throw new Error("READBACK_ARB_ORDERBOOK_MISMATCH");
  if (readbacks.arbitratorOwner.toLowerCase() !== ZeroAddress.toLowerCase()) throw new Error("READBACK_ARB_OWNER_NOT_RENOUNCED");
  if (readbacks.factoryOwner.toLowerCase() !== governorRec.address.toLowerCase()) throw new Error("READBACK_FACTORY_OWNER_MISMATCH");
  if (readbacks.vaultComputeStream.toLowerCase() !== a.computeStream.toLowerCase()) throw new Error("READBACK_VAULT_COMPUTE_STREAM_MISMATCH");
  if (readbacks.sandboxFrozenScorerHash.toLowerCase() !== plan.frozenScorerHash.toLowerCase()) throw new Error("READBACK_SANDBOX_SCORER_MISMATCH");
  if (readbacks.governorFactory.toLowerCase() !== factoryRec.address.toLowerCase()) throw new Error("READBACK_GOV_FACTORY_MISMATCH");
  if (readbacks.governorDps.toLowerCase() !== dpsRec.address.toLowerCase()) throw new Error("READBACK_GOV_DPS_MISMATCH");

  const balanceAfterWei = (await provider.getBalance(wallet.address)).toString();
  const gasSpentWei = (BigInt(balanceBeforeWei) - BigInt(balanceAfterWei)).toString();

  const stripAbi = ({ abi: _abi, ...rest }) => rest;
  const deployed = {
    PrincipalAccountFactoryV32: stripAbi(factoryRec),
    EscrowArbitrator: stripAbi(arbitratorRec),
    DriverPackageStore: stripAbi(dpsRec),
    TaskOrderbook: stripAbi(orderbookRec),
    UnderwritingSlashingVault: stripAbi(vaultRec),
    ResearchSandboxRegistry: stripAbi(sandboxRec),
    ProofCarryingArtifactRegistry: stripAbi(proofRegRec),
    PrincipalEvolutionGovernor: stripAbi(governorRec),
  };

  const out = {
    order: "ORDER-0104",
    chainId: EXPECTED_CHAIN_ID,
    deployer: PRINCIPAL_1,
    executedAt: new Date().toISOString(),
    balanceBeforeWei,
    balanceAfterWei,
    gasSpentWei,
    anchors: a,
    frozenScorerHash: plan.frozenScorerHash,
    deployed,
    wiring,
    readbacks,
  };
  fs.writeFileSync(path.join(ROOT, "deployments/robinhood-mainnet-4663-order-0104.json"), JSON.stringify(out, null, 2) + "\n");

  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("ORDER_0104_ERROR:", err?.message || err);
    process.exit(1);
  });
}
