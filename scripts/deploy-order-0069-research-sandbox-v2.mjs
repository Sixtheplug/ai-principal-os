#!/usr/bin/env node
/**
 * scripts/deploy-order-0069-research-sandbox-v2.mjs
 *
 * Dry-run deploy planner for the ORDER-0069 ResearchSandboxRegistry with the 25 bps margin gate.
 * Principal #1 pays deployment gas; the Deployer balance is left untouched.
 * Defaults to --dry-run. Refuses --execute/--broadcast unless explicitly approved.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, ContractFactory, Contract, Interface, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";

enforceBroadcastGuard(import.meta.url, { historical: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0069_APPROVED === "1";

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0069 requires explicit user approval before executing any mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const c = active.contracts || {};
const RPC_URL = process.env.ROBINHOOD_RPC_URL || active.rpcUrl || "https://rpc.mainnet.chain.robinhood.com";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";
const GOVERNOR = c.PrincipalEvolutionGovernor.address;
const PREVIOUS_REGISTRY = c.ResearchSandboxRegistry.address;

async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "principal-os-order-0069" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC_HTTP_${res.status}:${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC_ERROR:${method}:${body.error.message}`);
  return body.result;
}

const constructorArgs = {
  identityRegistry: c.ERC8004IdentityRegistry.address,
  teeValidator: c.TEEAttestationValidator.address,
  strategySealRegistry: (c.StrategySealRegistry || active.retiredCounterPurpose.StrategySealRegistry).address,
  notarizedRegistry: (c.NotarizedRegistry || active.retiredCounterPurpose?.NotarizedRegistry || active.decommissionedLegacyDuplicates?.NotarizedRegistry || active.stagedOffchainPendingLiveDemand?.NotarizedRegistry).address,
  stateAnchor: c.StateAnchor.address,
  usdg: active.externalAnchors?.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  owner: GOVERNOR,
  frozenScorerHash: "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee",
};
const ctor = Object.values(constructorArgs);

const artifactPath = path.join(ROOT, "artifacts", "ResearchSandboxRegistry.json");
if (!fs.existsSync(artifactPath)) throw new Error("ARTIFACT_MISSING_COMPILE_FIRST");
const art = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
if (!art.abi.some((entry) => entry.name === "MIN_MARGIN_BPS")) throw new Error("STALE_ARTIFACT_MISSING_MIN_MARGIN_BPS");

const deployData = art.bytecode + new Interface(art.abi).encodeDeploy(ctor).slice(2);

const [principalBalHex, deployerBalHex, gasPriceHex, chainIdHex, nonceHex, gasHex] = await Promise.all([
  rpc("eth_getBalance", [PRINCIPAL_1, "latest"]),
  rpc("eth_getBalance", [DEPLOYER, "latest"]),
  rpc("eth_gasPrice", []),
  rpc("eth_chainId", []),
  rpc("eth_getTransactionCount", [PRINCIPAL_1, "latest"]),
  rpc("eth_estimateGas", [{ from: PRINCIPAL_1, data: deployData }]),
]);

const chainId = Number(BigInt(chainIdHex));
if (chainId !== 4663) throw new Error(`UNEXPECTED_CHAIN_ID:${chainId}`);

const estimatedGas = BigInt(gasHex);
const gasPrice = BigInt(gasPriceHex);
const estimatedCostWei = estimatedGas * gasPrice;
const principalWei = BigInt(principalBalHex);
const deployerWei = BigInt(deployerBalHex);
const nonce = Number(BigInt(nonceHex));

const plan = {
  ok: true,
  mode: "dry-run",
  order: "ORDER-0069",
  chainId,
  contract: "ResearchSandboxRegistry",
  replaces: PREVIOUS_REGISTRY,
  gasPayer: PRINCIPAL_1,
  gasPayerNonce: nonce,
  predictedAddress: getCreateAddress({ from: PRINCIPAL_1, nonce }),
  constructorArgs,
  estimatedGas: estimatedGas.toString(),
  gasPriceWei: gasPrice.toString(),
  estimatedCostWei: estimatedCostWei.toString(),
  estimatedCostEth: formatEther(estimatedCostWei),
  balances: {
    principal: { address: PRINCIPAL_1, wei: principalWei.toString(), eth: formatEther(principalWei) },
    deployer: { address: DEPLOYER, wei: deployerWei.toString(), eth: formatEther(deployerWei) },
  },
  principalCanAfford: principalWei >= estimatedCostWei,
  principalRemainingEth: formatEther(principalWei - estimatedCostWei),
  deployerSpendWei: "0",
  execute: false,
  unsignedOnly: true,
};

if (!wantsExecute) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

if (!plan.principalCanAfford) {
  console.error(JSON.stringify({ ok: false, error: "PRINCIPAL_1_CANNOT_AFFORD", plan }, null, 2));
  process.exit(1);
}

const key = String(process.env.PRINCIPAL_PRIVATE_KEY || "").trim();
if (!key) throw new Error("PRINCIPAL_PRIVATE_KEY_REQUIRED");
const provider = new JsonRpcProvider(RPC_URL, 4663);
const wallet = new Wallet(key, provider);
if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) throw new Error("PRINCIPAL_1_WALLET_MISMATCH");

const feeData = await provider.getFeeData();
const maxFeePerGas = feeData.maxFeePerGas || feeData.gasPrice || gasPrice;
const factory = new ContractFactory(art.abi, art.bytecode, wallet);
const contract = await factory.deploy(...ctor, { maxFeePerGas, maxPriorityFeePerGas: 0n });
const deployTx = contract.deploymentTransaction();
const receipt = await deployTx.wait();
if (!receipt || receipt.status !== 1) throw new Error(`DEPLOY_REVERTED:${deployTx.hash}`);

const address = await contract.getAddress();
const reader = new Contract(address, art.abi, provider);
for (const [name, expected] of Object.entries(constructorArgs)) {
  const actual = String(await reader[name]());
  if (actual.toLowerCase() !== String(expected).toLowerCase()) throw new Error(`POST_DEPLOY_WIRING_MISMATCH:${name}`);
}
if ((await reader.MIN_MARGIN_BPS()) !== 25n) throw new Error("POST_DEPLOY_MARGIN_MISMATCH");

const principalAfter = await provider.getBalance(PRINCIPAL_1);
const deployerAfter = await provider.getBalance(DEPLOYER);
const result = {
  ok: true,
  mode: "execute",
  order: "ORDER-0069",
  chainId,
  contract: "ResearchSandboxRegistry",
  replaces: PREVIOUS_REGISTRY,
  address,
  txHash: receipt.hash,
  blockNumber: Number(receipt.blockNumber),
  gasUsed: receipt.gasUsed.toString(),
  deployedBytes: (await provider.getCode(address)).slice(2).length / 2,
  constructorArgs,
  balances: {
    principalBeforeWei: principalWei.toString(),
    principalAfterWei: principalAfter.toString(),
    principalSpentWei: (principalWei - principalAfter).toString(),
    deployerBeforeWei: deployerWei.toString(),
    deployerAfterWei: deployerAfter.toString(),
  },
};
fs.writeFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0069.json"), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
