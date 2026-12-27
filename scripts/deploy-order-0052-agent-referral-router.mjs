#!/usr/bin/env node
/**
 * scripts/deploy-order-0052-agent-referral-router.mjs
 *
 * Single-contract deployment script for patched AgentReferralRouter (#330, #340).
 * Defaults to --dry-run. Only broadcasts when invoked with --execute.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, ContractFactory, Contract, formatEther } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const CHAIN_ID = 4663;
const CSV_PATH = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const SUPERSEDED_ORDER_0049 = "0xd27912DbB37c2f5F8BB7C644F9d9fc6A86fBc0D2";

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const c = active.contracts || {};
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const ESCROW_V2 = c.SubAgentEscrowDriverV2?.address || "0xBC6b81767e561a82a444E31c508A385b996ee679";
const X402_DRIVER = c.X402SettlementProofDriver?.address || "0x09F43b33d0C6b582ea94AD91499ae1FeeaA990e7";
const SHARE_BPS = 1000;
const WINDOW_SEC = 7_776_000;

const execute = process.argv.includes("--execute");

function loadKeyFromCsv(targetAddr) {
  const csv = fs.readFileSync(CSV_PATH, "utf8");
  const lower = targetAddr.toLowerCase();
  for (const line of csv.split(/\r?\n/)) {
    if (!line.toLowerCase().includes(lower)) continue;
    const m = line.match(/0x[0-9a-fA-F]{64}/);
    if (m) return m[0];
  }
  throw new Error(`Private key for ${targetAddr} not found in CSV`);
}

async function main() {
  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "AgentReferralRouter.json"), "utf8"));
  const ctorArgs = [USDG, ESCROW_V2, X402_DRIVER, SHARE_BPS, WINDOW_SEC];
  const deployedByteLen = art.deployedBytecode.replace(/^0x/, "").length / 2;

  if (!execute) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "dry-run",
          order: "ORDER-0052",
          chainId: CHAIN_ID,
          contract: "AgentReferralRouter",
          supersededOrder0049: SUPERSEDED_ORDER_0049,
          constructorArgs: ctorArgs,
          expectedDeployedBytes: deployedByteLen,
          note: "Pass --execute after explicit human oversight approval (#340).",
        },
        null,
        2
      )
    );
    return;
  }

  const pk = loadKeyFromCsv(PRINCIPAL_1);
  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error("Wallet address mismatch");
  }

  const balBefore = await provider.getBalance(wallet.address);
  const feeData = await provider.getFeeData();
  const maxFeePerGas = feeData.maxFeePerGas || 20_000_000n;
  const factory = new ContractFactory(art.abi, art.bytecode, wallet);

  const contract = await factory.deploy(...ctorArgs, {
    maxFeePerGas,
    maxPriorityFeePerGas: 0n,
  });
  const deployTx = contract.deploymentTransaction();
  const receipt = await deployTx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`Deployment reverted: ${deployTx.hash}`);
  }

  const address = await contract.getAddress();
  const onchainCode = await provider.getCode(address);
  const onchainBytes = onchainCode.replace(/^0x/, "").length / 2;

  const reader = new Contract(address, art.abi, provider);
  const [usdgOn, escrowOn, x402On, shareOn, windowOn] = await Promise.all([
    reader.usdg(),
    reader.escrowProofDriver(),
    reader.x402ProofDriver(),
    reader.shareBpsOfFee(),
    reader.windowSec(),
  ]);

  if (
    usdgOn.toLowerCase() !== USDG.toLowerCase() ||
    escrowOn.toLowerCase() !== ESCROW_V2.toLowerCase() ||
    x402On.toLowerCase() !== X402_DRIVER.toLowerCase() ||
    Number(shareOn) !== SHARE_BPS ||
    Number(windowOn) !== WINDOW_SEC ||
    onchainBytes === 0
  ) {
    throw new Error("Post-deploy immutable verification failed");
  }

  const balAfter = await provider.getBalance(wallet.address);
  const manifest = {
    order: "ORDER-0052",
    issue: "#330",
    oversightIssue: "#340",
    chainId: CHAIN_ID,
    deployer: wallet.address,
    deployedAtUtc: new Date().toISOString(),
    supersededOrder0049: SUPERSEDED_ORDER_0049,
    contracts: {
      AgentReferralRouter: {
        contract: "AgentReferralRouter",
        address,
        txHash: receipt.hash,
        blockNumber: Number(receipt.blockNumber),
        gasUsed: receipt.gasUsed.toString(),
        status: receipt.status,
        deployedBytes: onchainBytes,
        constructorArgs: ctorArgs,
      },
    },
    verification: {
      usdg: usdgOn,
      escrowProofDriver: escrowOn,
      x402ProofDriver: x402On,
      shareBpsOfFee: Number(shareOn),
      windowSec: Number(windowOn),
      escrowStatusSettledConstant: 4,
      usesComputeCeilFee: true,
    },
    ethSpent: formatEther(balBefore - balAfter),
    remainingBalanceEth: formatEther(balAfter),
  };

  const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0052.json");
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n");
  console.log(JSON.stringify({ ok: true, manifest }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
