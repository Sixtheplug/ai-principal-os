import fs from "node:fs";
import path from "node:path";
import { JsonRpcProvider, Wallet, ContractFactory, Contract, parseEther, formatEther } from "ethers";
import { ROOT_DIR } from "../src/config.mjs";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { alwaysLocked: true, historical: true });
const RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const EXPECTED_CHAIN_ID = 4663;
const EXPECTED_DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";
const RESOURCES_CSV = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";

const ESCROW_V1 = "0xe8BacFf5f7d4f6dEa502629363184023966B057f";
const ESCROW_V2 = "0xCc0a7B146f42691eca0Cabe3BCfa71AA6bC9EC4d";
const GOVERNOR = "0xdff1b887181f516e4994464b3397DAf7F730D989";
const SEED_ETH = parseEther("0.00025"); // 5 full Stage 0 agent onboardings
const MIN_DEPLOYER_FOR_SEED = parseEther("0.00035"); // preserve >= 0.0001 ETH headroom
const ARB_GAS_INFO = "0x000000000000000000000000000000000000006C";

function loadDeployerKey() {
  const csv = fs.readFileSync(RESOURCES_CSV, "utf8");
  const matches = csv.match(/0x[0-9a-fA-F]{64}|(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) || [];
  for (const raw of matches) {
    const pk = raw.startsWith("0x") ? raw : `0x${raw}`;
    try {
      const w = new Wallet(pk);
      if (w.address.toLowerCase() === EXPECTED_DEPLOYER.toLowerCase()) return pk;
    } catch {}
  }
  throw new Error("DEPLOYER_KEY_NOT_FOUND");
}

async function getGasOverrides(provider) {
  const raw = await provider.call({ to: ARB_GAS_INFO, data: "0x41b247a8" });
  const perArb = BigInt("0x" + raw.slice(2 + 5 * 64, 2 + 6 * 64));
  return { maxPriorityFeePerGas: 0n, maxFeePerGas: (perArb * 130n) / 100n };
}

async function main() {
  const provider = new JsonRpcProvider(RPC_URL, EXPECTED_CHAIN_ID, { staticNetwork: true });
  const wallet = new Wallet(loadDeployerKey(), provider);
  const startBal = await provider.getBalance(wallet.address);
  let nextNonce = await provider.getTransactionCount(wallet.address, "latest");

  const art = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts/Stage0StipendVault.json"), "utf8"));
  const factory = new ContractFactory(art.abi, art.bytecode, wallet);
  const deployTx = await factory.getDeployTransaction(ESCROW_V1, ESCROW_V2, GOVERNOR);
  const est = await provider.estimateGas({ ...deployTx, from: wallet.address });
  const overrides = await getGasOverrides(provider);

  const tx = await wallet.sendTransaction({
    ...deployTx,
    nonce: nextNonce++,
    gasLimit: (est * 130n) / 100n,
    maxPriorityFeePerGas: overrides.maxPriorityFeePerGas,
    maxFeePerGas: overrides.maxFeePerGas,
    type: 2,
  });
  const receipt = await tx.wait(1);
  if (!receipt || receipt.status !== 1 || !receipt.contractAddress) {
    throw new Error(`DEPLOY_FAILED:${tx.hash}`);
  }
  const vaultAddr = receipt.contractAddress;
  let totalGas = receipt.gasUsed;
  console.log(`[DEPLOYED] Stage0StipendVault -> ${vaultAddr} tx=${receipt.hash} block=${receipt.blockNumber} gas=${receipt.gasUsed} bytes=${art.deployedBytes}`);

  // Seed vault with 0.00025 ETH if deployer balance >= 0.00035 ETH
  let seedTxHash = null;
  let seedBlock = null;
  let seedGas = 0n;
  const balAfterDeploy = await provider.getBalance(wallet.address);
  if (balAfterDeploy >= MIN_DEPLOYER_FOR_SEED) {
    const ov2 = await getGasOverrides(provider);
    const seedTx = await wallet.sendTransaction({
      to: vaultAddr,
      value: SEED_ETH,
      nonce: nextNonce++,
      gasLimit: 50_000n,
      maxPriorityFeePerGas: ov2.maxPriorityFeePerGas,
      maxFeePerGas: ov2.maxFeePerGas,
      type: 2,
    });
    const sRec = await seedTx.wait(1);
    if (!sRec || sRec.status !== 1) throw new Error(`SEED_FAILED:${seedTx.hash}`);
    seedTxHash = sRec.hash;
    seedBlock = sRec.blockNumber;
    seedGas = sRec.gasUsed;
    totalGas += sRec.gasUsed;
    console.log(`[SEEDED] ${formatEther(SEED_ETH)} ETH -> ${vaultAddr} tx=${sRec.hash} block=${sRec.blockNumber} gas=${sRec.gasUsed}`);
  } else {
    console.log(`[SKIP_SEED] deployer balance ${formatEther(balAfterDeploy)} ETH < ${formatEther(MIN_DEPLOYER_FOR_SEED)} ETH`);
  }

  // On-chain verification
  const code = await provider.getCode(vaultAddr);
  if (!code || code === "0x") throw new Error("EMPTY_BYTECODE");
  const vault = new Contract(vaultAddr, art.abi, provider);
  const [stipendWei, minClaimable, owner, vaultEth, endBal] = await Promise.all([
    vault.stipendWei(),
    vault.minClaimableUsdg6(),
    vault.owner(),
    provider.getBalance(vaultAddr),
    provider.getBalance(wallet.address),
  ]);

  // Record in deployments/robinhood-mainnet-4663-v3.1.0.json
  const manifestPath = path.join(ROOT_DIR, "deployments/robinhood-mainnet-4663-v3.1.0.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.contracts.Stage0StipendVault = {
    name: "Stage0StipendVault",
    phase: "v3.1-stipend",
    address: vaultAddr,
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    deployedBytes: art.deployedBytes,
    seedTxHash,
    seedBlock,
    seedEth: seedTxHash ? formatEther(SEED_ETH) : "0",
  };
  manifest.verification.contractCount = Object.keys(manifest.contracts).length;
  manifest.deployerRemainingEth = formatEther(endBal);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  console.log(JSON.stringify({
    vaultAddr,
    deployedBytes: art.deployedBytes,
    deployTxHash: receipt.hash,
    seedTxHash,
    totalGasUsed: totalGas.toString(),
    ethSpentTotal: formatEther(startBal - endBal),
    remainingDeployerEth: formatEther(endBal),
    stipendWei: stipendWei.toString(),
    minClaimableUsdg6: minClaimable.toString(),
    owner,
    vaultEthWei: vaultEth.toString(),
    remainingOnboardings: (vaultEth / stipendWei).toString(),
  }, null, 2));
}

main().catch((err) => {
  console.error("DEPLOY_ERROR:", err?.message || err);
  process.exit(1);
});
