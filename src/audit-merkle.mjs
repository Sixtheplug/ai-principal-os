import fs from "node:fs";
import path from "node:path";
import { keccak256, toUtf8Bytes, solidityPackedKeccak256 } from "ethers";

function canonicalJson(obj) {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return `[${obj.map(canonicalJson).join(",")}]`;
  }
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function hashAuditLeaf(label, payload) {
  return keccak256(toUtf8Bytes(`${label}:${canonicalJson(payload)}`));
}

function hashPair(a, b) {
  const [left, right] = a.toLowerCase() <= b.toLowerCase() ? [a, b] : [b, a];
  return solidityPackedKeccak256(["bytes32", "bytes32"], [left, right]);
}

/**
 * Builds an EIP-7623-compliant 32-byte Merkle root over a full decision cycle
 * (marketSnapshot, modelDigest, riskCheck, executionFill) so only 32 bytes are
 * committed onchain while the full transcript lives in offchain DA storage.
 */
export function buildDecisionCycleMerkle({
  marketSnapshot,
  modelDigest,
  riskCheck,
  executionFill,
}) {
  const leaves = [
    { label: "marketSnapshot", hash: hashAuditLeaf("marketSnapshot", marketSnapshot) },
    { label: "modelDigest", hash: hashAuditLeaf("modelDigest", modelDigest) },
    { label: "riskCheck", hash: hashAuditLeaf("riskCheck", riskCheck) },
    { label: "executionFill", hash: hashAuditLeaf("executionFill", executionFill) },
  ];

  const n01 = hashPair(leaves[0].hash, leaves[1].hash);
  const n23 = hashPair(leaves[2].hash, leaves[3].hash);
  const root = hashPair(n01, n23);

  const proofs = {
    marketSnapshot: [leaves[1].hash, n23],
    modelDigest: [leaves[0].hash, n23],
    riskCheck: [leaves[3].hash, n01],
    executionFill: [leaves[2].hash, n01],
  };

  return { root, leaves, proofs };
}

export function verifyMerkleProof(leafHash, proof, expectedRoot) {
  let acc = leafHash;
  for (const sibling of proof) {
    acc = hashPair(acc, sibling);
  }
  return acc.toLowerCase() === expectedRoot.toLowerCase();
}

export function appendOffchainDA(logPath, record) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${canonicalJson(record)}\n`, "utf8");
}
