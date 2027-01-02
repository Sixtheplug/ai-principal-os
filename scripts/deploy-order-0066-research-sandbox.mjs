#!/usr/bin/env node
/**
 * scripts/deploy-order-0066-research-sandbox.mjs
 *
 * Dry-run deploy planner for ORDER-0066 ResearchSandboxRegistry.
 * Defaults to --dry-run. Refuses --execute/--broadcast unless explicitly approved.
 * Never broadcasts in the default oversight path.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, ContractFactory, Contract } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";

enforceBroadcastGuard(import.meta.url, { historical: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const approved = process.env.ORDER_0066_APPROVED === "1";

if ((args.includes("--execute") || args.includes("--broadcast")) && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0066 requires explicit user approval before executing any push or mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const c = active.contracts || {};
const RPC_URL = process.env.ROBINHOOD_RPC_URL || active.rpcUrl || "https://rpc.mainnet.chain.robinhood.com";
const PRINCIPAL = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";

async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "principal-os-order-0066" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC_HTTP_${res.status}:${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC_ERROR:${method}:${body.error.message}`);
  return body.result;
}

function padAddr(addr) {
  return String(addr).toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

const constructorArgs = {
  identityRegistry: c.ERC8004IdentityRegistry.address,
  teeValidator: c.TEEAttestationValidator.address,
  strategySealRegistry: (c.StrategySealRegistry || active.retiredCounterPurpose.StrategySealRegistry).address,
  notarizedRegistry: (c.NotarizedRegistry || active.retiredCounterPurpose?.NotarizedRegistry || active.decommissionedLegacyDuplicates?.NotarizedRegistry || active.stagedOffchainPendingLiveDemand?.NotarizedRegistry).address,
  stateAnchor: c.StateAnchor.address,
  usdg: active.externalAnchors?.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  owner: c.PrincipalEvolutionGovernor.address,
  frozenScorerHash: "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee",
};

let bytecode = "0x";
const artifactPath = path.join(ROOT, "artifacts", "ResearchSandboxRegistry.json");
if (fs.existsSync(artifactPath)) {
  bytecode = JSON.parse(fs.readFileSync(artifactPath, "utf8")).bytecode || "0x";
}

const encodedArgs =
  padAddr(constructorArgs.identityRegistry) +
  padAddr(constructorArgs.teeValidator) +
  padAddr(constructorArgs.strategySealRegistry) +
  padAddr(constructorArgs.notarizedRegistry) +
  padAddr(constructorArgs.stateAnchor) +
  padAddr(constructorArgs.usdg) +
  padAddr(constructorArgs.owner) +
  constructorArgs.frozenScorerHash.slice(2);

const deployData = bytecode === "0x" ? "0x" : bytecode + encodedArgs;

const [principalBalHex, deployerBalHex, gasPriceHex, chainIdHex] = await Promise.all([
  rpc("eth_getBalance", [PRINCIPAL, "latest"]),
  rpc("eth_getBalance", [DEPLOYER, "latest"]),
  rpc("eth_gasPrice", []),
  rpc("eth_chainId", []),
]);

let estimatedGas = null;
let estimateError = null;
if (deployData !== "0x") {
  try {
    estimatedGas = BigInt(
      await rpc("eth_estimateGas", [{ from: DEPLOYER, data: deployData }])
    );
  } catch (err) {
    estimateError = String(err?.message || err);
    estimatedGas = 2_500_000n;
  }
} else {
  estimatedGas = 2_500_000n;
  estimateError = "ARTIFACT_MISSING_COMPILE_FIRST";
}

const gasPrice = BigInt(gasPriceHex);
const estimatedCostWei = estimatedGas * gasPrice;
const principalWei = BigInt(principalBalHex);
const deployerWei = BigInt(deployerBalHex);

const plan = {
  ok: true,
  mode: "dry-run",
  order: "ORDER-0066",
  chainId: Number(BigInt(chainIdHex)),
  contract: "ResearchSandboxRegistry",
  constructorArgs,
  estimatedGas: estimatedGas.toString(),
  gasPriceWei: gasPrice.toString(),
  estimatedCostWei: estimatedCostWei.toString(),
  estimatedCostEth: Number(estimatedCostWei) / 1e18,
  estimateError,
  balances: {
    principal: { address: PRINCIPAL, wei: principalWei.toString(), eth: Number(principalWei) / 1e18 },
    deployer: { address: DEPLOYER, wei: deployerWei.toString(), eth: Number(deployerWei) / 1e18 },
  },
  deployerCanAfford: deployerWei >= estimatedCostWei,
  principalCanAfford: principalWei >= estimatedCostWei,
  execute: false,
  unsignedOnly: true,
};

const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
if (!wantsExecute) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

function loadDeployerKey() {
  if (process.env.DEPLOYER_PRIVATE_KEY) return process.env.DEPLOYER_PRIVATE_KEY.trim();
  const csvPath =
    process.env.ORDER_0066_KEY_CSV ||
    "/home/ubuntu/.cursor/projects/workspace/uploads/Resources_6_bcbd.csv";
  const csv = fs.readFileSync(csvPath, "utf8");
  const lower = DEPLOYER.toLowerCase();
  for (const line of csv.split(/\r?\n/)) {
    if (!line.toLowerCase().includes(lower)) continue;
    const m = line.match(/0x[0-9a-fA-F]{64}/);
    if (m) return m[0];
  }
  throw new Error("DEPLOYER_KEY_NOT_FOUND");
}

if (!plan.deployerCanAfford) {
  console.error(JSON.stringify({ ok: false, error: "DEPLOYER_CANNOT_AFFORD", plan }, null, 2));
  process.exit(1);
}

const art = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
const provider = new JsonRpcProvider(RPC_URL, 4663);
const wallet = new Wallet(loadDeployerKey(), provider);
if (wallet.address.toLowerCase() !== DEPLOYER.toLowerCase()) {
  throw new Error("DEPLOYER_WALLET_MISMATCH");
}

const balBefore = await provider.getBalance(wallet.address);
const principalBefore = await provider.getBalance(PRINCIPAL);
const feeData = await provider.getFeeData();
const maxFeePerGas = feeData.maxFeePerGas || feeData.gasPrice || 20_000_000n;
const factory = new ContractFactory(art.abi, art.bytecode, wallet);
const ctor = [
  constructorArgs.identityRegistry,
  constructorArgs.teeValidator,
  constructorArgs.strategySealRegistry,
  constructorArgs.notarizedRegistry,
  constructorArgs.stateAnchor,
  constructorArgs.usdg,
  constructorArgs.owner,
  constructorArgs.frozenScorerHash,
];
const contract = await factory.deploy(...ctor, {
  maxFeePerGas,
  maxPriorityFeePerGas: 0n,
});
const deployTx = contract.deploymentTransaction();
const receipt = await deployTx.wait();
if (!receipt || receipt.status !== 1) {
  throw new Error(`DEPLOY_REVERTED:${deployTx.hash}`);
}
const address = await contract.getAddress();
const onchainCode = await provider.getCode(address);
const deployedBytes = onchainCode.replace(/^0x/, "").length / 2;
const reader = new Contract(address, art.abi, provider);
const [idOn, teeOn, sealOn, notarizedOn, anchorOn, usdgOn, ownerOn, scorerOn] = await Promise.all([
  reader.identityRegistry(),
  reader.teeValidator(),
  reader.strategySealRegistry(),
  reader.notarizedRegistry(),
  reader.stateAnchor(),
  reader.usdg(),
  reader.owner(),
  reader.frozenScorerHash(),
]);
const wired =
  idOn.toLowerCase() === constructorArgs.identityRegistry.toLowerCase() &&
  teeOn.toLowerCase() === constructorArgs.teeValidator.toLowerCase() &&
  sealOn.toLowerCase() === constructorArgs.strategySealRegistry.toLowerCase() &&
  notarizedOn.toLowerCase() === constructorArgs.notarizedRegistry.toLowerCase() &&
  anchorOn.toLowerCase() === constructorArgs.stateAnchor.toLowerCase() &&
  usdgOn.toLowerCase() === constructorArgs.usdg.toLowerCase() &&
  ownerOn.toLowerCase() === constructorArgs.owner.toLowerCase() &&
  scorerOn.toLowerCase() === constructorArgs.frozenScorerHash.toLowerCase() &&
  deployedBytes > 0;
if (!wired) throw new Error("POST_DEPLOY_WIRING_MISMATCH");

const balAfter = await provider.getBalance(wallet.address);
const principalAfter = await provider.getBalance(PRINCIPAL);
const result = {
  ok: true,
  mode: "execute",
  order: "ORDER-0066",
  chainId: 4663,
  contract: "ResearchSandboxRegistry",
  address,
  txHash: receipt.hash,
  blockNumber: Number(receipt.blockNumber),
  gasUsed: receipt.gasUsed.toString(),
  deployedBytes,
  constructorArgs,
  balances: {
    deployerBeforeWei: balBefore.toString(),
    deployerAfterWei: balAfter.toString(),
    deployerSpentWei: (balBefore - balAfter).toString(),
    principalBeforeWei: principalBefore.toString(),
    principalAfterWei: principalAfter.toString(),
  },
};
const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0066.json");
fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
