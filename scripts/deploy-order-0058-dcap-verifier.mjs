#!/usr/bin/env node
/**
 * scripts/deploy-order-0058-dcap-verifier.mjs
 *
 * Approved ORDER-0058 (#351, #368) 2-tx Chain 4663 rollout:
 * - Tx 1: deploy fresh IntelTDXDCAPVerifier owned directly by active v3.1.1 PrincipalEvolutionGovernor
 * - Tx 2: re-wire TEEAttestationValidator.setDcapVerifier(newDcap) from Principal #1
 *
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
const P256_PRECOMPILE = "0x0000000000000000000000000000000000000100";

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const c = active.contracts || {};
const GOV = c.PrincipalEvolutionGovernor?.address || "0xF5cF34DeE6555606d33133859Dd21508FCEE016b";
const TEE_VALIDATOR = c.TEEAttestationValidator?.address || "0x589b211351AEEeb10e991a59a8247037Ad5624a5";
const SUPERSEDED_DCAP = c.IntelTDXDCAPVerifier?.address || "0x6ebe09b4deB346403D2E40245087C4FDbE2E77D2";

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
  if (!execute) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "dry-run",
          order: "ORDER-0058",
          issue: 351,
          chainId: CHAIN_ID,
          maxPriorityFeePerGasWei: "0",
          supersededDcapVerifier: SUPERSEDED_DCAP,
          supersededOwner: "0xdff1b887181f516e4994464b3397DAf7F730D989",
          steps: [
            {
              step: 1,
              action: "deploy",
              contract: "IntelTDXDCAPVerifier",
              from: PRINCIPAL_1,
              constructorArgs: [GOV, P256_PRECOMPILE],
              expectedDeployedBytes: 2929,
              estimatedGas: 720_000,
            },
            {
              step: 2,
              action: "call",
              target: TEE_VALIDATOR,
              signature: "setDcapVerifier(address)",
              from: PRINCIPAL_1,
              args: ["<newIntelTDXDCAPVerifier>"],
              estimatedGas: 45_000,
            },
          ],
          totals: { estimatedGasUnits: 765_000, estimatedEthAt20Mwei: "0.0000153" },
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error(
    "REFUSED: ORDER-0058 has already been executed on Chain 4663. Re-running --execute is permanently disabled."
  );
  const dcapArt = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "IntelTDXDCAPVerifier.json"), "utf8"));
  const teeArt = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "TEEAttestationValidator.json"), "utf8"));

  const pk = loadKeyFromCsv(PRINCIPAL_1);
  const provider = new JsonRpcProvider(RPC_URL, CHAIN_ID);
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error("Wallet address mismatch");
  }

  const balBefore = await provider.getBalance(wallet.address);
  const feeData = await provider.getFeeData();
  const maxFeePerGas = feeData.maxFeePerGas || 20_000_000n;

  // Tx 1: deploy fresh IntelTDXDCAPVerifier owned directly by active v3.1.1 Governor
  const dcapFactory = new ContractFactory(dcapArt.abi, dcapArt.bytecode, wallet);
  const dcap = await dcapFactory.deploy(GOV, P256_PRECOMPILE, {
    maxFeePerGas,
    maxPriorityFeePerGas: 0n,
  });
  const deployTx = dcap.deploymentTransaction();
  const deployReceipt = await deployTx.wait();
  if (!deployReceipt || deployReceipt.status !== 1) {
    throw new Error(`IntelTDXDCAPVerifier deploy reverted: ${deployTx.hash}`);
  }
  const newDcapAddr = await dcap.getAddress();
  const onchainCode = await provider.getCode(newDcapAddr);
  const onchainBytes = onchainCode.replace(/^0x/, "").length / 2;

  // Tx 2: re-wire TEEAttestationValidator.setDcapVerifier(newDcapAddr) from Principal #1
  const teeWriter = new Contract(TEE_VALIDATOR, teeArt.abi, wallet);
  const wireTx = await teeWriter.setDcapVerifier(newDcapAddr, {
    maxFeePerGas,
    maxPriorityFeePerGas: 0n,
  });
  const wireReceipt = await wireTx.wait();
  if (!wireReceipt || wireReceipt.status !== 1) {
    throw new Error(`TEEAttestationValidator.setDcapVerifier reverted: ${wireTx.hash}`);
  }

  // Post-deploy read-only verification
  const dcapReader = new Contract(newDcapAddr, dcapArt.abi, provider);
  const teeReader = new Contract(TEE_VALIDATOR, teeArt.abi, provider);
  const [ownerOn, pendingOwnerOn, p256On, wiredDcapOn] = await Promise.all([
    dcapReader.owner(),
    dcapReader.pendingOwner(),
    dcapReader.p256Verifier(),
    teeReader.dcapVerifier(),
  ]);

  if (
    ownerOn.toLowerCase() !== GOV.toLowerCase() ||
    pendingOwnerOn !== "0x0000000000000000000000000000000000000000" ||
    p256On.toLowerCase() !== P256_PRECOMPILE.toLowerCase() ||
    wiredDcapOn.toLowerCase() !== newDcapAddr.toLowerCase() ||
    onchainBytes === 0
  ) {
    throw new Error("Post-deploy verification failed");
  }

  const balAfter = await provider.getBalance(wallet.address);
  const manifest = {
    order: "ORDER-0058",
    issue: "#351",
    oversightIssue: "#368",
    chainId: CHAIN_ID,
    deployer: wallet.address,
    deployedAtUtc: new Date().toISOString(),
    supersededDcapVerifier: SUPERSEDED_DCAP,
    supersededOwner: "0xdff1b887181f516e4994464b3397DAf7F730D989",
    contracts: {
      IntelTDXDCAPVerifier: {
        contract: "IntelTDXDCAPVerifier",
        address: newDcapAddr,
        txHash: deployReceipt.hash,
        blockNumber: Number(deployReceipt.blockNumber),
        gasUsed: deployReceipt.gasUsed.toString(),
        status: deployReceipt.status,
        deployedBytes: onchainBytes,
        constructorArgs: [GOV, P256_PRECOMPILE],
      },
    },
    wiring: {
      target: TEE_VALIDATOR,
      function: "setDcapVerifier(address)",
      arg: newDcapAddr,
      txHash: wireReceipt.hash,
      blockNumber: Number(wireReceipt.blockNumber),
      gasUsed: wireReceipt.gasUsed.toString(),
      status: wireReceipt.status,
    },
    verification: {
      owner: ownerOn,
      pendingOwner: pendingOwnerOn,
      p256Verifier: p256On,
      teeDcapVerifier: wiredDcapOn,
    },
    ethSpent: formatEther(balBefore - balAfter),
    remainingBalanceEth: formatEther(balAfter),
  };

  const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0058.json");
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n");
  console.log(JSON.stringify({ ok: true, manifest }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
