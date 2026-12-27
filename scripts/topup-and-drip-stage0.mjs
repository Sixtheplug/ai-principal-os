import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, Contract, formatEther, formatUnits } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: false });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTIVE_MANIFEST = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);

const RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const EXPECTED_CHAIN_ID = 4663;
const P1_ADDRESS = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const USDG = ACTIVE_MANIFEST.externalAnchors?.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const ESCROW_V2 = ACTIVE_MANIFEST.contracts.SubAgentEscrowDriverV2.address;
const STIPEND_VAULT = ACTIVE_MANIFEST.contracts.Stage0StipendVault.address;
const ARB_GAS_INFO = "0x000000000000000000000000000000000000006C";
const DEFAULT_WORKER = "0x99517756da7a66b1d443fd421d1379a354f1f0d3";
const DEFAULT_TARGET_USDG6 = 5_000_000n; // $5.00 USDG
const DEFAULT_CSV = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    worker: DEFAULT_WORKER,
    targetUsdg6: DEFAULT_TARGET_USDG6,
    signerAddr: P1_ADDRESS,
    dryRun: argv.includes("--dry-run"),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--worker" && argv[i + 1]) opts.worker = argv[++i];
    if (argv[i] === "--target" && argv[i + 1]) opts.targetUsdg6 = BigInt(argv[++i]);
    if (argv[i] === "--signer" && argv[i + 1]) opts.signerAddr = argv[++i];
  }
  return opts;
}

