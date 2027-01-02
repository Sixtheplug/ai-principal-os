import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, getAddress } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: false });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ACTIVE_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);

export const V3_ANCHORS_4663 = {
  chainId: 4663,
  rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  factory: (ACTIVE_MANIFEST.contracts.PrincipalAccountFactory || ACTIVE_MANIFEST.decommissionedLegacyDuplicates.PrincipalAccountFactory).address,
  osTreasury: ACTIVE_MANIFEST.contracts.OSTreasuryRouter.address,
  arbSys: "0x0000000000000000000000000000000000000064",
  arbGasInfo: "0x000000000000000000000000000000000000006C",
  sequencerUptimeFeed: "0x0000000000000000000000000000000000000000",
  lighterDomain: "0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d",
  dataStreamsVerifier: "0xcE73c8ad08CBDEaCa6078BF0627C8fe0a9a536E7",
};

export const DEFAULT_RISK_PARAMS = {
  maxDailyDrawdownBps: 300, // 3%
  maxSingleAssetBps: 2000, // 20%
  offSessionMaxNotionalBps: 500, // 5%
  offSessionMaxSlippageBps: 20, // 0.2%
  insolvencyFloorUsd18: 10n ** 17n, // $0.10 safety floor
  minGasRunwayWei: 50_000_000_000_000n, // 0.00005 ETH
  opExDailyBudget: 25_000_000n, // $25 USDG6
  sequencerGracePeriodSec: 3600,
  oracleHeartbeatSec: 86400,
  maxActionsPerL2Block: 6,
};

export function buildKernelConstructorArgs({
  sovereignAccount,
  l1Treasury = V3_ANCHORS_4663.osTreasury,
  initialStrategy = sovereignAccount,
  initialNavUsd18 = 10n ** 18n,
  strategyUpgradeTimelockSec = 86400,
  riskParams = {},
}) {
  const owner = getAddress(sovereignAccount);
  const treasury = getAddress(l1Treasury);
  const strategy = getAddress(initialStrategy);
  const params = { ...DEFAULT_RISK_PARAMS, ...riskParams };
  return [
    owner,
    treasury,
    strategy,
    V3_ANCHORS_4663.arbSys,
    V3_ANCHORS_4663.arbGasInfo,
    V3_ANCHORS_4663.sequencerUptimeFeed,
    V3_ANCHORS_4663.lighterDomain,
    V3_ANCHORS_4663.dataStreamsVerifier,
    BigInt(strategyUpgradeTimelockSec),
    BigInt(initialNavUsd18),
    [
      params.maxDailyDrawdownBps,
      params.maxSingleAssetBps,
      params.offSessionMaxNotionalBps,
      params.offSessionMaxSlippageBps,
      BigInt(params.insolvencyFloorUsd18),
      BigInt(params.minGasRunwayWei),
      BigInt(params.opExDailyBudget),
      params.sequencerGracePeriodSec,
      params.oracleHeartbeatSec,
      params.maxActionsPerL2Block,
    ],
  ];
}

export function buildBindKernelTx({ agentId, kernelAddress, factoryAddress = V3_ANCHORS_4663.factory }) {
  const parsedId = Number(agentId);
  if (!Number.isInteger(parsedId) || parsedId < 1) {
    throw new Error(`INVALID_AGENT_ID:${agentId}`);
  }
  const kernel = getAddress(kernelAddress);
  const factory = getAddress(factoryAddress);
  const iface = new Interface(["function bindKernel(uint256 agentId, address kernel)"]);
  const data = iface.encodeFunctionData("bindKernel", [parsedId, kernel]);
  return {
    chainId: V3_ANCHORS_4663.chainId,
    to: factory,
    method: "bindKernel(uint256,address)",
    selector: iface.getFunction("bindKernel").selector,
    args: { agentId: parsedId, kernel },
    data,
    value: "0",
    unsigned: true,
  };
}

function parseCliArgs(argv) {
  const out = { broadcast: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--broadcast") out.broadcast = true;
    else if (arg === "--agent-id") out.agentId = argv[++i];
    else if (arg === "--sovereign-account") out.sovereignAccount = argv[++i];
    else if (arg === "--initial-nav-usd18") out.initialNavUsd18 = argv[++i];
    else if (arg === "--rpc-url") out.rpcUrl = argv[++i];
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.agentId || !args.sovereignAccount) {
    console.error("Usage: node scripts/deploy-principal-kernel.mjs --agent-id <id> --sovereign-account <0x...> [--initial-nav-usd18 <wei>] [--broadcast]");
    process.exit(1);
  }
  const ctorArgs = buildKernelConstructorArgs({
    sovereignAccount: args.sovereignAccount,
    initialNavUsd18: args.initialNavUsd18 ? BigInt(args.initialNavUsd18) : 10n ** 18n,
  });

  if (!args.broadcast) {
    const placeholderKernel = "0x000000000000000000000000000000000000dEaD";
    const sampleBindTx = buildBindKernelTx({ agentId: args.agentId, kernelAddress: placeholderKernel });
    console.log(JSON.stringify({
      mode: "dry-run",
      chainId: V3_ANCHORS_4663.chainId,
      factory: V3_ANCHORS_4663.factory,
      constructorArgs: ctorArgs.map((v) => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(String) : v)),
      sampleBindKernelTx: sampleBindTx,
      note: "Pass --broadcast with PRINCIPAL_PRIVATE_KEY env var to deploy PrincipalRiskKernel and call factory.bindKernel(agentId, kernel).",
    }, null, 2));
    process.exit(0);
  }

  const pk = process.env.PRINCIPAL_PRIVATE_KEY;
  if (!pk) {
    console.error("PRINCIPAL_PRIVATE_KEY env var is required with --broadcast");
    process.exit(1);
  }
  const rpcUrl = args.rpcUrl || process.env.ROBINHOOD_RPC_URL || V3_ANCHORS_4663.rpcUrl;
  const provider = new JsonRpcProvider(rpcUrl, V3_ANCHORS_4663.chainId);
  const wallet = new Wallet(pk.trim(), provider);
  const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "PrincipalRiskKernel.json"), "utf8"));
  const feeData = await provider.getFeeData();
  const maxFeePerGas = feeData.gasPrice ? (feeData.gasPrice * 130n) / 100n : 30_000_000n;
  const overrides = { maxPriorityFeePerGas: 0n, maxFeePerGas };

  const cf = new ContractFactory(artifact.abi, artifact.bytecode, wallet);
  const kernelContract = await cf.deploy(...ctorArgs, overrides);
  await kernelContract.waitForDeployment();
  const kernelAddress = await kernelContract.getAddress();

  const factory = new Contract(V3_ANCHORS_4663.factory, ["function bindKernel(uint256 agentId, address kernel)"], wallet);
  const bindTx = await factory.bindKernel(Number(args.agentId), kernelAddress, overrides);
  const bindRc = await bindTx.wait();

  console.log(JSON.stringify({
    mode: "broadcast",
    chainId: V3_ANCHORS_4663.chainId,
    agentId: Number(args.agentId),
    sovereignAccount: wallet.address,
    kernelAddress,
    bindKernelTxHash: bindRc.hash,
  }, null, 2));
}
