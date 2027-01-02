import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, Contract, Interface, formatEther, formatUnits } from "ethers";
import { ROOT_DIR } from "../src/config.mjs";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, {
  historical: false,
  allowScheduledCiWorkflow: "Stage 0 Stipend Keeper",
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTIVE_MANIFEST = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);

function manifestAddr(name) {
  return (
    ACTIVE_MANIFEST.contracts?.[name]?.address ||
    ACTIVE_MANIFEST.decommissionedLegacyDuplicates?.[name]?.address ||
    ACTIVE_MANIFEST.retiredCounterPurpose?.[name]?.address ||
    ACTIVE_MANIFEST.stagedOffchainPendingLiveDemand?.[name]?.address ||
    null
  );
}

export const DEFAULT_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const EXPECTED_CHAIN_ID = 4663;
export const DEFAULT_ESCROW_V1 = manifestAddr("SubAgentEscrowDriver");
export const DEFAULT_ESCROW_V2 = manifestAddr("SubAgentEscrowDriverV2");
export const DEFAULT_STIPEND_VAULT = manifestAddr("Stage0StipendVault");
export const ARB_GAS_INFO = "0x000000000000000000000000000000000000006C";

export const ESCROW_V2_ABI = [
  "event EscrowCreated(uint256 indexed escrowId, uint256 indexed payerAgentId, uint256 indexed subAgentId, uint256 amountUsdg6, bytes32 specHash, uint64 challengeWindowSec, uint256 verifierAgentId)",
  "event EscrowSettled(uint256 indexed escrowId, uint256 netToSubAgentUsdg6, uint256 treasuryFeeUsdg6)",
  "function escrows(uint256) view returns (address payer, address subAgent, address verifier, uint256 subAgentId, uint256 verifierAgentId, uint256 amountUsdg6, uint256 disputeBondUsdg6, bytes32 specHash, bytes32 outputHash, bytes32 reasonHash, uint64 challengeWindowSec, uint64 submittedAt, uint64 deliveryDeadline, uint64 disputedAt, uint64 disputeTimeoutSec, uint8 status)",
];
const VAULT_ABI = [
  "function isEligible(address worker) view returns (bool eligible, uint256 claimableUsdg6, string reason)",
  "function dripStipend(address worker)",
  "function stipendWei() view returns (uint256)",
];

export const ESCROW_V2_CREATED_TOPIC0 = new Interface(ESCROW_V2_ABI).getEvent("EscrowCreated").topicHash;
export const ESCROW_V2_SETTLED_TOPIC0 = new Interface(ESCROW_V2_ABI).getEvent("EscrowSettled").topicHash;

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    broadcast: argv.includes("--broadcast"),
    dryRun: !argv.includes("--broadcast") || argv.includes("--dry-run"),
    workers: [],
    lookbackBlocks: 20_000,
    rpcUrl: process.env.ROBINHOOD_RPC_URL || DEFAULT_RPC_URL,
    escrowAddr: process.env.ESCROW_V2_ADDRESS || process.env.ESCROW_V1_ADDRESS || DEFAULT_ESCROW_V2,
    vaultAddr: process.env.STAGE0_STIPEND_VAULT_ADDRESS || DEFAULT_STIPEND_VAULT,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workers" && argv[i + 1]) {
      opts.workers = argv[++i].split(",").map((w) => w.trim()).filter(Boolean);
    } else if (a === "--lookback" && argv[i + 1]) {
      opts.lookbackBlocks = Math.max(1, Number(argv[++i]) || 20_000);
    } else if (a === "--rpc" && argv[i + 1]) {
      opts.rpcUrl = argv[++i];
    } else if (a === "--escrow" && argv[i + 1]) {
      opts.escrowAddr = argv[++i];
    } else if (a === "--vault" && argv[i + 1]) {
      opts.vaultAddr = argv[++i];
    }
  }
  return opts;
}

const vaultIface = new Interface(VAULT_ABI);
export function encodeDripCalldata(worker) {
  return vaultIface.encodeFunctionData("dripStipend", [worker]);
}

async function getGasOverrides(provider) {
  const raw = await provider.call({ to: ARB_GAS_INFO, data: "0x41b247a8" });
  const perArb = BigInt("0x" + raw.slice(2 + 5 * 64, 2 + 6 * 64));
  return { maxPriorityFeePerGas: 0n, maxFeePerGas: (perArb * 130n) / 100n };
}

