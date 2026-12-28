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
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";

enforceBroadcastGuard(import.meta.url, { historical: false });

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
  strategySealRegistry: c.StrategySealRegistry.address,
  notarizedRegistry: c.NotarizedRegistry.address,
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

console.log(JSON.stringify(plan, null, 2));
