#!/usr/bin/env node
/**
 * ORDER-0010 Task 1: Constructor-wired ERC8004ReputationRegistry deploy script.
 *
 * Wires ALL 4 immutables/initial proof drivers atomically at construction time
 * (zero v3.1.0 Governor quorum blocker — identical pattern to ExternalLiquidityBridgeDriver #28):
 *   - identityRegistry_: active v3.1.0 ERC8004IdentityRegistry (0x29C2D5d592288ac73284e191A1396606AD1dD9A8)
 *   - escrowDriver_:     active v3.1.0 SubAgentEscrowDriver
 *   - escrowDriverV2_:   active v3.1.1 SubAgentEscrowDriverV2
 *   - x402ProofDriver_:  active v3.1.1 X402SettlementProofDriver
 *
 * Default: DRY-RUN (zero gas, zero on-chain writes). Pass --broadcast ONLY after approval.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACTIVE_MANIFEST = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");
const CSV_PATH = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const BROADCAST = process.argv.includes("--broadcast");

async function main() {
  const active = JSON.parse(fs.readFileSync(ACTIVE_MANIFEST, "utf8"));
  const c = active.contracts;
  const idRegAddr = c.ERC8004IdentityRegistry.address;
  const escrowV1Addr = c.SubAgentEscrowDriver.address;
  const escrowV2Addr = c.SubAgentEscrowDriverV2.address;
  const x402DriverAddr = c.X402SettlementProofDriver.address;

  const repArt = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "ERC8004ReputationRegistry.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(active.rpcUrl, active.chainId);
  const fee = await provider.getFeeData();
  const maxFeePerGas = ((fee.gasPrice || 20_000_000n) * 130n) / 100n;
  const p1Bal = await provider.getBalance(PRINCIPAL_1);

  if (!BROADCAST) {
    const estDeployGas = 880_000n;
    console.log(JSON.stringify({
      mode: "DRY_RUN_NO_BROADCAST",
      constructorArgs: {
        identityRegistry_: idRegAddr,
        escrowDriver_: escrowV1Addr,
        escrowDriverV2_: escrowV2Addr,
        x402ProofDriver_: x402DriverAddr,
      },
      principal1BalanceEth: ethers.formatEther(p1Bal),
      estimatedDeployGas: estDeployGas.toString(),
      estimatedTotalEthMax: ethers.formatEther(estDeployGas * maxFeePerGas),
      note: "Zero quorum blocker: all 3 proof drivers are wired atomically inside constructor.",
    }, null, 2));
    return;
  }

  const csv = fs.readFileSync(CSV_PATH, "utf8");
  const key = [...new Set(csv.match(/0x[0-9a-fA-F]{64}/g) || [])].find((k) => {
    try { return new ethers.Wallet(k).address.toLowerCase() === PRINCIPAL_1.toLowerCase(); } catch { return false; }
  });
  if (!key) throw new Error("PRINCIPAL_1_KEY_NOT_FOUND");
  const wallet = new ethers.Wallet(key, provider);
  const fac = new ethers.ContractFactory(repArt.abi, repArt.bytecode, wallet);
  const dtx = await fac.getDeployTransaction(idRegAddr, escrowV1Addr, escrowV2Addr, x402DriverAddr);
  const est = await provider.estimateGas({ ...dtx, from: wallet.address });
  const tx = await wallet.sendTransaction({
    ...dtx,
    gasLimit: (est * 130n) / 100n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas,
    type: 2,
  });
  const receipt = await tx.wait(1);
  if (!receipt || receipt.status !== 1) throw new Error("DEPLOY_FAILED");
  const rep = new ethers.Contract(receipt.contractAddress, repArt.abi, provider);
  const [gotId, gotV1, gotV2, gotX] = await Promise.all([
    rep.identityRegistry(),
    rep.escrowDriver(),
    rep.escrowDriverV2(),
    rep.x402ProofDriver(),
  ]);
  console.log(JSON.stringify({
    mode: "BROADCAST_CONFIRMED",
    address: receipt.contractAddress,
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    verified: { identityRegistry: gotId, escrowDriver: gotV1, escrowDriverV2: gotV2, x402ProofDriver: gotX },
  }, null, 2));
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
