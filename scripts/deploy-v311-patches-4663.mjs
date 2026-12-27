import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers, Contract, ContractFactory, parseEther, formatEther } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { alwaysLocked: true, historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ARTIFACTS = path.join(ROOT, "artifacts");
const V310_MANIFEST_PATH = path.join(ROOT, "deployments", "robinhood-mainnet-4663-v3.1.0.json");
const OUT_MANIFEST_PATH = path.join(ROOT, "deployments", "robinhood-mainnet-4663-v3.1.1.json");
const CSV_PATH = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";

const RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const CHAIN_ID = 4663;
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const EXISTING_KERNEL = "0xe498F3b5C8F1598017Dc154F6E212Cc2aB161e39";

function loadArtifact(name) {
  const p = path.join(ARTIFACTS, `${name}.json`);
  const art = JSON.parse(fs.readFileSync(p, "utf8"));
  return {
    abi: art.abi,
    bytecode: art.bytecode,
    deployedBytes: art.deployedBytecode ? (art.deployedBytecode.length - 2) / 2 : 0,
  };
}

function loadSignerKeyFor(targetAddress) {
  const csv = fs.readFileSync(CSV_PATH, "utf8");
  const keys = [...new Set(csv.match(/0x[0-9a-fA-F]{64}/g) || [])];
  for (const k of keys) {
    try {
      const w = new ethers.Wallet(k);
      if (w.address.toLowerCase() === targetAddress.toLowerCase()) return k;
    } catch {
      // skip invalid hex
    }
  }
  throw new Error(`SIGNER_KEY_NOT_FOUND_FOR_${targetAddress}`);
}

async function getGasOverrides(provider) {
  const fee = await provider.getFeeData();
  const base = fee.gasPrice || 20_000_000n;
  return { maxPriorityFeePerGas: 0n, maxFeePerGas: (base * 130n) / 100n };
}

async function main() {
  const v310 = JSON.parse(fs.readFileSync(V310_MANIFEST_PATH, "utf8"));
  const ext = v310.externalAnchors;
  const c310 = v310.contracts;
  const APPROVED_MRTD_V2 = v310.approvedMrtdV2;

  const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID);
  const wallet = new ethers.Wallet(loadSignerKeyFor(PRINCIPAL_1), provider);

  const startBal = await provider.getBalance(wallet.address);
  console.log(`=== PrincipalOS v3.1.1 Patched Sidecar Suite (LIVE) ===`);
  console.log(`Signer (Principal #1): ${wallet.address} (${formatEther(startBal)} ETH)`);

  let nextNonce = await provider.getTransactionCount(wallet.address, "pending");
  let totalGasUsed = 2699868n;
  const deployed = {};
  const wiring = [];

  async function deploy(name, args = []) {
    const art = loadArtifact(name);
    const fac = new ContractFactory(art.abi, art.bytecode, wallet);
    const deployTx = await fac.getDeployTransaction(...args);
    const est = await provider.estimateGas({ ...deployTx, from: wallet.address });
    const ov = await getGasOverrides(provider);
    const tx = await wallet.sendTransaction({
      ...deployTx,
      nonce: nextNonce++,
      gasLimit: (est * 130n) / 100n,
      maxPriorityFeePerGas: ov.maxPriorityFeePerGas,
      maxFeePerGas: ov.maxFeePerGas,
      type: 2,
    });
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1 || !receipt.contractAddress) {
      throw new Error(`DEPLOY_FAILED:${name}:${tx.hash}`);
    }
    totalGasUsed += receipt.gasUsed;
    deployed[name] = {
      name,
      address: receipt.contractAddress,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: art.deployedBytes,
    };
    console.log(`  [DEPLOYED] ${name} -> ${receipt.contractAddress} (block=${receipt.blockNumber}, gas=${receipt.gasUsed})`);
    return new Contract(receipt.contractAddress, art.abi, wallet);
  }

  async function sendCall(label, contract, method, args = []) {
    const data = contract.interface.encodeFunctionData(method, args);
    const to = await contract.getAddress();
    const est = await provider.estimateGas({ to, data, from: wallet.address });
    const ov = await getGasOverrides(provider);
    const tx = await wallet.sendTransaction({
      to,
      data,
      nonce: nextNonce++,
      gasLimit: (est * 130n) / 100n,
      maxPriorityFeePerGas: ov.maxPriorityFeePerGas,
      maxFeePerGas: ov.maxFeePerGas,
      type: 2,
    });
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`CALL_FAILED:${label}:${tx.hash}`);
    }
    totalGasUsed += receipt.gasUsed;
    wiring.push({ label, to, method, caller: wallet.address, txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });
    console.log(`  [WIRED] ${label} (block=${receipt.blockNumber}, gas=${receipt.gasUsed})`);
    return receipt;
  }

  // 1. Reuse constructor-locked v3.1.1 PrincipalRiskKernel (#24, #25)
  const kernelArt = loadArtifact("PrincipalRiskKernel");
  const riskKernel = new Contract(EXISTING_KERNEL, kernelArt.abi, wallet);
  deployed.PrincipalRiskKernel = {
    name: "PrincipalRiskKernel",
    address: EXISTING_KERNEL,
    blockNumber: 146421164,
    gasUsed: "2699868",
    deployedBytes: kernelArt.deployedBytes,
  };
  console.log(`  [REUSED] PrincipalRiskKernel -> ${EXISTING_KERNEL}`);

  // 2. Fresh v3.1.1 ERC8004IdentityRegistry owned by Principal #1 so factory & repReg wire cleanly
  const idReg = await deploy("ERC8004IdentityRegistry", [wallet.address]);

  // 3. PrincipalAccountFactory wired to constructor-locked v3.1.1 kernel
  const factory = await deploy("PrincipalAccountFactory", [await idReg.getAddress()]);
  await sendCall("idReg.setAccountFactory", idReg, "setAccountFactory", [await factory.getAddress()]);
  await sendCall("factory.setKernelImplementation", factory, "setKernelImplementation", [EXISTING_KERNEL]);

  // 4. TEEAttestationValidator (#29: on-chain quoteHash = keccak256(quote))
  const tee = await deploy("TEEAttestationValidator", [wallet.address, await idReg.getAddress(), 3600]);
  await sendCall("tee.setApprovedMrtd", tee, "setApprovedMrtd", [APPROVED_MRTD_V2, true]);
  await sendCall("tee.setAttestationTtlSec", tee, "setAttestationTtlSec", [30 * 86400]);

  // 5. PrincipalEvolutionGovernor (#27: unconditional graduation checks)
  const governor = await deploy("PrincipalEvolutionGovernor", [
    wallet.address,
    await factory.getAddress(),
    c310.NotarizedRegistry.address,
    await tee.getAddress(),
    await idReg.getAddress(),
    c310.OSTreasuryRouter.address,
    86_400,
    100n,
    2n,
    1n,
  ]);
  await sendCall("governor.setEthUsdFeed", governor, "setEthUsdFeed", [ext.ethUsdFeed]);
  await sendCall("governor.setGraduationTargets", governor, "setGraduationTargets", [
    c310.ERC8004ValidationRegistry.address,
    c310.DriverPackageStore.address,
  ]);

  // 6. SubAgentEscrowDriverV2 (#42: isSettledProof)
  const escrowV2 = await deploy("SubAgentEscrowDriverV2", [
    ext.usdg,
    c310.OSTreasuryRouter.address,
    await idReg.getAddress(),
    await governor.getAddress(),
    10n * 10n ** 6n,
  ]);

  // 7. ERC8004ReputationRegistry (#23: wired to live SubAgentEscrowDriver + v3.1.1 V2)
  const repReg = await deploy("ERC8004ReputationRegistry", [await idReg.getAddress()]);
  await sendCall("repReg.setEscrowDrivers", repReg, "setEscrowDrivers", [
    c310.SubAgentEscrowDriver.address,
    await escrowV2.getAddress(),
  ]);

  // 8. PrincipalOSBondingCurve (#26: Uniswap v4 StateLibrary POOLS_SLOT)
  const bondingCurve = await deploy("PrincipalOSBondingCurve", [
    c310.OSTreasuryRouter.address,
    await governor.getAddress(),
    ext.uniswapV4PoolManager,
    ext.permanentLocker,
    parseEther("1.68"),
    parseEther("4.20"),
  ]);

  // Read-back verification on live Chain 4663
  const DEAD_ADDR = "0x" + "0".repeat(36) + "dead";
  let lockVerified = false;
  try {
    await riskKernel.initializeClone.staticCall(DEAD_ADDR, DEAD_ADDR, 0n);
  } catch (e) {
    lockVerified = String(e.data || e.message).includes("0dc149f0") || String(e.message).includes("AlreadyInitialized");
  }
  const facImpl = await factory.kernelImplementation();
  const mrtdApproved = await tee.approvedMrtds(APPROVED_MRTD_V2);
  const repV1 = await repReg.escrowDriver();
  const repV2 = await repReg.escrowDriverV2();
  const endBal = await provider.getBalance(wallet.address);

  const manifest = {
    network: "Robinhood Chain Mainnet",
    chainId: CHAIN_ID,
    caip2: "eip155:4663",
    rpcUrl: RPC_URL,
    version: "3.1.1-patched-sidecar",
    baseManifest: "deployments/robinhood-mainnet-4663-v3.1.0.json",
    deployedAtUtc: new Date().toISOString(),
    deployFunder: wallet.address,
    totalGasUsed: totalGasUsed.toString(),
    ethSpentThisRun: formatEther(startBal - endBal),
    principal1RemainingEth: formatEther(endBal),
    note: "Side-by-side patched v3.1.1 contracts deployed and wired on Chain 4663 preserving v3.1.0 production registries/principals/liquidity until governance cutover.",
    contracts: deployed,
    wiring,
    verification: {
      templateLockRevertsAlreadyInitialized: lockVerified,
      factoryKernelImplementation: facImpl,
      teeMrtdV2Approved: mrtdApproved,
      repRegEscrowDriver: repV1,
      repRegEscrowDriverV2: repV2,
      v310ExternalLiquidityBridgeStatus: "PENDING_V310_GOVERNOR_QUORUM_100 (evolutionWeight(1)=1, evolutionWeight(2)=0)",
    },
  };
  fs.writeFileSync(OUT_MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`\n=== SAVED ${OUT_MANIFEST_PATH} ===`);
  console.log(`Verification:`, JSON.stringify(manifest.verification, null, 2));
  console.log(`ETH spent this run: ${manifest.ethSpentThisRun} | Principal#1 remaining: ${manifest.principal1RemainingEth}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
