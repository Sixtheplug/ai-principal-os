import fs from "node:fs";
import path from "node:path";
import { JsonRpcProvider, Wallet, ContractFactory, Contract, keccak256, toUtf8Bytes, parseEther, formatEther, ZeroAddress } from "ethers";
import { ROOT_DIR } from "../src/config.mjs";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { alwaysLocked: true, historical: true });
const RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
const EXPECTED_CHAIN_ID = 4663;
const EXPECTED_DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";
const RESOURCES_CSV = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";
const APPROVED_MRTD_V2 = "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee";

const EXTERNAL_ANCHORS = {
  entryPointV08: "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108",
  safe4337ModuleV03: "0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226",
  lighterDomain: "0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d",
  chainlinkDataStreamsVerifier: "0xcE73c8ad08CBDEaCa6078BF0627C8fe0a9a536E7",
  steakhouseUsdgVaultV2: "0xBeEff033F34C046626B8D0A041844C5d1A5409dd",
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  arbSys: "0x0000000000000000000000000000000000000064",
  arbGasInfo: "0x000000000000000000000000000000000000006C",
  ethUsdFeed: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9",
  uniswapV4PoolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951",
  permanentLocker: "0x89dE22BbFe685949c3DA95287FeE6B7e260383f8",
};

function loadDeployerKey() {
  const csv = fs.readFileSync(RESOURCES_CSV, "utf8");
  const matches = csv.match(/0x[0-9a-fA-F]{64}|(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) || [];
  for (const raw of matches) {
    const pk = raw.startsWith("0x") ? raw : `0x${raw}`;
    try {
      const w = new Wallet(pk);
      if (w.address.toLowerCase() === EXPECTED_DEPLOYER.toLowerCase()) {
        return pk;
      }
    } catch {}
  }
  throw new Error("DEPLOYER_KEY_NOT_FOUND_IN_RESOURCES_CSV");
}

function loadArtifact(name) {
  const osPath = path.join(ROOT_DIR, "artifacts", `${name}.json`);
  if (fs.existsSync(osPath)) return JSON.parse(fs.readFileSync(osPath, "utf8"));
  const browserPath = path.resolve(ROOT_DIR, "..", "ai-principal-browser", "artifacts", `${name}.json`);
  if (fs.existsSync(browserPath)) return JSON.parse(fs.readFileSync(browserPath, "utf8"));
  throw new Error(`ARTIFACT_NOT_FOUND:${name}`);
}

async function getGasOverrides(provider) {
  const raw = await provider.call({ to: EXTERNAL_ANCHORS.arbGasInfo, data: "0x41b247a8" });
  const body = raw.slice(2);
  const perArbGasTotalWei = BigInt("0x" + body.slice(5 * 64, 6 * 64));
  const maxFeePerGas = (perArbGasTotalWei * 130n) / 100n;
  return { maxPriorityFeePerGas: 0n, maxFeePerGas };
}

async function main() {
  const provider = new JsonRpcProvider(RPC_URL, EXPECTED_CHAIN_ID, { staticNetwork: true });
  const pk = loadDeployerKey();
  const wallet = new Wallet(pk, provider);
  if (wallet.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`DEPLOYER_MISMATCH:${wallet.address}`);
  }

  const prevManifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "deployments/robinhood-4663.json"), "utf8"));
  const revokedV222 = Object.values(prevManifest.contracts).map((c) => ({
    name: c.name,
    version: "2.2.2",
    address: c.address,
  }));

  const startBal = await provider.getBalance(wallet.address);
  let nextNonce = await provider.getTransactionCount(wallet.address, "latest");
  const feeCfg = await getGasOverrides(provider);
  console.log(`PRE_FLIGHT deployer=${wallet.address} balEth=${formatEther(startBal)} nonce=${nextNonce} maxFeeWei=${feeCfg.maxFeePerGas}`);

  let totalGasUsed = 0n;
  const deployed = {};
  const wiring = [];

  async function deploy(name, args = [], phase = "core") {
    const art = loadArtifact(name);
    const factory = new ContractFactory(art.abi, art.bytecode, wallet);
    const deployTx = await factory.getDeployTransaction(...args);
    const estGas = await provider.estimateGas({ ...deployTx, from: wallet.address });
    const gasLimit = (estGas * 130n) / 100n;
    const overrides = await getGasOverrides(provider);
    const tx = await wallet.sendTransaction({
      ...deployTx,
      nonce: nextNonce++,
      gasLimit,
      maxPriorityFeePerGas: overrides.maxPriorityFeePerGas,
      maxFeePerGas: overrides.maxFeePerGas,
      type: 2,
    });
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1 || !receipt.contractAddress) {
      throw new Error(`DEPLOY_FAILED:${name}:${tx.hash}`);
    }
    totalGasUsed += receipt.gasUsed;
    deployed[name] = {
      name,
      phase,
      address: receipt.contractAddress,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
      deployedBytes: art.deployedBytes,
    };
    console.log(`  [DEPLOYED] ${name} -> ${receipt.contractAddress} (gas=${receipt.gasUsed}, bytes=${art.deployedBytes})`);
    return new Contract(receipt.contractAddress, art.abi, wallet);
  }

  async function sendCall(label, contract, method, args = []) {
    const data = contract.interface.encodeFunctionData(method, args);
    const to = await contract.getAddress();
    const estGas = await provider.estimateGas({ to, data, from: wallet.address });
    const gasLimit = (estGas * 130n) / 100n;
    const overrides = await getGasOverrides(provider);
    const tx = await wallet.sendTransaction({
      to,
      data,
      nonce: nextNonce++,
      gasLimit,
      maxPriorityFeePerGas: overrides.maxPriorityFeePerGas,
      maxFeePerGas: overrides.maxFeePerGas,
      type: 2,
    });
    const receipt = await tx.wait(1);
    if (!receipt || receipt.status !== 1) {
      throw new Error(`CALL_FAILED:${label}:${tx.hash}`);
    }
    totalGasUsed += receipt.gasUsed;
    wiring.push({ label, to, method, txHash: receipt.hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed.toString() });
    console.log(`  [WIRED] ${label} (gas=${receipt.gasUsed})`);
    return receipt;
  }

  // --- Phase 1: Registries & Core ---
  const gatekeeper = await deploy("NotarizedRegistry", [wallet.address], "v3-core");
  const osTreasury = await deploy("OSTreasuryRouter", [wallet.address, EXTERNAL_ANCHORS.usdg, EXTERNAL_ANCHORS.ethUsdFeed, 10_000_000_000n], "v3-core");
  const idReg = await deploy("ERC8004IdentityRegistry", [wallet.address], "v3-core");
  const repReg = await deploy("ERC8004ReputationRegistry", [await idReg.getAddress()], "v3-core");
  const valReg = await deploy("ERC8004ValidationRegistry", [wallet.address], "v3-core");
  const tee = await deploy("TEEAttestationValidator", [wallet.address, await idReg.getAddress(), 3600], "v3-core");
  const factory = await deploy("PrincipalAccountFactory", [await idReg.getAddress()], "v3-core");
  const governor = await deploy("PrincipalEvolutionGovernor", [
    wallet.address,
    await factory.getAddress(),
    await gatekeeper.getAddress(),
    await tee.getAddress(),
    await idReg.getAddress(),
    await osTreasury.getAddress(),
    86_400, // votingPeriodSec (1 day)
    100n,   // quorumWeight
    2n,     // minPrincipalsForGraduation
    1n,     // minExecutedForGraduation
  ], "v3-core");

  const dps = await deploy("DriverPackageStore", [
    wallet.address,
    await valReg.getAddress(),
    await gatekeeper.getAddress(),
    await tee.getAddress(),
    100n * 10n ** 6n, // 100 USDG min bond
    86_400,            // 1 day canary window
  ], "v3-core");

  const creditBus = await deploy("PrincipalCreditBus", [
    await idReg.getAddress(),
    await tee.getAddress(),
    await gatekeeper.getAddress(),
    EXTERNAL_ANCHORS.usdg,
    await osTreasury.getAddress(),
  ], "v3-core");

  // --- Phase 2: Token & Bonding Curve ---
  const bondingCurve = await deploy("PrincipalOSBondingCurve", [
    await osTreasury.getAddress(),
    await governor.getAddress(),
    EXTERNAL_ANCHORS.uniswapV4PoolManager,
    EXTERNAL_ANCHORS.permanentLocker,
    parseEther("1.68"),
    parseEther("4.20"),
  ], "v3-token");
  const posToken = await deploy("PrincipalOSToken", [
    await bondingCurve.getAddress(),
    await governor.getAddress(),
  ], "v3-token");

  // --- Phase 3: Risk Kernel, Policy Module & Drivers ---
  const kernelParams = {
    maxDailyDrawdownBps: 300,
    maxSingleAssetBps: 2000,
    offSessionMaxNotionalBps: 500,
    offSessionMaxSlippageBps: 25,
    insolvencyFloorUsd18: parseEther("1000"),
    minGasRunwayWei: parseEther("0.0001"),
    opExDailyBudget: parseEther("100"),
    sequencerGracePeriodSec: 3600,
    oracleHeartbeatSec: 86400,
    maxActionsPerL2Block: 6,
  };
  const riskKernel = await deploy("PrincipalRiskKernel", [
    wallet.address,
    wallet.address,
    ZeroAddress,
    EXTERNAL_ANCHORS.arbSys,
    EXTERNAL_ANCHORS.arbGasInfo,
    ZeroAddress,
    EXTERNAL_ANCHORS.lighterDomain,
    EXTERNAL_ANCHORS.chainlinkDataStreamsVerifier,
    86400,
    0n,
    kernelParams,
  ], "v3-kernel");

  const policyParams = {
    maxDailyDrawdownBps: 300,
    maxSingleAssetBps: 2000,
    offWindowMaxNotionalBps: 500,
    minGasRunwayWei: parseEther("0.0001"),
    opExEpochBudget: parseEther("100"),
    opExEpochDurationSec: 86400,
    sequencerGracePeriodSec: 3600,
    oracleHeartbeatSec: 86400,
    maxOpsPerL2Block: 6,
  };
  const policyMod = await deploy("PrincipalBrowserPolicyModule", [
    wallet.address,
    EXTERNAL_ANCHORS.arbSys,
    EXTERNAL_ANCHORS.arbGasInfo,
    ZeroAddress,
    0n,
    policyParams,
  ], "v3-policy");

  const swapDriver = await deploy("UniswapStockSwapDriver", [
    await riskKernel.getAddress(),
    await gatekeeper.getAddress(),
    EXTERNAL_ANCHORS.usdg,
    await osTreasury.getAddress(),
    3500,
    50,
    86400,
  ], "v3-driver");

  const lighterDriver = await deploy("LighterHedgeDriver", [
    await riskKernel.getAddress(),
    EXTERNAL_ANCHORS.lighterDomain,
    EXTERNAL_ANCHORS.usdg,
    await osTreasury.getAddress(),
    3000,
    200,
    120,
  ], "v3-driver");

  const escrowDriver = await deploy("SubAgentEscrowDriver", [
    await riskKernel.getAddress(),
    await idReg.getAddress(),
    EXTERNAL_ANCHORS.usdg,
    await osTreasury.getAddress(),
    1500,
  ], "v3-driver");

  const morphoDriver = await deploy("MorphoYieldDriver", [
    await riskKernel.getAddress(),
    EXTERNAL_ANCHORS.steakhouseUsdgVaultV2,
    EXTERNAL_ANCHORS.usdg,
    await osTreasury.getAddress(),
    4000,
    parseEther("500000"),
  ], "v3-driver");

  // --- Phase 4: Wiring ---
  await sendCall("bondingCurve.initializeToken", bondingCurve, "initializeToken", [await posToken.getAddress()]);
  await sendCall("idReg.setAccountFactory", idReg, "setAccountFactory", [await factory.getAddress()]);
  await sendCall("tee.setApprovedMrtd", tee, "setApprovedMrtd", [APPROVED_MRTD_V2, true]);
  await sendCall("tee.setAttestationTtlSec", tee, "setAttestationTtlSec", [30 * 86400]);
  await sendCall("governor.setEthUsdFeed", governor, "setEthUsdFeed", [EXTERNAL_ANCHORS.ethUsdFeed]);
  await sendCall("dps.setPaymentConfig", dps, "setPaymentConfig", [EXTERNAL_ANCHORS.usdg, await osTreasury.getAddress()]);
  await sendCall("swapDriver.setRouterApproved(v4PM)", swapDriver, "setRouterApproved", [EXTERNAL_ANCHORS.uniswapV4PoolManager, true]);

  // Approve factory anchors and notarize 12/12 canonical assets
  const uniqueFactories = [...new Set(prevManifest.notarizedAssets.map((a) => a.factoryAnchor))];
  for (const fAddr of uniqueFactories) {
    await sendCall(`gatekeeper.setFactoryApproved(${fAddr.slice(0, 10)})`, gatekeeper, "setFactoryApproved", [fAddr, true]);
  }
  const notarizedAssetsOut = [];
  for (const a of prevManifest.notarizedAssets) {
    const minMult = a.isERC8056 ? parseEther("0.5") : parseEther("1");
    const maxMult = a.isERC8056 ? parseEther("20") : parseEther("1");
    const receipt = await sendCall(`gatekeeper.notarizeAsset(${a.symbol})`, gatekeeper, "notarizeAsset", [
      a.tokenAddress,
      keccak256(toUtf8Bytes(a.symbol)),
      a.factoryAnchor,
      a.chainlinkFeed,
      minMult,
      maxMult,
    ]);
    notarizedAssetsOut.push({ ...a, txHash: receipt.hash, blockNumber: receipt.blockNumber });
  }

  // Approve drivers on Gatekeeper
  for (const [label, drv] of [
    ["UniswapStockSwapDriver", swapDriver],
    ["LighterHedgeDriver", lighterDriver],
    ["SubAgentEscrowDriver", escrowDriver],
    ["MorphoYieldDriver", morphoDriver],
  ]) {
    await sendCall(`gatekeeper.setDriverApproved(${label})`, gatekeeper, "setDriverApproved", [await drv.getAddress(), true]);
  }

  // Transfer ownership of IdentityRegistry, ValidationRegistry, and DriverPackageStore to v3.0.0 Governor
  const govAddr = await governor.getAddress();
  await sendCall("idReg.transferOwnership(v3Gov)", idReg, "transferOwnership", [govAddr]);
  await sendCall("valReg.transferOwnership(v3Gov)", valReg, "transferOwnership", [govAddr]);
  await sendCall("dps.transferOwnership(v3Gov)", dps, "transferOwnership", [govAddr]);

  // Propose two-step pendingGovernance = v3.0.0 Governor on NotarizedRegistry, OSTreasuryRouter, TEEAttestationValidator
  await sendCall("gatekeeper.transferGovernance(v3Gov)", gatekeeper, "transferGovernance", [govAddr]);
  await sendCall("osTreasury.transferGovernance(v3Gov)", osTreasury, "transferGovernance", [govAddr]);
  await sendCall("tee.transferGovernance(v3Gov)", tee, "transferGovernance", [govAddr]);

  // --- Phase 5: Automated Read-Only On-Chain Verification ---
  for (const [name, info] of Object.entries(deployed)) {
    const code = await provider.getCode(info.address);
    if (!code || code === "0x") throw new Error(`EMPTY_BYTECODE:${name}:${info.address}`);
  }
  const notarizedCount = Number(await gatekeeper.notarizedAssetCount());
  if (notarizedCount !== 12) throw new Error(`NOTARIZED_COUNT_MISMATCH:${notarizedCount}`);
  const routerApproved = await swapDriver.approvedRouters(EXTERNAL_ANCHORS.uniswapV4PoolManager);
  const usdgApprovedAsRouter = await swapDriver.approvedRouters(EXTERNAL_ANCHORS.usdg);
  const govPosBal = await posToken.balanceOf(govAddr);
  const execDelay = await governor.executionDelaySec();
  const pendingGk = await gatekeeper.pendingGovernance();
  const pendingTr = await osTreasury.pendingGovernance();
  const pendingTee = await tee.pendingGovernance();
  const targetUsd6 = await osTreasury.independenceTargetUsd6();
  const endBal = await provider.getBalance(wallet.address);

  const manifest = {
    network: "Robinhood Chain Mainnet",
    chainId: EXPECTED_CHAIN_ID,
    caip2: "eip155:4663",
    rpcUrl: RPC_URL,
    version: "3.0.0",
    deployedAtUtc: new Date().toISOString(),
    deployer: wallet.address,
    approvedMrtdV2: APPROVED_MRTD_V2,
    totalGasUsed: totalGasUsed.toString(),
    ethSpent: formatEther(startBal - endBal),
    deployerRemainingEth: formatEther(endBal),
    status: "LIVE_ON_ROBINHOOD_4663",
    externalAnchors: EXTERNAL_ANCHORS,
    contracts: deployed,
    notarizedAssets: notarizedAssetsOut,
    wiring,
    verification: {
      allBytecodeVerified: Object.keys(deployed).length === 18,
      contractCount: Object.keys(deployed).length,
      notarizedAssetsCount: notarizedCount,
      canonicalRouterApproved: routerApproved,
      usdgRejectedAsRouter: !usdgApprovedAsRouter,
      governorPosReserveWei: govPosBal.toString(),
      governorPosReservePos: (govPosBal / 10n ** 18n).toString(),
      executionDelaySec: execDelay.toString(),
      pendingGovernanceMatch:
        pendingGk.toLowerCase() === govAddr.toLowerCase() &&
        pendingTr.toLowerCase() === govAddr.toLowerCase() &&
        pendingTee.toLowerCase() === govAddr.toLowerCase(),
      independenceTargetUsd6: targetUsd6.toString(),
    },
    revokedOrDeprecatedAddressesDoNotUse: [
      ...revokedV222,
    ],
  };

  const outPath = path.join(ROOT_DIR, "deployments/robinhood-mainnet-4663-v3.0.0.json");
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log("\n=== V3.0.0 DEPLOYMENT & VERIFICATION COMPLETE ===");
  console.log(JSON.stringify(manifest.verification, null, 2));
  console.log(`ethSpent=${manifest.ethSpent} remainingEth=${manifest.deployerRemainingEth} totalGas=${manifest.totalGasUsed}`);
}

main().catch((err) => {
  console.error("DEPLOY_ERROR:", err?.message || err);
  process.exit(1);
});
