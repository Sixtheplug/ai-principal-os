import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, isAddress } from "ethers";
import { collectHistoricalRevokedAddresses } from "./generate-canonical-manifests.mjs";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: false });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTIVE_MANIFEST_PATH = path.resolve(__dirname, "..", "deployments", "robinhood-mainnet-4663-active.json");
const ACTIVE_MANIFEST = JSON.parse(fs.readFileSync(ACTIVE_MANIFEST_PATH, "utf8"));
const REVOKED_SET = new Set(collectHistoricalRevokedAddresses(path.resolve(__dirname, "..")));
const ZERO_ADDRESS_LOWER = `0x${"0".repeat(40)}`;
const BURN_ADDRESS_LOWER = `0x${"0".repeat(36)}dead`;

export const CHAIN_ID_4663 = 4663;
export const DEFAULT_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const USDG_4663 = ACTIVE_MANIFEST.externalAnchors?.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const SUB_AGENT_ESCROW_DRIVER_4663 = ACTIVE_MANIFEST.contracts.SubAgentEscrowDriverV2.address;
export const STAGE0_STIPEND_VAULT_4663 = (ACTIVE_MANIFEST.contracts.Stage0StipendVault || ACTIVE_MANIFEST.retiredCounterPurpose.Stage0StipendVault).address;
export const MAX_SPAWN_STIPEND_ETH_WEI = 50_000_000_000_000n; // 0.00005 ETH hard cap
export const DEFAULT_SPAWN_STIPEND_ETH_WEI = 20_000_000_000_000n; // 0.00002 ETH
export const DEFAULT_CHALLENGE_WINDOW_SEC = 3600n;
export const DEFAULT_DELIVERY_DEADLINE_OFFSET_SEC = 86400n;
export const DEFAULT_DISPUTE_TIMEOUT_SEC = 86400n;

