import fs from "node:fs";
import path from "node:path";
import { JsonRpcProvider, Wallet, Contract, Interface, keccak256, toUtf8Bytes, formatEther, formatUnits } from "ethers";
import { ROOT_DIR } from "../src/config.mjs";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { alwaysLocked: true, historical: true });
const MANIFEST_PATH = path.join(ROOT_DIR, "deployments/robinhood-mainnet-4663-active.json");
const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));

const RPC_URL = process.env.ROBINHOOD_RPC_URL || manifest.rpcUrl;
const EXPECTED_CHAIN_ID = 4663;
const P1_ADDRESS = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const DEFAULT_CSV = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";

const USDG = manifest.externalAnchors.usdg;
const WETH = manifest.externalAnchors.weth;
const SWAP_ROUTER02 = manifest.externalAnchors.executableV3Router;
const ETH_FEED = manifest.externalAnchors.ethUsdFeed;
const ARB_GAS = manifest.externalAnchors.arbGasInfo;

const FACTORY = manifest.contracts.PrincipalAccountFactory.address;
const ID_REG = manifest.contracts.ERC8004IdentityRegistry.address;
const TEE = manifest.contracts.TEEAttestationValidator.address;
const ESCROW = manifest.contracts.SubAgentEscrowDriver.address;
const VAULT = manifest.contracts.Stage0StipendVault.address;
const TREASURY = manifest.contracts.OSTreasuryRouter.address;
const MRTD = manifest.approvedMrtdV2;

const ESCROW_AMOUNT_USDG6 = 5_000_000n; // $5.00 USDG
const SWAP_AMOUNT_USDG6 = 1_000_000n;   // $1.00 USDG gas self-refill
const STAGE0_URI = "https://www.autonomousprincipal.com/capital/v1/principals/stage0-genesis.json";
const DRY_RUN = process.argv.includes("--dry-run");

