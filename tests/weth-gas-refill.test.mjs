import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const USDG_DEC = 1_000_000n;
const MOCK_FACTORY = "0x000000000000000000000000000000000000fac7";

const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_PRINCIPAL = hexToBytes("0x" + "22".repeat(32));
const PK_BORROWER = hexToBytes("0x" + "33".repeat(32));
const PK_SUBAGENT = hexToBytes("0x" + "44".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_PRINCIPAL = createAddressFromPrivateKey(PK_PRINCIPAL);
const ADDR_BORROWER = createAddressFromPrivateKey(PK_BORROWER);
const ADDR_SUBAGENT = createAddressFromPrivateKey(PK_SUBAGENT);

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_PRINCIPAL, ADDR_BORROWER, ADDR_SUBAGENT]) {
    await vm.stateManager.putAccount(addr, createAccount({ balance: parseEther("100") }));
  }

  let currentTs = 1_766_500_000n;
  const nonces = new Map();

  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const key = from.toString();
    const nonce = nonces.get(key) ?? 0n;
    nonces.set(key, nonce + 1n);
    const tx = createLegacyTx(
      { nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }

  async function deploy(name, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const encoded = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: art.bytecode + encoded });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress, iface };
  }

  async function callTx(contract, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const res = await sendTx({ pk, from, to: contract.address, data });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} reverted: ${res.execResult.exceptionError?.error}`);
    return res;
  }

  async function viewCall(contract, fn, args = []) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: contract.address, data: hexToBytes(data), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return contract.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  async function sendRawEth(to, value, pk = PK_OWNER, from = ADDR_OWNER) {
    return sendTx({ pk, from, to, data: "0x", value });
  }
  async function getEthBalance(addr) {
    const acct = await vm.stateManager.getAccount(addr);
    return acct ? acct.balance : 0n;
  }
  return { deploy, callTx, viewCall, sendRawEth, getEthBalance, getTs: () => currentTs };
}

test("WETH gas self-refill: 0% fee on USDG->WETH, direct delivery, exact 3% of realized profit on WETH->USDG, no uiMultiplier needed", async () => {
  const env = await setupEnv();
  const usdg = await env.deploy("MockUsdgToken", []);
  const ethFeed = await env.deploy("MockEthUsdFeed", []);
  const osTreasury = await env.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address.toString(), ethFeed.address.toString(), 10_000n * USDG_DEC]);
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const weth = await env.deploy("MockWETH", []);
  const router = await env.deploy("MockSwapRouter", []);

  await env.callTx(gatekeeper, "setFactoryApproved", [MOCK_FACTORY, true]);
  await env.callTx(gatekeeper, "notarizeAsset", [usdg.address.toString(), keccak256(toUtf8Bytes("USDG")), MOCK_FACTORY, ethFeed.address.toString(), parseEther("0.5"), parseEther("2")]);
  await env.callTx(gatekeeper, "notarizeAsset", [weth.address.toString(), keccak256(toUtf8Bytes("WETH")), MOCK_FACTORY, ethFeed.address.toString(), parseEther("1"), parseEther("1")]);

  const swapDriver = await env.deploy("UniswapStockSwapDriver", [ADDR_OWNER.toString(), gatekeeper.address.toString(), usdg.address.toString(), osTreasury.address.toString(), 3500, 50, 3600]);
  await env.callTx(swapDriver, "setRouterApproved", [router.address.toString(), true]);

  await env.callTx(weth, "mint", [router.address.toString(), parseEther("10")]);
  await env.callTx(usdg, "mint", [router.address.toString(), 5_000n * USDG_DEC]);
  await env.callTx(usdg, "mint", [ADDR_PRINCIPAL.toString(), 2_000n * USDG_DEC]);
  await env.callTx(usdg, "approve", [swapDriver.address.toString(), 2_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);

  // Gas refill: 1,000 USDG -> 1 WETH ($1,000/ETH). 0% fee, WETH lands directly with the Principal.
  await env.callTx(ethFeed, "setFeed", [1_000_00000000n, env.getTs()]);
  const buy = router.iface.encodeFunctionData("swap", [usdg.address.toString(), 1_000n * USDG_DEC, weth.address.toString(), parseEther("1")]);
  await env.callTx(swapDriver, "buyStockToken", [weth.address.toString(), router.address.toString(), buy, 1_000n * USDG_DEC, parseEther("1")], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(weth, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0], parseEther("1"));
  assert.equal((await env.viewCall(weth, "balanceOf", [swapDriver.address.toString()]))[0], 0n);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 0n);
  assert.equal((await env.viewCall(osTreasury, "maintenanceFeeRevenueUsd6"))[0], 0n);

  // Sell at a loss (0.5 WETH @ $800 = $400) -> 0 fee
  await env.callTx(ethFeed, "setFeed", [800_00000000n, env.getTs()]);
  await env.callTx(weth, "approve", [swapDriver.address.toString(), parseEther("1")], PK_PRINCIPAL, ADDR_PRINCIPAL);
  const loss = router.iface.encodeFunctionData("swap", [weth.address.toString(), parseEther("0.5"), usdg.address.toString(), 400n * USDG_DEC]);
  await env.callTx(swapDriver, "sellStockToken", [weth.address.toString(), router.address.toString(), loss, parseEther("0.5"), 400n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 0n);

  // Sell remaining 0.5 WETH (basis 500, @ $2,000 = $1,000) -> +500 profit -> exactly 15 USDG fee
  await env.callTx(ethFeed, "setFeed", [2_000_00000000n, env.getTs()]);
  const before = (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0];
  const win = router.iface.encodeFunctionData("swap", [weth.address.toString(), parseEther("0.5"), usdg.address.toString(), 1_000n * USDG_DEC]);
  await env.callTx(swapDriver, "sellStockToken", [weth.address.toString(), router.address.toString(), win, parseEther("0.5"), 985n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0] - before, 985n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 15n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "maintenanceFeeRevenueUsd6"))[0], 15n * USDG_DEC);
});

test("PrincipalRiskKernel implements receive() external payable {} and accepts native ETH from WETH.withdraw() / POS sell()", async () => {
  const env = await setupEnv();
  const params = {
    maxDailyDrawdownBps: 300,
    maxSingleAssetBps: 2000,
    offSessionMaxNotionalBps: 500,
    offSessionMaxSlippageBps: 20,
    insolvencyFloorUsd18: parseEther("1000"),
    minGasRunwayWei: parseEther("0.01"),
    opExDailyBudget: parseEther("100"),
    sequencerGracePeriodSec: 3600,
    oracleHeartbeatSec: 86400,
    maxActionsPerL2Block: 6,
  };
  const kernel = await env.deploy("PrincipalRiskKernel", [
    ADDR_PRINCIPAL.toString(),
    ADDR_OWNER.toString(),
    ADDR_OWNER.toString(),
    "0x0000000000000000000000000000000000000064",
    "0x000000000000000000000000000000000000006C",
    "0x0000000000000000000000000000000000000000",
    "0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d",
    "0xcE73c8ad08CBDEaCa6078BF0627C8fe0a9a536E7",
    86400,
    parseEther("10000"),
    params,
  ]);

  // Direct native ETH transfer into PrincipalRiskKernel (models WETH.withdraw() & POS bonding curve sell())
  const res = await env.sendRawEth(kernel.address, parseEther("0.25"));
  assert.equal(res.execResult.exceptionError, undefined, "PrincipalRiskKernel rejected native ETH transfer");
  assert.equal(await env.getEthBalance(kernel.address), parseEther("0.25"));
});
