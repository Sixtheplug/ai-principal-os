#!/usr/bin/env node
/**
 * scripts/deploy-order-0071-capital-markets.mjs
 *
 * Dry-run deploy planner & staged 3+1 rollout executor for ORDER-0071 (#279-#282):
 *   - PnLRevenueSplitter (#279)
 *   - AtomicSubcontractEscrow (#280)
 *   - ExternalGDPAccountant (#281)
 *   - UnderwritingSlashingVault (#282)
 *
 * Defaults to --dry-run (ZERO gas). Refuses --execute/--broadcast unless ORDER_0071_APPROVED=1
 * AND enforces _broadcast-guard.mjs (blocks broadcast under NODE_TEST_CONTEXT / CI).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, JsonRpcProvider, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";

enforceBroadcastGuard(import.meta.url, { historical: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0071_APPROVED === "1";

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0071 requires ORDER_0071_APPROVED=1 before executing any mainnet transaction.",
    })
  );
  process.exit(2);
}

const active = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);
const c = active.contracts || {};
const RPC_URL = process.env.ROBINHOOD_RPC_URL || active.rpcUrl || "https://rpc.mainnet.chain.robinhood.com";
const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";
const USDG = active.usdg || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const GOVERNOR = c.PrincipalEvolutionGovernor.address;

const CONSTRUCTOR_ARGS = {
  PnLRevenueSplitter: [
    USDG,
    c.OSTreasuryRouter.address,
    c.ERC8004IdentityRegistry.address,
    c.StateAnchor.address,
    c.PrincipalAccountFactoryV32.address,
    c.PrincipalAccountFactory.address,
    GOVERNOR,
  ],
  AtomicSubcontractEscrow: [
    USDG,
    c.OSTreasuryRouter.address,
    c.SubAgentEscrowDriverV2.address,
    c.ERC8004IdentityRegistry.address,
    GOVERNOR,
  ],
  ExternalGDPAccountant: [
    c.X402SettlementProofDriver.address,
    c.SubAgentEscrowDriverV2.address,
    c.ERC8004IdentityRegistry.address,
    GOVERNOR,
  ],
  UnderwritingSlashingVault: [
    USDG,
    c.OSTreasuryRouter.address,
    c.ERC8004IdentityRegistry.address,
    c.ERC8004ReputationRegistry.address,
    c.EscrowArbitrator.address,
    c.PrincipalCreditBus.address,
    c.ComputeStream.address,
    10_000n,          // initialComputeCapacityGpuHours (Day-1 usable without Governor vote)
    1_000_000n,       // solvencyFloorUsdg6 (1 USDG)
    50_000_000_000n,  // perBorrowerCreditCapUsdg6 (50,000 USDG)
    GOVERNOR,
  ],
};

// Staged 3+1 Rollout assignment so both wallets retain gas buffer without top-up:
const ROLLOUT_PLAN = [
  { name: "UnderwritingSlashingVault", signerRole: "principal1", from: PRINCIPAL_1 },
  { name: "AtomicSubcontractEscrow", signerRole: "principal1", from: PRINCIPAL_1 },
  { name: "ExternalGDPAccountant", signerRole: "principal1", from: PRINCIPAL_1 },
  { name: "PnLRevenueSplitter", signerRole: "deployer", from: DEPLOYER },
];

function loadArtifact(name) {
  const p = path.join(ROOT, "artifacts", `${name}.json`);
  if (!fs.existsSync(p)) {
    throw new Error(`Missing artifact ${p}; run npm run compile first.`);
  }
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function encodeDeployTx(name) {
  const art = loadArtifact(name);
  const iface = new Interface(art.abi);
  const ctorArgs = CONSTRUCTOR_ARGS[name];
  const encoded = iface.encodeDeploy(ctorArgs);
  return {
    artifact: art,
    ctorArgs: ctorArgs.map((x) => (typeof x === "bigint" ? x.toString() : x)),
    data: art.bytecode + encoded.slice(2),
  };
}

async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "principal-os-order-0071" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${json.error.message || JSON.stringify(json.error)}`);
  return json.result;
}

async function main() {
  const [chainHex, gasPriceHex, p1BalHex, depBalHex, p1NonceHex, depNonceHex] = await Promise.all([
    rpc("eth_chainId", []),
    rpc("eth_gasPrice", []),
    rpc("eth_getBalance", [PRINCIPAL_1, "latest"]),
    rpc("eth_getBalance", [DEPLOYER, "latest"]),
    rpc("eth_getTransactionCount", [PRINCIPAL_1, "latest"]),
    rpc("eth_getTransactionCount", [DEPLOYER, "latest"]),
  ]);

  const chainId = Number(BigInt(chainHex));
  if (chainId !== 4663) throw new Error(`Expected chainId 4663, got ${chainId}`);

  const gasPrice = BigInt(gasPriceHex);
  const p1Bal = BigInt(p1BalHex);
  const depBal = BigInt(depBalHex);
  let p1Nonce = Number(BigInt(p1NonceHex));
  let depNonce = Number(BigInt(depNonceHex));

  const estimates = [];
  let totalGas = 0n;
  let totalCostWei = 0n;
  let p1StagedCostWei = 0n;
  let depStagedCostWei = 0n;

  for (const item of ROLLOUT_PLAN) {
    const { artifact, ctorArgs, data } = encodeDeployTx(item.name);
    const estHex = await rpc("eth_estimateGas", [{ from: item.from, data }]);
    const estGas = BigInt(estHex);
    const costWei = estGas * gasPrice;
    const nonce = item.signerRole === "principal1" ? p1Nonce++ : depNonce++;
    const predictedAddress = getCreateAddress({ from: item.from, nonce });

    totalGas += estGas;
    totalCostWei += costWei;
    if (item.signerRole === "principal1") p1StagedCostWei += costWei;
    else depStagedCostWei += costWei;

    estimates.push({
      contract: item.name,
      signerRole: item.signerRole,
      from: item.from,
      nonce,
      predictedAddress,
      deployedBytes: artifact.deployedBytes,
      estimatedGas: estGas.toString(),
      estimatedCostEth: formatEther(costWei),
      constructorArgs: ctorArgs,
    });
  }

  const fitsP1Alone = p1Bal >= totalCostWei;
  const fitsStaged3Plus1 = p1Bal >= p1StagedCostWei && depBal >= depStagedCostWei;
  const rolloutRecommendation = fitsP1Alone
    ? "SINGLE_WALLET_PRINCIPAL_1"
    : fitsStaged3Plus1
      ? "STAGED_3_PLUS_1_ROLLOUT"
      : "GAS_TOP_UP_REQUIRED";

  const summary = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    order: "ORDER-0071",
    chainId,
    gasPriceWei: gasPrice.toString(),
    owner: GOVERNOR,
    balancesBefore: {
      principal1: { address: PRINCIPAL_1, eth: formatEther(p1Bal), nonceStart: Number(BigInt(p1NonceHex)) },
      deployer: { address: DEPLOYER, eth: formatEther(depBal), nonceStart: Number(BigInt(depNonceHex)) },
    },
    estimates,
    totals: {
      totalGas: totalGas.toString(),
      totalCostEth: formatEther(totalCostWei),
      principal1StagedCostEth: formatEther(p1StagedCostWei),
      principal1RemainingEstEth: formatEther(p1Bal > p1StagedCostWei ? p1Bal - p1StagedCostWei : 0n),
      deployerStagedCostEth: formatEther(depStagedCostWei),
      deployerRemainingEstEth: formatEther(depBal > depStagedCostWei ? depBal - depStagedCostWei : 0n),
      fitsPrincipal1Alone: fitsP1Alone,
      fitsStaged3Plus1,
      rolloutRecommendation,
    },
  };

  if (!wantsExecute) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const p1Key = process.env.PRINCIPAL_1_PRIVATE_KEY;
  const depKey = process.env.DEPLOYER_PRIVATE_KEY;
  if (!p1Key || !depKey) {
    throw new Error("PRINCIPAL_1_PRIVATE_KEY and DEPLOYER_PRIVATE_KEY env vars are required for --execute.");
  }

  const provider = new JsonRpcProvider(RPC_URL, 4663, { staticNetwork: true });
  const signers = {
    principal1: new Wallet(p1Key, provider),
    deployer: new Wallet(depKey, provider),
  };
  if (signers.principal1.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error("PRINCIPAL_1_PRIVATE_KEY address mismatch.");
  }
  if (signers.deployer.address.toLowerCase() !== DEPLOYER.toLowerCase()) {
    throw new Error("DEPLOYER_PRIVATE_KEY address mismatch.");
  }

  const deployed = {};
  for (const item of ROLLOUT_PLAN) {
    const { data, ctorArgs } = encodeDeployTx(item.name);
    const wallet = signers[item.signerRole];
    const estGas = await provider.estimateGas({ from: wallet.address, data });
    const tx = await wallet.sendTransaction({
      data,
      type: 0,
      gasPrice: (gasPrice * 105n) / 100n,
      gasLimit: (estGas * 110n) / 100n,
    });
    const rc = await tx.wait();
    if (!rc || rc.status !== 1 || !rc.contractAddress) {
      throw new Error(`Deploy failed for ${item.name}`);
    }
    const code = await provider.getCode(rc.contractAddress);
    deployed[item.name] = {
      address: rc.contractAddress,
      txHash: rc.hash,
      blockNumber: rc.blockNumber,
      gasUsed: rc.gasUsed.toString(),
      deployedBytes: (code.length - 2) / 2,
      deployer: wallet.address,
      constructorArgs: ctorArgs,
    };
  }

  const [p1After, depAfter] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
  ]);

  const receipt = {
    order: "ORDER-0071",
    chainId: 4663,
    executedAtUtc: new Date().toISOString(),
    owner: GOVERNOR,
    balancesBefore: summary.balancesBefore,
    balancesAfter: {
      principal1: { address: PRINCIPAL_1, eth: formatEther(p1After) },
      deployer: { address: DEPLOYER, eth: formatEther(depAfter) },
    },
    contracts: deployed,
  };
  const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0071.json");
  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2) + "\n");
  console.log(JSON.stringify(receipt, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
