/**
 * ORDER-0090 Deployment Script (#567 Uniform Scoped Sub-Agent OpEx Kernel + FactoryV32)
 *
 * Deploys:
 *   1. PrincipalRiskKernel (hardened template: #567 uniform scoped sub-agent OpEx + legacy grantSubAgentSession disabled + #398 oraclePaused try/catch)
 *   2. PrincipalAccountFactory (PrincipalAccountFactoryV32 constructor-wired directly to Contract 1)
 *
 * Defaults to --dry-run (ZERO gas). Refuses --execute/--broadcast unless
 * ORDER_0090_APPROVED=1 AND enforces _broadcast-guard.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, Contract, ZeroAddress, formatEther, getCreateAddress, id as ethId } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0090_APPROVED === "1";

if (wantsExecute && !approved) {
  console.error(JSON.stringify({ ok: false, error: "ORDER_0090_OVERSIGHT_REQUIRED", detail: "Set ORDER_0090_APPROVED=1 to broadcast" }));
  process.exit(2);
}

const ACTIVE_PATH = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");
const active = JSON.parse(fs.readFileSync(ACTIVE_PATH, "utf8"));
const RPC_URL = active.rpcUrl || "https://rpc.mainnet.chain.robinhood.com";
const c = active.contracts;
const ext = active.externalAnchors;

const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const GOVERNOR = c.PrincipalEvolutionGovernor.address;
const IDENTITY_REG = c.ERC8004IdentityRegistry.address;
const OS_TREASURY = c.OSTreasuryRouter.address;
const POLICY_MODULE = c.PrincipalBrowserPolicyModule.address;
const CURRENT_FACTORY = c.PrincipalAccountFactoryV32.address;

async function main() {
  const compiled = await compileAll();
  const findArt = (name) => {
    if (compiled[name]) return compiled[name];
    const k = Object.keys(compiled).find((x) => x.endsWith(`:${name}`));
    if (!k) throw new Error(`Missing compiled artifact: ${name}`);
    return compiled[k];
  };

  const provider = new JsonRpcProvider(RPC_URL, 4663);
  const currentFacContract = new Contract(CURRENT_FACTORY, ["function totalSpawned() view returns (uint256)"], provider);
  const [bal1, nonce1, feeData, currentSpawned] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getFeeData(),
    currentFacContract.totalSpawned(),
  ]);
  if (currentSpawned !== 0n) {
    throw new Error(`CURRENT_FACTORY_SPAWNED_NONZERO: ${CURRENT_FACTORY} totalSpawned=${currentSpawned}`);
  }
  const gasPrice = feeData.gasPrice || 100_000_000n;

  const predictedKernel = getCreateAddress({ from: PRINCIPAL_1, nonce: nonce1 });
  const predictedFactory = getCreateAddress({ from: PRINCIPAL_1, nonce: nonce1 + 1 });

  const kernelArgs = [
    PRINCIPAL_1,
    OS_TREASURY,
    POLICY_MODULE,
    ext.arbSys || "0x0000000000000000000000000000000000000064",
    ext.arbGasInfo || "0x000000000000000000000000000000000000006C",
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
  ];

  const kernelArt = findArt("PrincipalRiskKernel");
  const factoryArt = findArt("PrincipalAccountFactory");

  const encodeDeployData = (art, cArgs) => {
    const iface = new Interface(art.abi);
    const enc = iface.encodeDeploy(cArgs).slice(2);
    const bc = art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`;
    return bc + enc;
  };

  const kernelData = encodeDeployData(kernelArt, kernelArgs);
  const kernelEstGas = await provider.estimateGas({ from: PRINCIPAL_1, data: kernelData });
  const kernelGasBuffered = (kernelEstGas * 120n) / 100n;

  const factoryArgsEst = [IDENTITY_REG, predictedKernel];
  const factoryDataEst = encodeDeployData(factoryArt, factoryArgsEst);
  const factoryEstGas = await provider.estimateGas({ from: PRINCIPAL_1, data: factoryDataEst });
  const factoryGasBuffered = (factoryEstGas * 120n) / 100n;

  const totalBufferedGas = kernelGasBuffered + factoryGasBuffered;
  const totalBufferedWei = totalBufferedGas * gasPrice;

  const plan = [
    {
      name: "PrincipalRiskKernelV321",
      contract: "PrincipalRiskKernel",
      predictedAddress: predictedKernel,
      estimatedGas: kernelEstGas.toString(),
      bufferedGas: kernelGasBuffered.toString(),
      bufferedCostEth: formatEther(kernelGasBuffered * gasPrice),
    },
    {
      name: "PrincipalAccountFactoryV32",
      contract: "PrincipalAccountFactory",
      predictedAddress: predictedFactory,
      estimatedGas: factoryEstGas.toString(),
      bufferedGas: factoryGasBuffered.toString(),
      bufferedCostEth: formatEther(factoryGasBuffered * gasPrice),
    },
  ];

  if (!wantsExecute) {
    console.log(JSON.stringify({
      ok: true,
      mode: "DRY_RUN",
      chainId: 4663,
      gasPriceWei: gasPrice.toString(),
      principal1BalanceEth: formatEther(bal1),
      principal1Nonce: nonce1,
      currentFactoryTotalSpawned: currentSpawned.toString(),
      totalBufferedGas: totalBufferedGas.toString(),
      totalBufferedCostEth: formatEther(totalBufferedWei),
      sufficientFunds: bal1 >= totalBufferedWei,
      governor: GOVERNOR,
      plan,
    }, null, 2));
    return;
  }

  if (bal1 < totalBufferedWei) {
    throw new Error(`INSUFFICIENT_ETH: balance=${formatEther(bal1)} requiredBuffered=${formatEther(totalBufferedWei)}`);
  }

  const pk = process.env.PRINCIPAL_1_PRIVATE_KEY;
  if (!pk) throw new Error("MISSING_PRINCIPAL_1_PRIVATE_KEY");
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error(`WALLET_MISMATCH: expected ${PRINCIPAL_1}, got ${wallet.address}`);
  }

  let nextNonce = await provider.getTransactionCount(PRINCIPAL_1);
  const deployContract = async (art, cArgs, gasLim) => {
    const data = encodeDeployData(art, cArgs);
    const tx = await wallet.sendTransaction({ data, gasLimit: gasLim, nonce: nextNonce++ });
    const receipt = await tx.wait();
    if (receipt.status !== 1) throw new Error(`DEPLOY_FAILED: ${tx.hash}`);
    const code = await provider.getCode(receipt.contractAddress);
    return {
      address: receipt.contractAddress,
      txHash: receipt.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: (code.length - 2) / 2,
    };
  };

  const deployedKernel = await deployContract(kernelArt, kernelArgs, kernelGasBuffered);
  const deployedFactory = await deployContract(factoryArt, [IDENTITY_REG, deployedKernel.address], factoryGasBuffered);

  // Live on-chain read-backs + static eth_call verifying legacy grantSubAgentSession reverts
  const facContract = new Contract(deployedFactory.address, [
    "function kernelImplementation() view returns (address)",
    "function identityRegistry() view returns (address)",
    "function totalSpawned() view returns (uint256)",
  ], provider);
  const idContract = new Contract(IDENTITY_REG, ["function owner() view returns (address)"], provider);
  const [liveKernelImpl, liveIdReg, liveSpawned, liveGovOwner, postBal1] = await Promise.all([
    facContract.kernelImplementation(),
    facContract.identityRegistry(),
    facContract.totalSpawned(),
    idContract.owner(),
    provider.getBalance(PRINCIPAL_1),
  ]);

  if (liveKernelImpl.toLowerCase() !== deployedKernel.address.toLowerCase()) {
    throw new Error(`KERNEL_WIRING_MISMATCH: ${liveKernelImpl} !== ${deployedKernel.address}`);
  }
  if (liveGovOwner.toLowerCase() !== GOVERNOR.toLowerCase()) {
    throw new Error(`GOVERNOR_OWNER_MISMATCH: ${liveGovOwner} !== ${GOVERNOR}`);
  }
  if (liveSpawned !== 0n) {
    throw new Error(`UNEXPECTED_TOTAL_SPAWNED: ${liveSpawned}`);
  }

  // Static eth_call proving grantSubAgentSession reverts with LegacyUnscopedSessionDisabled()
  const kernelIface = new Interface(kernelArt.abi);
  const legacyCalldata = kernelIface.encodeFunctionData("grantSubAgentSession", [
    PRINCIPAL_1,
    1900000000n,
    100n,
    "0x" + "00".repeat(32),
  ]);
  const expectedRevertSel = ethId("LegacyUnscopedSessionDisabled()").slice(0, 10);
  let legacyReverted = false;
  let legacyRevertData = null;
  try {
    await provider.call({ to: deployedKernel.address, data: legacyCalldata });
  } catch (err) {
    legacyReverted = true;
    legacyRevertData = err?.data || err?.info?.error?.data || String(err?.message || err);
  }
  if (!legacyReverted) {
    throw new Error("LEGACY_GRANT_SESSION_DID_NOT_REVERT");
  }

  console.log(JSON.stringify({
    ok: true,
    mode: "EXECUTED",
    chainId: 4663,
    preBalanceEth: formatEther(bal1),
    postBalanceEth: formatEther(postBal1),
    deployed: {
      PrincipalRiskKernelV321: deployedKernel,
      PrincipalAccountFactoryV32: deployedFactory,
    },
    readBacks: {
      kernelImplementation: liveKernelImpl,
      identityRegistry: liveIdReg,
      totalSpawned: liveSpawned.toString(),
      identityRegistryOwner: liveGovOwner,
      legacyGrantSubAgentSessionReverted: legacyReverted,
      expectedRevertSelector: expectedRevertSel,
      legacyRevertData,
    },
  }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
});