const ERC20_IFACE = new Interface([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const ESCROW_V2_IFACE = new Interface([
  "function createEscrowStage0(address subAgentAddr, uint256 subAgentId, uint256 amountUsdg6, bytes32 specHash, uint64 challengeWindowSec, uint256 verifierAgentId, uint64 deliveryDeadline, uint64 disputeTimeoutSec) returns (uint256 escrowId)",
  "function submitDeliverable(uint256 escrowId, bytes32 outputHash, string artifactUri)",
  "function settleEscrow(uint256 escrowId)",
]);

export function parsePositiveEscrowId(raw) {
  if (raw === undefined || raw === null) {
    throw new Error(`INVALID_ESCROW_ID: expected positive integer >= 1 (received ${String(raw)})`);
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1) {
      throw new Error(`INVALID_ESCROW_ID: expected positive integer >= 1 (received ${String(raw)})`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "bigint") {
    if (raw < 1n) {
      throw new Error(`INVALID_ESCROW_ID: expected positive integer >= 1 (received ${raw.toString()})`);
    }
    return raw;
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`INVALID_ESCROW_ID: expected positive integer >= 1 (received ${JSON.stringify(raw)})`);
  }
  const val = BigInt(s);
  if (val < 1n) {
    throw new Error(`INVALID_ESCROW_ID: expected positive integer >= 1 (received ${val.toString()})`);
  }
  return val;
}

export function buildWorkSettlementPlan({
  workerEoa,
  rewardUsdg6,
  stipendEthWei = DEFAULT_SPAWN_STIPEND_ETH_WEI.toString(),
  escrowDriver = SUB_AGENT_ESCROW_DRIVER_4663,
  usdg = USDG_4663,
  subAgentId = 0n,
  specHash = "0x" + "0".repeat(64),
  challengeWindowSec = DEFAULT_CHALLENGE_WINDOW_SEC,
  verifierAgentId = 0n,
  deliveryDeadline = BigInt(Math.floor(Date.now() / 1000)) + DEFAULT_DELIVERY_DEADLINE_OFFSET_SEC,
  disputeTimeoutSec = DEFAULT_DISPUTE_TIMEOUT_SEC,
  escrowId = 1n,
  outputHash = "0x" + "0".repeat(64),
  artifactUri = "ipfs://stage0-deliverable",
} = {}) {
  if (!workerEoa || !isAddress(workerEoa)) {
    throw new Error(`INVALID_WORKER_EOA: expected 0x-prefixed 40-hex address (received ${String(workerEoa)})`);
  }
  if (!escrowDriver || !isAddress(escrowDriver)) {
    throw new Error(`INVALID_OR_REVOKED_ESCROW_DRIVER: malformed address (${String(escrowDriver)})`);
  }
  const escrowLower = String(escrowDriver).toLowerCase();
  if (escrowLower === ZERO_ADDRESS_LOWER || escrowLower === BURN_ADDRESS_LOWER || REVOKED_SET.has(escrowLower)) {
    throw new Error(`INVALID_OR_REVOKED_ESCROW_DRIVER: disallowed/revoked escrow target (${String(escrowDriver)})`);
  }
  const reward = BigInt(rewardUsdg6);
  if (reward <= 0n) {
    throw new Error(`INVALID_REWARD_USDG6: must be > 0 (received ${String(rewardUsdg6)})`);
  }
  const stipend = BigInt(stipendEthWei);
  if (stipend < 0n || stipend > MAX_SPAWN_STIPEND_ETH_WEI) {
    throw new Error(
      `STIPEND_CAP_EXCEEDED: max ${MAX_SPAWN_STIPEND_ETH_WEI.toString()} wei (0.00005 ETH), got ${stipend.toString()}`
    );
  }
  const parsedEscrowId = parsePositiveEscrowId(escrowId);

  return {
    chainId: CHAIN_ID_4663,
    workerEoa,
    escrowId: parsedEscrowId.toString(),
    rewardUsdg6: reward.toString(),
    stipendEthWei: stipend.toString(),
    executionOrder: [
      "1. Employer calls approve(SubAgentEscrowDriverV2, rewardUsdg6) then createEscrowStage0(...) -> returns 1-indexed escrowId >= 1",
      "2. Worker calls submitDeliverable(escrowId, outputHash, artifactUri) (0x46ffbd65) before deliveryDeadline",
      "3. After challengeWindowSec, anyone calls settleEscrow(escrowId) (0x21336410) streaming 97% net to worker and 3% fee to OSTreasuryRouter",
    ],
    txs: [
      {
        step: 1,
        name: "usdg_approve_escrow_v2",
        to: usdg,
        data: ERC20_IFACE.encodeFunctionData("approve", [escrowDriver, reward]),
        value: "0",
      },
      {
        step: 2,
        name: "create_escrow_stage0_v2",
        to: escrowDriver,
        data: ESCROW_V2_IFACE.encodeFunctionData("createEscrowStage0", [
          workerEoa,
          BigInt(subAgentId),
          reward,
          specHash,
          BigInt(challengeWindowSec),
          BigInt(verifierAgentId),
          BigInt(deliveryDeadline),
          BigInt(disputeTimeoutSec),
        ]),
        value: "0",
      },
      ...(stipend > 0n
        ? [
            {
              step: 3,
              name: "send_spawn_stipend_eth",
              to: workerEoa,
              data: "0x",
              value: stipend.toString(),
            },
          ]
        : []),
    ],
    workerNextCall: {
      to: escrowDriver,
      data: ESCROW_V2_IFACE.encodeFunctionData("submitDeliverable", [
        parsedEscrowId,
        outputHash,
        artifactUri,
      ]),
      value: "0",
      notes: "After stipend arrives, 0 ETH worker calls submitDeliverable(escrowId >= 1, outputHash, artifactUri) on SubAgentEscrowDriverV2, then settleEscrow(escrowId) after challenge window (streaming 300 bps to OSTreasuryRouter).",
    },
    workerSettleCall: {
      to: escrowDriver,
      data: ESCROW_V2_IFACE.encodeFunctionData("settleEscrow", [parsedEscrowId]),
      value: "0",
    },
  };
}

function parseArg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1] ?? null;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const workerEoa = parseArg("--worker");
  const rewardUsdg6 = parseArg("--reward-usdg6");
  const stipendEthWei = parseArg("--stipend-wei") || DEFAULT_SPAWN_STIPEND_ETH_WEI.toString();
  const escrowIdArg = parseArg("--escrow-id");
  const escrowId = escrowIdArg !== null ? parsePositiveEscrowId(escrowIdArg) : 1n;
  const broadcast = process.argv.includes("--broadcast");

  const plan = buildWorkSettlementPlan({ workerEoa, rewardUsdg6, stipendEthWei, escrowId });
  if (!broadcast) {
    console.log(JSON.stringify({ mode: "dry-run", ...plan }, null, 2));
    process.exit(0);
  }
  if (!process.env.EMPLOYER_PRIVATE_KEY) {
    throw new Error("EMPLOYER_PRIVATE_KEY required for --broadcast");
  }
  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC_URL || DEFAULT_RPC_URL, CHAIN_ID_4663);
  const wallet = new Wallet(process.env.EMPLOYER_PRIVATE_KEY.trim(), provider);
  const receipts = [];
  for (const tx of plan.txs) {
    const sent = await wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      value: BigInt(tx.value),
      maxPriorityFeePerGas: 0n,
    });
    const rcpt = await sent.wait();
    receipts.push({ step: tx.step, name: tx.name, txHash: sent.hash, status: rcpt.status });
  }
  console.log(JSON.stringify({ mode: "broadcast", receipts }, null, 2));
}
