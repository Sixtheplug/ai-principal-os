#!/usr/bin/env node
/**
 * scripts/deploy-order-0082-reputation-x402-wiring.mjs
 *
 * Dry-run deploy planner & executor for ORDER-0082:
 *   Track A (#482, #460): ERC8004ReputationRegistry (constructor-wired to active
 *     ERC8004IdentityRegistry, SubAgentEscrowDriverV2, ORDER-0078 X402SettlementProofDriver,
 *     and enforcing reviewerAgentId == identityRegistry.agentIdOf(msg.sender) != 0)
 *   Track B (downstream): UnderwritingSlashingVault (re-wired to new ERC8004ReputationRegistry)
 *
 * Defaults to --dry-run (ZERO gas). Supports --track=A | --track=B | --track=ALL.
 * Refuses --execute/--broadcast unless ORDER_0082_APPROVED=1 AND enforces
 * _broadcast-guard.mjs (blocks broadcast under NODE_TEST_CONTEXT / CI).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet, JsonRpcProvider, Contract, ZeroAddress, formatEther, getCreateAddress } from "ethers";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { compileAll } from "../src/compile.mjs";

enforceBroadcastGuard(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const wantsExecute = args.includes("--execute") || args.includes("--broadcast");
const approved = process.env.ORDER_0082_APPROVED === "1";

const trackArg = args.find((a) => a.startsWith("--track="))?.split("=")[1]?.toUpperCase() || "ALL";
if (!["A", "B", "ALL"].includes(trackArg)) {
  console.error(JSON.stringify({ ok: false, error: `INVALID_TRACK:${trackArg}` }));
  process.exit(2);
}

if (wantsExecute && !approved) {
  console.error(
    JSON.stringify({
      ok: false,
      error: "OVERSIGHT_REQUIRED: ORDER-0082 requires ORDER_0082_APPROVED=1 before executing any mainnet transaction.",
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

async function main() {
  const compiled = compileAll();
  const provider = new JsonRpcProvider(RPC_URL, 4663);

  const [bal1, balDep, nonce1, nonceDep, feeData] = await Promise.all([
    provider.getBalance(PRINCIPAL_1),
    provider.getBalance(DEPLOYER),
    provider.getTransactionCount(PRINCIPAL_1),
    provider.getTransactionCount(DEPLOYER),
    provider.getFeeData(),
  ]);
  const gasPrice = feeData.gasPrice || 100_000_000n;

  const includeA = trackArg === "A" || trackArg === "ALL";
  const includeB = trackArg === "B" || trackArg === "ALL";

  const predictedRep = includeA
    ? getCreateAddress({ from: PRINCIPAL_1, nonce: nonce1 })
    : c.ERC8004ReputationRegistry.address;
  const predictedVault = includeB
    ? getCreateAddress({ from: PRINCIPAL_1, nonce: nonce1 + (includeA ? 1 : 0) })
    : c.UnderwritingSlashingVault.address;

  const specs = [];
  if (includeA) {
    specs.push({
      track: "A",
      name: "ERC8004ReputationRegistry",
      from: PRINCIPAL_1,
      predictedAddress: predictedRep,
      args: [
        c.ERC8004IdentityRegistry.address,
        ZeroAddress, // retired v1 SubAgentEscrowDriver excluded
        c.SubAgentEscrowDriverV2.address,
        c.X402SettlementProofDriver.address,
      ],
    });
  }
  if (includeB) {
    specs.push({
      track: "B",
      name: "UnderwritingSlashingVault",
      from: PRINCIPAL_1,
      predictedAddress: predictedVault,
      args: [
        USDG,
        c.OSTreasuryRouter.address,
        c.ERC8004IdentityRegistry.address,
        predictedRep,
        c.EscrowArbitrator.address,
        c.PrincipalCreditBus.address,
        c.ComputeStream.address,
        10_000n,
        1_000_000n,
        50_000_000_000n,
        GOVERNOR,
      ],
    });
  }

  const estimates = [];
  let totalGas = 0n;
  for (const s of specs) {
    const art = compiled[s.name];
    if (!art) throw new Error(`Missing compiled artifact for ${s.name}`);
    const factory = new (await import("ethers")).ContractFactory(art.abi, art.bytecode);
    const txReq = await factory.getDeployTransaction(...s.args);
    const gasEst = await provider.estimateGas({ from: s.from, data: txReq.data });
    const gasWithMargin = (gasEst * 120n) / 100n;
    const costWei = gasWithMargin * gasPrice;
    totalGas += gasWithMargin;
    estimates.push({
      track: s.track,
      name: s.name,
      predictedAddress: s.predictedAddress,
      args: s.args.map((a) => (typeof a === "bigint" ? a.toString() : a)),
      estimatedGas: gasEst.toString(),
      gasWith20PctMargin: gasWithMargin.toString(),
      estimatedCostEth: formatEther(costWei),
      runtimeBytes: art.bytecode.length / 2,
    });
  }

  const totalCostWei = totalGas * gasPrice;
  const plan = {
    ok: true,
    mode: wantsExecute ? "EXECUTE" : "DRY_RUN",
    track: trackArg,
    chainId: 4663,
    gasPriceWei: gasPrice.toString(),
    wallets: {
      principal1: { address: PRINCIPAL_1, balanceWei: bal1.toString(), balanceEth: formatEther(bal1), nonce: nonce1 },
      deployer: { address: DEPLOYER, balanceWei: balDep.toString(), balanceEth: formatEther(balDep), nonce: nonceDep },
    },
    totalEstimatedGasWithMargin: totalGas.toString(),
    totalEstimatedCostEth: formatEther(totalCostWei),
    sufficientBalance: bal1 > totalCostWei,
    contracts: estimates,
  };

  if (!wantsExecute) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const pk = process.env.PRINCIPAL_1_PK || process.env.PRIVATE_KEY;
  if (!pk) throw new Error("Missing PRINCIPAL_1_PK / PRIVATE_KEY for --execute");
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== PRINCIPAL_1.toLowerCase()) {
    throw new Error(`Signer ${wallet.address} does not match PRINCIPAL_1 ${PRINCIPAL_1}`);
  }
  if (!plan.sufficientBalance) {
    throw new Error(`Insufficient balance on ${PRINCIPAL_1}: ${plan.wallets.principal1.balanceEth} ETH`);
  }

  const deployed = {};
  for (const s of specs) {
    const art = compiled[s.name];
    const factory = new (await import("ethers")).ContractFactory(art.abi, art.bytecode, wallet);
    const contract = await factory.deploy(...s.args);
    const tx = contract.deploymentTransaction();
    const receipt = await tx.wait();
    const addr = await contract.getAddress();
    const code = await provider.getCode(addr);
    deployed[s.name] = {
      track: s.track,
      address: addr,
      txHash: receipt.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: (code.length - 2) / 2,
      args: s.args.map((a) => (typeof a === "bigint" ? a.toString() : a)),
    };
  }

  // Live read-back verification
  if (deployed.ERC8004ReputationRegistry) {
    const rep = new Contract(deployed.ERC8004ReputationRegistry.address, compiled.ERC8004ReputationRegistry.abi, provider);
    deployed.ERC8004ReputationRegistry.readBack = {
      identityRegistry: await rep.identityRegistry(),
      escrowDriver: await rep.escrowDriver(),
      escrowDriverV2: await rep.escrowDriverV2(),
      x402ProofDriver: await rep.x402ProofDriver(),
      owner: await rep.owner(),
    };
  }
  if (deployed.UnderwritingSlashingVault) {
    const vault = new Contract(deployed.UnderwritingSlashingVault.address, compiled.UnderwritingSlashingVault.abi, provider);
    deployed.UnderwritingSlashingVault.readBack = {
      reputationRegistry: await vault.reputationRegistry(),
      arbitrator: await vault.arbitrator(),
      owner: await vault.owner(),
    };
  }

  const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0082.json");
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        order: "ORDER-0082",
        chainId: 4663,
        executedAt: new Date().toISOString(),
        track: trackArg,
        contracts: deployed,
      },
      null,
      2
    ) + "\n"
  );
  console.log(JSON.stringify({ ok: true, mode: "EXECUTED", outPath, deployed }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
