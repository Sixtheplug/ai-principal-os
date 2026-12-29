#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";

enforceBroadcastGuard(import.meta.url, { historical: false });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACTIVE_PATH = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function toRfc4648Base32(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function buildPrincipal1ReanchorPlan({
  agentId = 1,
  encryptionKeyHex = crypto.createHash("sha256").update("principal-1-order-0075-baseline-v320").digest("hex"),
} = {}) {
  const active = JSON.parse(fs.readFileSync(ACTIVE_PATH, "utf8"));
  const stateAnchor = active.contracts.StateAnchor.address;
  const stateObj = {
    schema: "principal-continuity-v1",
    agentId,
    version: active.version,
    chainId: active.chainId,
    activeContractCount: Object.keys(active.contracts).length,
    sovereignAccount: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
    epochTarget: 2,
    note: "ORDER-0075 valid RFC 4648 base32 CIDv1 baseline re-anchor (#443)",
  };
  const plaintext = Buffer.from(JSON.stringify(stateObj), "utf8");
  const stateRoot = "0x" + crypto.createHash("sha256").update(plaintext).digest("hex");
  const codeHash = "0x" + crypto.createHash("sha256").update("ai-principal-os@3.2.0").digest("hex");
  const key = Buffer.from(encryptionKeyHex.replace(/^0x/i, ""), "hex");
  const iv = crypto.createHash("sha256").update(plaintext).digest().subarray(0, 12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const cipherDigest = crypto.createHash("sha256").update(iv).update(authTag).update(ciphertext).digest();
  const memoryCid = `ipfs://bafybei${toRfc4648Base32(cipherDigest).slice(0, 52)}`;
  const traceCid = `ipfs://bafybei${toRfc4648Base32(Buffer.from(stateRoot.slice(2), "hex")).slice(0, 52)}`;

  const iface = new ethers.Interface([
    "function anchorState(uint256 agentId, bytes32 stateRoot, bytes32 codeHash, string memoryCid, string traceCid) returns (uint64 epoch)",
  ]);
  const data = iface.encodeFunctionData("anchorState", [agentId, stateRoot, codeHash, memoryCid, traceCid]);
  return {
    agentId,
    stateAnchor,
    stateRoot,
    codeHash,
    memoryCid,
    traceCid,
    cidValidRfc4648: /^ipfs:\/\/baf[a-z2-7]{10,}$/.test(memoryCid) && /^ipfs:\/\/baf[a-z2-7]{10,}$/.test(traceCid),
    selector: data.slice(0, 10),
    data,
    encryptedBundle: {
      version: "continuity-v1",
      ivHex: iv.toString("hex"),
      authTagHex: authTag.toString("hex"),
      ciphertextB64: ciphertext.toString("base64"),
      stateRoot,
      memoryCid,
      traceCid,
    },
  };
}

async function main() {
  const execute = process.argv.includes("--execute") || process.argv.includes("--broadcast");
  if (execute && process.env.ORDER_0075_APPROVED !== "1") {
    throw new Error("ORDER_0075_NOT_APPROVED: set ORDER_0075_APPROVED=1 to broadcast after human oversight");
  }
  const active = JSON.parse(fs.readFileSync(ACTIVE_PATH, "utf8"));
  const plan = buildPrincipal1ReanchorPlan();
  const provider = new ethers.JsonRpcProvider(active.rpcUrl, active.chainId);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? 30_000_000n;
  const estGas = await provider.estimateGas({
    from: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
    to: plan.stateAnchor,
    data: plan.data,
  });
  const estCostWei = estGas * gasPrice;

  if (!execute) {
    console.log(JSON.stringify({
      mode: "dry-run",
      order: "ORDER-0075",
      issue: 443,
      stateAnchor: plan.stateAnchor,
      agentId: plan.agentId,
      memoryCid: plan.memoryCid,
      traceCid: plan.traceCid,
      cidValidRfc4648: plan.cidValidRfc4648,
      stateRoot: plan.stateRoot,
      selector: plan.selector,
      estimatedGas: estGas.toString(),
      gasPriceWei: gasPrice.toString(),
      estimatedCostEth: ethers.formatEther(estCostWei),
    }, null, 2));
    return;
  }

  const pk = process.env.PRINCIPAL1_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("PRINCIPAL1_PRIVATE_KEY required for --execute");
  const wallet = new ethers.Wallet(pk, provider);
  const tx = await wallet.sendTransaction({ to: plan.stateAnchor, data: plan.data, gasLimit: (estGas * 12n) / 10n });
  const receipt = await tx.wait();
  console.log(JSON.stringify({ ok: true, txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error("ERROR:", err?.message || err);
    process.exit(1);
  });
}