export async function runKeeper(opts = parseArgs()) {
  const provider = new JsonRpcProvider(opts.rpcUrl, EXPECTED_CHAIN_ID, { staticNetwork: true });
  const escrow = new Contract(opts.escrowAddr, ESCROW_V2_ABI, provider);
  const vault = new Contract(opts.vaultAddr, VAULT_ABI, provider);

  const candidates = new Set(opts.workers.map((w) => w.toLowerCase()));
  let latestBlock = null;
  let fromBlock = null;
  let scannedLogs = 0;

  if (candidates.size === 0) {
    latestBlock = await provider.getBlockNumber();
    fromBlock = Math.max(0, latestBlock - opts.lookbackBlocks);
    try {
      const [createdLogs, settledLogs] = await Promise.all([
        escrow.queryFilter(escrow.filters.EscrowCreated(), fromBlock, latestBlock),
        escrow.queryFilter(escrow.filters.EscrowSettled(), fromBlock, latestBlock),
      ]);
      const escrowIds = new Set();
      scannedLogs = createdLogs.length + settledLogs.length;
      for (const l of [...createdLogs, ...settledLogs]) {
        if (l.args?.escrowId !== undefined) escrowIds.add(l.args.escrowId);
      }
      for (const id of escrowIds) {
        const rec = await escrow.escrows(id);
        const workerAddr = String(rec?.subAgent || "").toLowerCase();
        if (/^0x[0-9a-f]{40}$/.test(workerAddr) && !/^0x0{40}$/.test(workerAddr)) {
          candidates.add(workerAddr);
        }
      }
    } catch (e) {
      console.error(`LOG_SCAN_WARNING: ${e?.message || e}`);
    }
  }

  const [vaultBalWei, stipendWei] = await Promise.all([
    provider.getBalance(opts.vaultAddr),
    vault.stipendWei(),
  ]);

  const checked = [];
  const eligible = [];
  for (const worker of candidates) {
    const [ok, claimableUsdg6, reason] = await vault.isEligible(worker);
    const data = encodeDripCalldata(worker);
    const row = {
      worker,
      eligible: ok,
      claimableUsdg6: claimableUsdg6.toString(),
      claimableUsdg: formatUnits(claimableUsdg6, 6),
      reason,
      unsignedTx: ok
        ? { chainId: EXPECTED_CHAIN_ID, to: opts.vaultAddr, data, value: "0", gasLane: "maxPriorityFeePerGas=0" }
        : null,
    };
    checked.push(row);
    if (ok) eligible.push(row);
  }

  const broadcasted = [];
  if (opts.broadcast && !opts.dryRun && eligible.length > 0) {
    const pk = process.env.KEEPER_PRIVATE_KEY;
    if (!pk) throw new Error("KEEPER_PRIVATE_KEY_REQUIRED_FOR_BROADCAST");
    const wallet = new Wallet(pk, provider);
    let nonce = await provider.getTransactionCount(wallet.address, "latest");
    for (const item of eligible) {
      const ov = await getGasOverrides(provider);
      const est = await provider.estimateGas({ to: opts.vaultAddr, data: item.unsignedTx.data, from: wallet.address });
      const tx = await wallet.sendTransaction({
        to: opts.vaultAddr,
        data: item.unsignedTx.data,
        nonce: nonce++,
        gasLimit: (est * 130n) / 100n,
        maxPriorityFeePerGas: ov.maxPriorityFeePerGas,
        maxFeePerGas: ov.maxFeePerGas,
        type: 2,
      });
      const rec = await tx.wait(1);
      broadcasted.push({ worker: item.worker, txHash: rec.hash, status: rec.status, gasUsed: rec.gasUsed.toString() });
    }
  }

  return {
    mode: opts.broadcast && !opts.dryRun ? "BROADCAST" : "DRY_RUN",
    chainId: EXPECTED_CHAIN_ID,
    escrowAddr: opts.escrowAddr,
    vaultAddr: opts.vaultAddr,
    vaultBalanceEth: formatEther(vaultBalWei),
    stipendEth: formatEther(stipendWei),
    remainingOnboardings: stipendWei > 0n ? (vaultBalWei / stipendWei).toString() : "0",
    latestBlock,
    fromBlock,
    scannedLogs,
    candidatesChecked: checked.length,
    eligibleCount: eligible.length,
    checked,
    broadcasted,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runKeeper(parseArgs())
    .then((out) => console.log(JSON.stringify(out, null, 2)))
    .catch((err) => {
      console.error("KEEPER_ERROR:", err?.message || err);
      process.exit(1);
    });
}
