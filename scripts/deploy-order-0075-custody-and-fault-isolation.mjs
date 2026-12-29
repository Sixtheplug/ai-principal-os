#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { compileAll } from "../src/compile.mjs";
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
import { buildPrincipal1ReanchorPlan } from "./reanchor-order-0075-valid-cid.mjs";

enforceBroadcastGuard(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACTIVE_PATH = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");

const P1_ADDR = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEP_ADDR = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";

async function main() {
  const execute = process.argv.includes("--execute") || process.argv.includes("--broadcast");
  if (execute && process.env.ORDER_0075_APPROVED !== "1") {
    throw new Error("ORDER_0075_NOT_APPROVED: set ORDER_0075_APPROVED=1 to broadcast after human oversight");
  }

  const active = JSON.parse(fs.readFileSync(ACTIVE_PATH, "utf8"));
  const loadArt = (name) => {
    const p = path.join(ROOT, "artifacts", `${name}.json`);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    return compileAll()[name];
  };
  const provider = new ethers.JsonRpcProvider(active.rpcUrl, active.chainId);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? 30_000_000n;
  const [p1BalWei, depBalWei] = await Promise.all([
    provider.getBalance(P1_ADDR),
    provider.getBalance(DEP_ADDR),
  ]);

  const c = active.contracts;
  const reanchorPlan = buildPrincipal1ReanchorPlan();
  const reanchorGas = await provider.estimateGas({
    from: P1_ADDR,
    to: reanchorPlan.stateAnchor,
    data: reanchorPlan.data,
  });

  const encodeDeploy = (name, args = []) => {
    const art = loadArt(name);
    if (!art) throw new Error(`MISSING_ARTIFACT:${name}`);
    const factory = new ethers.ContractFactory(art.abi, art.bytecode);
    return factory.getDeployTransaction(...args).then((tx) => tx.data);
  };

  const FROZEN_SCORER = ethers.keccak256(ethers.toUtf8Bytes("blood-app-spec-6-frozen-scorer-v1"));
  const deploySpecs = [
    {
      issue: 437,
      name: "ResearchSandboxRegistry",
      key: "ResearchSandboxRegistry",
      args: [
        c.ERC8004IdentityRegistry.address,
        c.TEEAttestationValidator.address,
        c.StrategySealRegistry.address,
        c.NotarizedRegistry.address,
        c.StateAnchor.address,
        active.externalAnchors.usdg,
        c.PrincipalEvolutionGovernor.address,
        FROZEN_SCORER,
      ],
    },
    {
      issue: 429,
      name: "ERC8004IdentityRegistry",
      key: "ERC8004IdentityRegistry",
      args: [c.PrincipalEvolutionGovernor.address],
      note: "Stateful identity registry; requires Principal migration or Governor-coordinated cutover",
    },
    {
      issue: 431,
      name: "EscrowArbitrator",
      key: "EscrowArbitrator",
      args: [active.externalAnchors.usdg, c.OSTreasuryRouter.address, 10_000_000n, 1000n, 2n, 86400n],
    },
    {
      issue: 431,
      name: "TaskOrderbook",
      key: "TaskOrderbook",
      args: [active.externalAnchors.usdg, c.OSTreasuryRouter.address, c.EscrowArbitrator.address],
    },
    {
      issue: 432,
      name: "SubAgentEscrowDriverV2",
      key: "SubAgentEscrowDriverV2",
      args: [
        active.externalAnchors.usdg,
        c.OSTreasuryRouter.address,
        c.ERC8004IdentityRegistry.address,
        c.PrincipalEvolutionGovernor.address,
        1_000_000n,
      ],
    },
  ];

  const trackC = [];
  let trackCTotalWei = 0n;
  for (const spec of deploySpecs) {
    const data = await encodeDeploy(spec.key, spec.args);
    const estGas = await provider.estimateGas({ from: P1_ADDR, data });
    const costWei = estGas * gasPrice;
    trackCTotalWei += costWei;
    trackC.push({
      issue: spec.issue,
      contract: spec.name,
      estimatedGas: estGas.toString(),
      estimatedCostEth: ethers.formatEther(costWei),
      note: spec.note || null,
    });
  }

  const trackBCostWei = reanchorGas * gasPrice;
  const combinedBalWei = p1BalWei + depBalWei;

  const summary = {
    mode: execute ? "execute" : "dry-run",
    order: "ORDER-0075",
    chainId: active.chainId,
    gasPriceWei: gasPrice.toString(),
    liveBalances: {
      principal1: { address: P1_ADDR, eth: ethers.formatEther(p1BalWei) },
      deployer: { address: DEP_ADDR, eth: ethers.formatEther(depBalWei) },
      combinedEth: ethers.formatEther(combinedBalWei),
    },
    trackA_zeroGas: {
      action: "Merge fix/order-0075-signer-remove-sandbox-deposit to ai-principal-browser main (#437 immediate custody lock)",
      estimatedCostEth: "0",
      fitsCurrentBalance: true,
    },
    trackB_reanchor443: {
      action: "StateAnchor.anchorState(1, ...) valid RFC 4648 base32 CIDv1 re-anchor",
      estimatedGas: reanchorGas.toString(),
      estimatedCostEth: ethers.formatEther(trackBCostWei),
      fitsPrincipal1Balance: p1BalWei > trackBCostWei,
    },
    trackC_contractUpgrades: {
      contracts: trackC,
      totalEstimatedCostEth: ethers.formatEther(trackCTotalWei),
      fitsCurrentCombinedBalance: combinedBalWei > trackBCostWei + trackCTotalWei,
      topUpRecommendedEth: combinedBalWei > trackBCostWei + trackCTotalWei
        ? "0"
        : ethers.formatEther((trackBCostWei + trackCTotalWei - combinedBalWei) + 50_000_000_000_000n),
    },
  };

  if (!execute) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const pk = process.env.PRINCIPAL1_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("PRINCIPAL1_PRIVATE_KEY required for --execute");
  const wallet = new ethers.Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== P1_ADDR.toLowerCase()) {
    throw new Error(`WRONG_SIGNER: expected ${P1_ADDR}, got ${wallet.address}`);
  }

  const anchorContract = new ethers.Contract(
    reanchorPlan.stateAnchor,
    [
      "function latestState(uint256) view returns (tuple(bytes32 stateRoot, bytes32 codeHash, string memoryCid, string traceCid, uint256 epoch, uint256 anchoredAt))",
      "event StateAnchored(uint256 indexed agentId, uint256 indexed epoch, bytes32 stateRoot, bytes32 codeHash, string memoryCid, string traceCid)",
    ],
    provider
  );
  let latest = await anchorContract.latestState(1n);
  let reanchorRcpt = null;
  if (latest.epoch < 2n) {
    const reanchorTx = await wallet.sendTransaction({
      to: reanchorPlan.stateAnchor,
      data: reanchorPlan.data,
      gasLimit: (reanchorGas * 13n) / 10n,
    });
    reanchorRcpt = await reanchorTx.wait();
    latest = await anchorContract.latestState(1n);
  } else {
    const curBlk = await provider.getBlockNumber();
    const logs = await anchorContract.queryFilter(anchorContract.filters.StateAnchored(1n, latest.epoch), Math.max(0, curBlk - 5000), curBlk);
    const lastLog = logs[logs.length - 1];
    if (lastLog) {
      const r = await provider.getTransactionReceipt(lastLog.transactionHash);
      reanchorRcpt = { hash: lastLog.transactionHash, blockNumber: lastLog.blockNumber, gasUsed: r?.gasUsed ?? 0n };
    } else {
      reanchorRcpt = { hash: "ALREADY_EPOCH_2", blockNumber: curBlk, gasUsed: 0n };
    }
  }

  const deployOne = async (name, args) => {
    const art = loadArt(name);
    const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
    const txReq = await factory.getDeployTransaction(...args);
    const est = await provider.estimateGas({ from: wallet.address, data: txReq.data });
    const sent = await wallet.sendTransaction({ data: txReq.data, gasLimit: (est * 125n) / 100n });
    const rcpt = await sent.wait();
    const code = await provider.getCode(rcpt.contractAddress);
    const deployedBytes = code && code !== "0x" ? (code.length - 2) / 2 : 0;
    if (deployedBytes === 0) throw new Error(`DEPLOY_FAILED:${name}`);
    return {
      address: rcpt.contractAddress,
      txHash: rcpt.hash,
      blockNumber: rcpt.blockNumber,
      gasUsed: rcpt.gasUsed.toString(),
      deployedBytes,
    };
  };

  // Track C Tx 1: ResearchSandboxRegistry (#437)
  const newSandbox = await deployOne("ResearchSandboxRegistry", deploySpecs[0].args);
  // Track C Tx 2: EscrowArbitrator (#431)
  const newArbitrator = await deployOne("EscrowArbitrator", deploySpecs[2].args);
  // Track C Tx 3: TaskOrderbook (#431) wired to newArbitrator
  const newTaskOrderbook = await deployOne("TaskOrderbook", [
    active.externalAnchors.usdg,
    c.OSTreasuryRouter.address,
    newArbitrator.address,
  ]);
  // Track C Tx 4: EscrowArbitrator.setTaskOrderbook(newTaskOrderbook)
  const arbContract = new ethers.Contract(
    newArbitrator.address,
    ["function setTaskOrderbook(address orderbook_) external", "function taskOrderbook() view returns (address)"],
    wallet
  );
  const bindEst = await arbContract.setTaskOrderbook.estimateGas(newTaskOrderbook.address);
  const bindTx = await arbContract.setTaskOrderbook(newTaskOrderbook.address, { gasLimit: (bindEst * 13n) / 10n });
  const bindRcpt = await bindTx.wait();
  const boundOrderbook = await arbContract.taskOrderbook();
  if (boundOrderbook.toLowerCase() !== newTaskOrderbook.address.toLowerCase()) {
    throw new Error(`ARBITRATOR_BIND_MISMATCH:${boundOrderbook}`);
  }
  // Track C Tx 5: SubAgentEscrowDriverV2 (#432)
  const newEscrowV2 = await deployOne("SubAgentEscrowDriverV2", deploySpecs[4].args);

  const [p1After, depAfter] = await Promise.all([
    provider.getBalance(P1_ADDR),
    provider.getBalance(DEP_ADDR),
  ]);

  const receiptDoc = {
    order: "ORDER-0075",
    chainId: active.chainId,
    executedAtUtc: new Date().toISOString(),
    signer: wallet.address,
    trackB_reanchor443: {
      stateAnchor: reanchorPlan.stateAnchor,
      agentId: 1,
      txHash: reanchorRcpt.hash,
      blockNumber: reanchorRcpt.blockNumber,
      gasUsed: reanchorRcpt.gasUsed.toString(),
      epoch: latest.epoch.toString(),
      memoryCid: latest.memoryCid,
      traceCid: latest.traceCid,
    },
    trackC_contracts: {
      ResearchSandboxRegistry: newSandbox,
      EscrowArbitrator: newArbitrator,
      TaskOrderbook: newTaskOrderbook,
      EscrowArbitratorBindTx: {
        txHash: bindRcpt.hash,
        blockNumber: bindRcpt.blockNumber,
        gasUsed: bindRcpt.gasUsed.toString(),
        boundOrderbook,
      },
      SubAgentEscrowDriverV2: newEscrowV2,
    },
    skippedStateful: {
      ERC8004IdentityRegistry: "0xa9de6799ADDa97Bf948c598E98bbF69216eE1EA5 (#429 kept open for future v4/factory migration)",
    },
    postDeployBalances: {
      principal1Eth: ethers.formatEther(p1After),
      deployerEth: ethers.formatEther(depAfter),
    },
  };
  const outPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-order-0075.json");
  fs.writeFileSync(outPath, JSON.stringify(receiptDoc, null, 2) + "\n");
  console.log(JSON.stringify(receiptDoc, null, 2));
}

main().catch((err) => {
  console.error("ERROR:", err?.message || err);
  process.exit(1);
});