function loadSignerKey(targetAddr) {
  if (process.env.PRINCIPAL_PRIVATE_KEY) {
    const w = new Wallet(process.env.PRINCIPAL_PRIVATE_KEY);
    if (w.address.toLowerCase() === targetAddr.toLowerCase()) return process.env.PRINCIPAL_PRIVATE_KEY;
  }
  if (fs.existsSync(DEFAULT_CSV)) {
    const csv = fs.readFileSync(DEFAULT_CSV, "utf8");
    const matches = csv.match(/0x[0-9a-fA-F]{64}|(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) || [];
    for (const raw of matches) {
      const pk = raw.startsWith("0x") ? raw : `0x${raw}`;
      try {
        const w = new Wallet(pk);
        if (w.address.toLowerCase() === targetAddr.toLowerCase()) return pk;
      } catch {}
    }
  }
  return null;
}

async function getGasOverrides(provider) {
  const raw = await provider.call({ to: ARB_GAS_INFO, data: "0x41b247a8" });
  const perArb = BigInt("0x" + raw.slice(2 + 5 * 64, 2 + 6 * 64));
  return { maxPriorityFeePerGas: 0n, maxFeePerGas: (perArb * 130n) / 100n };
}

async function main() {
  const opts = parseArgs();
  const provider = new JsonRpcProvider(RPC_URL, EXPECTED_CHAIN_ID, { staticNetwork: true });
  const escrowV2Abi = [
    "function createEscrowStage0(address subAgentAddr, uint256 subAgentId, uint256 amountUsdg6, bytes32 specHash, uint64 challengeWindowSec, uint256 verifierAgentId, uint64 deliveryDeadline, uint64 disputeTimeoutSec) returns (uint256 escrowId)",
  ];
  const usdg = new Contract(USDG, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], provider);
  const escrow = new Contract(ESCROW_V2, escrowV2Abi, provider);
  const vault = new Contract(STIPEND_VAULT, ["function claimableUsdgOf(address) view returns (uint256)", "function isEligible(address) view returns (bool,uint256,string)", "function dripStipend(address)"], provider);

  const [p1Usdg6, workerEscrowUsdg6, vaultEthWei] = await Promise.all([
    usdg.balanceOf(opts.signerAddr),
    vault.claimableUsdgOf(opts.worker),
    provider.getBalance(STIPEND_VAULT),
  ]);
  const shortfallUsdg6 = workerEscrowUsdg6 >= opts.targetUsdg6 ? 0n : opts.targetUsdg6 - workerEscrowUsdg6;

  if (shortfallUsdg6 > 0n && p1Usdg6 < shortfallUsdg6) {
    console.log(JSON.stringify({
      status: "AWAITING_USDG_TOPUP",
      escrowV2Address: ESCROW_V2,
      stipendVaultAddress: STIPEND_VAULT,
      signerAddress: opts.signerAddr,
      workerAddress: opts.worker,
      currentEscrowUsdg6: workerEscrowUsdg6.toString(),
      currentEscrowUsdg: formatUnits(workerEscrowUsdg6, 6),
      targetUsdg6: opts.targetUsdg6.toString(),
      targetUsdg: formatUnits(opts.targetUsdg6, 6),
      escrowShortfallUsdg6: shortfallUsdg6.toString(),
      escrowShortfallUsdg: formatUnits(shortfallUsdg6, 6),
      signerUsdgBalance6: p1Usdg6.toString(),
      signerUsdgBalance: formatUnits(p1Usdg6, 6),
      topUpNeededUsdg6: (shortfallUsdg6 - p1Usdg6).toString(),
      topUpNeededUsdg: formatUnits(shortfallUsdg6 - p1Usdg6, 6),
      vaultEthBalance: formatEther(vaultEthWei),
      instruction: `Send at least ${formatUnits(shortfallUsdg6 - p1Usdg6, 6)} USDG on Chain 4663 to ${opts.signerAddr}, then re-run: node scripts/topup-and-drip-stage0.mjs`,
    }, null, 2));
    return;
  }

  if (opts.dryRun) {
    console.log(JSON.stringify({ status: "DRY_RUN_READY", escrowV2Address: ESCROW_V2, stipendVaultAddress: STIPEND_VAULT, signerAddress: opts.signerAddr, workerAddress: opts.worker, shortfallUsdg6: shortfallUsdg6.toString() }, null, 2));
    return;
  }

  const pk = loadSignerKey(opts.signerAddr);
  if (!pk) throw new Error(`SIGNER_KEY_NOT_FOUND:${opts.signerAddr}`);
  const wallet = new Wallet(pk, provider);
  let nonce = await provider.getTransactionCount(wallet.address, "latest");

  async function send(label, to, data) {
    const est = await provider.estimateGas({ to, data, from: wallet.address });
    const ov = await getGasOverrides(provider);
    const tx = await wallet.sendTransaction({
      to, data, nonce: nonce++,
      gasLimit: (est * 130n) / 100n,
      maxPriorityFeePerGas: ov.maxPriorityFeePerGas,
      maxFeePerGas: ov.maxFeePerGas,
      type: 2,
    });
    const rec = await tx.wait(1);
    if (!rec || rec.status !== 1) throw new Error(`TX_FAILED:${label}:${tx.hash}`);
    return rec;
  }

  let approveTx = null, fundTx = null, dripTx = null;
  if (shortfallUsdg6 > 0n) {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 86400);
    approveTx = (await send("approve", USDG, usdg.interface.encodeFunctionData("approve", [ESCROW_V2, shortfallUsdg6]))).hash;
    fundTx = (await send("createEscrowStage0", ESCROW_V2, escrow.interface.encodeFunctionData("createEscrowStage0", [
      opts.worker,
      0n,
      shortfallUsdg6,
      "0x" + "0".repeat(64),
      3600n,
      0n,
      deadline,
      86400n,
    ]))).hash;
  }
  const [eligible, claimableUsdg6, reason] = await vault.isEligible(opts.worker);
  if (eligible) {
    dripTx = (await send("dripStipend", STIPEND_VAULT, vault.interface.encodeFunctionData("dripStipend", [opts.worker]))).hash;
  }

  console.log(JSON.stringify({
    status: dripTx ? "FUNDED_AND_DRIPPED" : "FUNDED_NOT_ELIGIBLE",
    workerAddress: opts.worker,
    shortfallFundedUsdg: formatUnits(shortfallUsdg6, 6),
    eligible,
    claimableUsdg: formatUnits(claimableUsdg6, 6),
    reason,
    approveTx,
    fundTx,
    dripTx,
  }, null, 2));
}

main().catch((err) => {
  console.error("TOPUP_ERROR:", err?.message || err);
  process.exit(1);
});