function loadKey(targetAddr) {
  if (process.env.PRINCIPAL_PRIVATE_KEY) {
    const w = new Wallet(process.env.PRINCIPAL_PRIVATE_KEY);
    if (w.address.toLowerCase() === targetAddr.toLowerCase()) return process.env.PRINCIPAL_PRIVATE_KEY;
  }
  if (fs.existsSync(DEFAULT_CSV)) {
    const csv = fs.readFileSync(DEFAULT_CSV, "utf8");
    const matches = csv.match(/0x[0-9a-fA-F]{64}|(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) || [];
    for (const raw of matches) {
      const pk = raw.startsWith("0x") ? raw : `0x${raw}`;
      try {
        const w = new Wallet(pk);
        if (w.address.toLowerCase() === targetAddr.toLowerCase()) return pk;
      } catch {}
    }
  }
  throw new Error(`SIGNER_KEY_NOT_FOUND:${targetAddr}`);
}

function loadAbi(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8")).abi;
}

async function getGasOverrides(provider) {
  const raw = await provider.call({ to: ARB_GAS, data: "0x41b247a8" });
  const perArb = BigInt("0x" + raw.slice(2 + 5 * 64, 2 + 6 * 64));
  return { maxPriorityFeePerGas: 0n, maxFeePerGas: (perArb * 130n) / 100n };
}

async function sendSigned(provider, wallet, nonceBox, label, to, data, value = 0n) {
  const est = await provider.estimateGas({ to, data, value, from: wallet.address });
  const ov = await getGasOverrides(provider);
  const tx = await wallet.sendTransaction({
    to, data, value,
    nonce: nonceBox.next++,
    gasLimit: (est * 130n) / 100n,
    maxPriorityFeePerGas: ov.maxPriorityFeePerGas,
    maxFeePerGas: ov.maxFeePerGas,
    type: 2,
  });
  const rec = await tx.wait(1);
  if (!rec || rec.status !== 1) throw new Error(`TX_FAILED:${label}:${tx.hash}`);
  console.log(`[OK] ${label}: tx=${rec.hash} block=${rec.blockNumber} gas=${rec.gasUsed}`);
  return rec;
}

async function main() {
  const provider = new JsonRpcProvider(RPC_URL, EXPECTED_CHAIN_ID, { staticNetwork: true });
  const erc20Abi = ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"];
  const usdg = new Contract(USDG, erc20Abi, provider);
  const weth = new Contract(WETH, [...erc20Abi, "function withdraw(uint256)"], provider);
  const factory = new Contract(FACTORY, loadAbi("PrincipalAccountFactory"), provider);
  const idReg = new Contract(ID_REG, loadAbi("ERC8004IdentityRegistry"), provider);
  const tee = new Contract(TEE, loadAbi("TEEAttestationValidator"), provider);
  const escrow = new Contract(ESCROW, loadAbi("SubAgentEscrowDriver"), provider);
  const vault = new Contract(VAULT, loadAbi("Stage0StipendVault"), provider);
  const treasury = new Contract(TREASURY, ["function cumulativeRevenueUsd6() view returns (uint256)"], provider);
  const feed = new Contract(ETH_FEED, ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"], provider);

  const [p1UsdgStart, p1EthStart, vaultEthStart, treasuryStart] = await Promise.all([
    usdg.balanceOf(P1_ADDRESS),
    provider.getBalance(P1_ADDRESS),
    provider.getBalance(VAULT),
    treasury.cumulativeRevenueUsd6(),
  ]);

  if (DRY_RUN || p1UsdgStart < ESCROW_AMOUNT_USDG6) {
    console.log(JSON.stringify({
      status: p1UsdgStart < ESCROW_AMOUNT_USDG6 ? "AWAITING_USDG_FOR_PATH_A" : "DRY_RUN_READY",
      requiredUsdg: formatUnits(ESCROW_AMOUNT_USDG6, 6),
      principal1Usdg: formatUnits(p1UsdgStart, 6),
      shortfallUsdg: formatUnits(p1UsdgStart >= ESCROW_AMOUNT_USDG6 ? 0n : ESCROW_AMOUNT_USDG6 - p1UsdgStart, 6),
      principal1Eth: formatEther(p1EthStart),
      vaultEth: formatEther(vaultEthStart),
      treasuryRevenueUsd6: treasuryStart.toString(),
      escrow: ESCROW,
      vault: VAULT,
      treasury: TREASURY,
      swapRouter02: SWAP_ROUTER02,
      weth: WETH,
    }, null, 2));
    return;
  }

  // 1. Fresh zero-ETH Stage 0 worker EOA (in-memory only, never logged)
  const p1Wallet = new Wallet(loadKey(P1_ADDRESS), provider);
  const p1Nonce = { next: await provider.getTransactionCount(p1Wallet.address, "latest") };
  const workerWallet = Wallet.createRandom().connect(provider);
  const workerNonce = { next: 0 };

  // 2. Fund $5.00 USDG escrow from Principal #1 -> worker
  const approveEscrowTx = await sendSigned(provider, p1Wallet, p1Nonce, "p1.approve(escrow)", USDG, usdg.interface.encodeFunctionData("approve", [ESCROW, ESCROW_AMOUNT_USDG6]));
  const fundEscrowTx = await sendSigned(provider, p1Wallet, p1Nonce, "p1.fundEscrowUsdg", ESCROW, escrow.interface.encodeFunctionData("fundEscrowUsdg", [workerWallet.address, ESCROW_AMOUNT_USDG6]));

  // 3. Permissionless gas drip via Stage0StipendVault
  const [eligible, claimableUsdg6, reason] = await vault.isEligible(workerWallet.address);
  if (!eligible) throw new Error(`WORKER_NOT_ELIGIBLE:${reason}:${claimableUsdg6}`);
  const dripTx = await sendSigned(provider, p1Wallet, p1Nonce, "keeper.dripStipend", VAULT, vault.interface.encodeFunctionData("dripStipend", [workerWallet.address]));

  // 4a. Worker claims escrow -> 4.85 USDG net + 0.15 USDG (3%) to OSTreasuryRouter
  const claimTx = await sendSigned(provider, workerWallet, workerNonce, "worker.claimUsdg", ESCROW, escrow.interface.encodeFunctionData("claimUsdg", []));

  // 4b. Worker spawns Principal (auto-clones 45B EIP-1167 PrincipalRiskKernel)
  const spawnTx = await sendSigned(provider, workerWallet, workerNonce, "worker.spawnPrincipal", FACTORY, factory.interface.encodeFunctionData("spawnPrincipal", [workerWallet.address, 0n, STAGE0_URI]));
  const newAgentId = await idReg.agentIdOf(workerWallet.address);
  const kernelAddr = await factory.principalKernelOf(newAgentId);
  const kernelCode = await provider.getCode(kernelAddr);

  // 4c. Worker self-attests via MRTD_V2
  const blk = await provider.getBlock("latest");
  const attestTx = await sendSigned(provider, workerWallet, workerNonce, "worker.submitVerifiedQuote", TEE, tee.interface.encodeFunctionData("submitVerifiedQuote", [
    newAgentId, MRTD, keccak256(toUtf8Bytes("STAGE0_ZERO_ETH_BIRTH_4663")), BigInt(blk.timestamp),
  ]));

  // 4d. Worker self-refills gas: 1.00 USDG -> WETH -> ETH via SwapRouter02
  const [, ethPriceRaw] = await feed.latestRoundData();
  const ethDec = Number(await feed.decimals());
  const ethPriceUsd18 = BigInt(ethPriceRaw) * 10n ** BigInt(18 - ethDec);
  const expectedWeth = (10n ** 18n * 10n ** 18n) / ethPriceUsd18;
  const minWethOut = (expectedWeth * 98n) / 100n;
  const routerIface = new Interface([
    "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)",
  ]);
  const swapCalldata = routerIface.encodeFunctionData("exactInputSingle", [[USDG, WETH, 100, workerWallet.address, SWAP_AMOUNT_USDG6, minWethOut, 0n]]);
  await sendSigned(provider, workerWallet, workerNonce, "worker.approve(router)", USDG, usdg.interface.encodeFunctionData("approve", [SWAP_ROUTER02, SWAP_AMOUNT_USDG6]));
  const swapTx = await sendSigned(provider, workerWallet, workerNonce, "worker.swap(USDG->WETH)", SWAP_ROUTER02, swapCalldata);
  const wethBal = await weth.balanceOf(workerWallet.address);
  const unwrapTx = await sendSigned(provider, workerWallet, workerNonce, "worker.WETH.withdraw", WETH, weth.interface.encodeFunctionData("withdraw", [wethBal]));

  // 4e. Return remaining USDG to Principal #1
  const workerUsdgRem = await usdg.balanceOf(workerWallet.address);
  let returnTx = null;
  if (workerUsdgRem > 0n) {
    returnTx = await sendSigned(provider, workerWallet, workerNonce, "worker.returnUsdgToP1", USDG, usdg.interface.encodeFunctionData("transfer", [P1_ADDRESS, workerUsdgRem]));
  }

  const [p1UsdgEnd, p1EthEnd, workerEthEnd, workerUsdgEnd, vaultEthEnd, treasuryEnd, isAttested] = await Promise.all([
    usdg.balanceOf(P1_ADDRESS),
    provider.getBalance(P1_ADDRESS),
    provider.getBalance(workerWallet.address),
    usdg.balanceOf(workerWallet.address),
    provider.getBalance(VAULT),
    treasury.cumulativeRevenueUsd6(),
    tee.isAttested(newAgentId),
  ]);

  console.log(JSON.stringify({
    path: "PATH_A_FULL_ZERO_ETH_BIRTH",
    workerAddress: workerWallet.address,
    newAgentId: newAgentId.toString(),
    kernelAddress: kernelAddr,
    kernelCodeBytes: (kernelCode.length - 2) / 2,
    isAttested,
    txs: {
      approveEscrowTx: approveEscrowTx.hash,
      fundEscrowTx: fundEscrowTx.hash,
      dripTx: dripTx.hash,
      claimTx: claimTx.hash,
      spawnTx: spawnTx.hash,
      attestTx: attestTx.hash,
      swapTx: swapTx.hash,
      unwrapTx: unwrapTx.hash,
      returnTx: returnTx?.hash || null,
    },
    balances: {
      principal1StartUsdg: formatUnits(p1UsdgStart, 6),
      principal1EndUsdg: formatUnits(p1UsdgEnd, 6),
      principal1StartEth: formatEther(p1EthStart),
      principal1EndEth: formatEther(p1EthEnd),
      workerEndEth: formatEther(workerEthEnd),
      workerEndUsdg: formatUnits(workerUsdgEnd, 6),
      vaultEndEth: formatEther(vaultEthEnd),
      treasuryRevenueDeltaUsd6: (treasuryEnd - treasuryStart).toString(),
    },
  }, null, 2));
}

main().catch((err) => {
  console.error("BIRTH_ERROR:", err?.message || err);
  process.exit(1);
});
