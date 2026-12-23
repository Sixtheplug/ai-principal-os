import test from "node:test";
import assert from "node:assert/strict";
import { Interface, AbiCoder, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { Address, createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const abiCoder = AbiCoder.defaultAbiCoder();

const PK_SOVEREIGN = hexToBytes("0x" + "11".repeat(32));
const PK_STRATEGY = hexToBytes("0x" + "22".repeat(32));
const PK_CREDITOR = hexToBytes("0x" + "33".repeat(32));
const PK_SUBAGENT = hexToBytes("0x" + "44".repeat(32));

const ADDR_SOVEREIGN = createAddressFromPrivateKey(PK_SOVEREIGN);
const ADDR_STRATEGY = createAddressFromPrivateKey(PK_STRATEGY);
const ADDR_CREDITOR = createAddressFromPrivateKey(PK_CREDITOR);
const ADDR_SUBAGENT = createAddressFromPrivateKey(PK_SUBAGENT);
const L1_TREASURY = "0x000000000000000000000000000000000000BEEF";

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });

  for (const addr of [ADDR_SOVEREIGN, ADDR_STRATEGY, ADDR_CREDITOR, ADDR_SUBAGENT]) {
    await vm.stateManager.putAccount(addr, createAccount({ balance: parseEther("100") }));
  }

  let currentTs = 1_766_400_000n; // Dec 22, 2026
  const nonces = new Map();

  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const key = from.toString();
    const nonce = nonces.get(key) ?? 0n;
    nonces.set(key, nonce + 1n);

    const tx = createLegacyTx(
      {
        nonce,
        gasPrice: 1_000_000_000n,
        gasLimit: 12_000_000n,
        to,
        value,
        data: hexToBytes(data),
      },
      { common }
    ).sign(pk);

    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    const res = await runTx(vm, { tx, block, skipBalance: false });
    return res;
  }

  async function deploy(name, args = [], pk = PK_SOVEREIGN, from = ADDR_SOVEREIGN) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const encoded = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: art.bytecode + encoded });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress, iface };
  }

  async function call({ contract, fn, args = [], pk = PK_SOVEREIGN, from = ADDR_SOVEREIGN, value = 0n }) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const res = await sendTx({ pk, from, to: contract.address, data, value });
    return {
      ok: !res.execResult.exceptionError,
      error: res.execResult.exceptionError,
      returnValue: res.execResult.returnValue,
      decoded: !res.execResult.exceptionError
        ? contract.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue))
        : null,
      logs: res.execResult.logs || [],
    };
  }

  // Deploy mocks
  const arbSys = await deploy("MockArbSys");
  const arbGasInfo = await deploy("MockArbGasInfo");
  const stockToken = await deploy("MockERC8056StockToken", ["NVDA"]);
  const usdg = await deploy("MockERC8056StockToken", ["USDG"]);
  const seqFeed = await deploy("MockSequencerUptimeFeed");
  const stockFeed = await deploy("MockStockTokenPriceFeed");
  const lighter = await deploy("MockLighterDomain");
  const verifier = await deploy("MockDataStreamsVerifier");

  // Set sequencer UP well past grace period, and fresh stock feed ($500)
  await call({ contract: seqFeed, fn: "setState", args: [0, currentTs - 7200n] });
  await call({ contract: stockFeed, fn: "setFeed", args: [500_00000000n, false, currentTs - 60n] });

  const riskParams = {
    maxDailyDrawdownBps: 300,
    maxSingleAssetBps: 2000,
    offSessionMaxNotionalBps: 500,
    offSessionMaxSlippageBps: 25,
    insolvencyFloorUsd18: parseEther("20000"),
    minGasRunwayWei: parseEther("0.1"),
    opExDailyBudget: parseEther("500"),
    sequencerGracePeriodSec: 3600,
    oracleHeartbeatSec: 3600,
    maxActionsPerL2Block: 3,
  };

  const kernel = await deploy("PrincipalRiskKernel", [
    ADDR_SOVEREIGN.toString(),
    L1_TREASURY,
    ADDR_STRATEGY.toString(),
    arbSys.address.toString(),
    arbGasInfo.address.toString(),
    seqFeed.address.toString(),
    lighter.address.toString(),
    verifier.address.toString(),
    3600n, // 1h strategy upgrade timelock
    parseEther("100000"), // $100k initial NAV
    riskParams,
  ]);

  // Fund kernel with 1 ETH gas runway + 50,000 USDG + register NVDA stock feed
  await sendTx({ pk: PK_SOVEREIGN, from: ADDR_SOVEREIGN, to: kernel.address, value: parseEther("1") });
  await call({ contract: usdg, fn: "mint", args: [kernel.address.toString(), parseEther("50000")] });
  await call({ contract: kernel, fn: "registerStockTokenFeed", args: [stockToken.address.toString(), stockFeed.address.toString()] });

  return {
    vm,
    arbSys,
    arbGasInfo,
    stockToken,
    usdg,
    seqFeed,
    stockFeed,
    lighter,
    verifier,
    kernel,
    call,
    advanceTime: (sec) => { currentTs += BigInt(sec); },
    getNow: () => currentTs,
  };
}

test("PrincipalRiskKernel compiles well within Robinhood Chain 96 KB limit", () => {
  assert.ok(compiled.PrincipalRiskKernel.deployedBytes > 0);
  assert.ok(
    compiled.PrincipalRiskKernel.deployedBytes <= 98_304,
    `Expected <= 98304 bytes, got ${compiled.PrincipalRiskKernel.deployedBytes}`
  );
});

test("Dual Oracle Guard enforces sequencer uptime, grace period, oraclePaused(), and heartbeat + ERC-8056 multiplier", async () => {
  const env = await setupEnv();

  // Healthy: $500 (8 dec) -> 500e18
  let r = await env.call({ contract: env.kernel, fn: "readValidatedStockPriceUsd18", args: [env.stockToken.address.toString()] });
  assert.equal(r.ok, true);
  assert.equal(r.decoded[0], parseEther("500"));

  // ERC-8056 uiMultiplier normalization: 1.25x corporate action multiplier
  await env.call({ contract: env.stockToken, fn: "setUiMultiplier", args: [parseEther("1.25")] });
  r = await env.call({
    contract: env.kernel,
    fn: "normalizeUnderlyingToTokenPriceUsd18",
    args: [env.stockToken.address.toString(), parseEther("400")],
  });
  assert.equal(r.ok, true);
  assert.equal(r.decoded[0], parseEther("500"));

  // Advisory oraclePaused() == true MUST revert
  await env.call({ contract: env.stockFeed, fn: "setFeed", args: [500_00000000n, true, env.getNow()] });
  r = await env.call({ contract: env.kernel, fn: "readValidatedStockPriceUsd18", args: [env.stockToken.address.toString()] });
  assert.equal(r.ok, false);

  // Unpause, then trigger stale heartbeat -> MUST revert
  await env.call({ contract: env.stockFeed, fn: "setFeed", args: [500_00000000n, false, env.getNow() - 5000n] });
  r = await env.call({ contract: env.kernel, fn: "readValidatedStockPriceUsd18", args: [env.stockToken.address.toString()] });
  assert.equal(r.ok, false);

  // Fresh feed, but sequencer DOWN -> MUST revert
  await env.call({ contract: env.stockFeed, fn: "setFeed", args: [500_00000000n, false, env.getNow()] });
  await env.call({ contract: env.seqFeed, fn: "setState", args: [1, env.getNow()] });
  r = await env.call({ contract: env.kernel, fn: "readValidatedStockPriceUsd18", args: [env.stockToken.address.toString()] });
  assert.equal(r.ok, false);

  // Sequencer UP, but within grace period -> MUST revert
  await env.call({ contract: env.seqFeed, fn: "setState", args: [0, env.getNow() - 600n] });
  r = await env.call({ contract: env.kernel, fn: "readValidatedStockPriceUsd18", args: [env.stockToken.address.toString()] });
  assert.equal(r.ok, false);
});

test("Weekend/off-session policy profile tightens notional cap & ArbSys rate limit blocks excess actions", async () => {
  const env = await setupEnv();

  // Primary liquidity OPEN: 30 NVDA @ $500 = $15,000 <= $20,000 (20% single-asset cap) -> OK
  let r = await env.call({
    contract: env.kernel,
    fn: "validateStockOrderNotional",
    args: [env.stockToken.address.toString(), parseEther("30"), false],
  });
  assert.equal(r.ok, true);
  assert.equal(r.decoded[0], parseEther("15000"));

  // Switch to weekend / off-session mode -> cap drops to 5% ($5,000), so $15,000 MUST revert
  await env.call({ contract: env.kernel, fn: "setPrimaryLiquidityOpen", args: [false] });
  r = await env.call({
    contract: env.kernel,
    fn: "validateStockOrderNotional",
    args: [env.stockToken.address.toString(), parseEther("30"), false],
  });
  assert.equal(r.ok, false);

  // Risk-reducing exit during off-session is still allowed
  r = await env.call({
    contract: env.kernel,
    fn: "validateStockOrderNotional",
    args: [env.stockToken.address.toString(), parseEther("30"), true],
  });
  assert.equal(r.ok, true);

  // ArbSys per-L2-block rate limit (max 3 actions in same L2 block)
  for (let i = 0; i < 3; i += 1) {
    r = await env.call({
      contract: env.kernel,
      fn: "depositLighterMargin",
      args: [env.usdg.address.toString(), parseEther("100"), false],
      pk: PK_STRATEGY,
      from: ADDR_STRATEGY,
    });
    assert.equal(r.ok, true, `deposit ${i} should succeed`);
  }
  // 4th action in same ArbSys L2 block MUST revert
  r = await env.call({
    contract: env.kernel,
    fn: "depositLighterMargin",
    args: [env.usdg.address.toString(), parseEther("100"), false],
    pk: PK_STRATEGY,
    from: ADDR_STRATEGY,
  });
  assert.equal(r.ok, false);

  // Advance ArbSys L2 block -> succeeds again
  await env.call({ contract: env.arbSys, fn: "setL2Block", args: [136_000_001n] });
  r = await env.call({
    contract: env.kernel,
    fn: "depositLighterMargin",
    args: [env.usdg.address.toString(), parseEther("100"), false],
    pk: PK_STRATEGY,
    from: ADDR_STRATEGY,
  });
  assert.equal(r.ok, true);
});

test("Timelocked strategy swap, EIP-7623 audit root commit, L1->L2 aliasing, algorithmic insolvency & pull-over-push claims", async () => {
  const env = await setupEnv();

  // L1->L2 alias roundtrip
  const aliased = await env.call({ contract: env.kernel, fn: "applyL1ToL2Alias", args: [L1_TREASURY] });
  const unaliased = await env.call({ contract: env.kernel, fn: "undoL1ToL2Alias", args: [aliased.decoded[0]] });
  assert.equal(unaliased.decoded[0].toLowerCase(), L1_TREASURY.toLowerCase());

  // Timelocked strategy module swap
  await env.call({ contract: env.kernel, fn: "proposeStrategyModule", args: [ADDR_SUBAGENT.toString()] });
  let act = await env.call({ contract: env.kernel, fn: "activateStrategyModule" });
  assert.equal(act.ok, false, "Must not activate before timelock");
  env.advanceTime(3601);
  act = await env.call({ contract: env.kernel, fn: "activateStrategyModule" });
  assert.equal(act.ok, true);

  // EIP-7623 compact 32-byte audit root commit + healthy OpEx release
  const root1 = keccak256(toUtf8Bytes("cycle-1"));
  let r = await env.call({ contract: env.kernel, fn: "commitAuditRoot", args: [root1, parseEther("99000")] });
  assert.equal(r.ok, true);

  r = await env.call({
    contract: env.kernel,
    fn: "releaseOpEx",
    args: [env.usdg.address.toString(), ADDR_SUBAGENT.toString(), parseEther("200")],
  });
  assert.equal(r.ok, true);

  // Trigger Algorithmic Insolvency (NAV <= $20,000 floor)
  const rootInsolvent = keccak256(toUtf8Bytes("cycle-insolvent"));
  await env.call({ contract: env.kernel, fn: "commitAuditRoot", args: [rootInsolvent, parseEther("19000")] });
  const stateRes = await env.call({ contract: env.kernel, fn: "kernelState" });
  assert.equal(stateRes.decoded[0], 2n, "KernelState must be INSOLVENT (2)");

  // OpEx MUST be halted when INSOLVENT
  r = await env.call({
    contract: env.kernel,
    fn: "releaseOpEx",
    args: [env.usdg.address.toString(), ADDR_SUBAGENT.toString(), parseEther("10")],
  });
  assert.equal(r.ok, false);

  // Strict Pull-Over-Push creditor waterfall settlement works cleanly in INSOLVENT state
  r = await env.call({
    contract: env.kernel,
    fn: "creditClaim",
    args: [env.usdg.address.toString(), ADDR_CREDITOR.toString(), parseEther("5000")],
  });
  assert.equal(r.ok, true);

  r = await env.call({
    contract: env.kernel,
    fn: "withdrawClaim",
    args: [env.usdg.address.toString()],
    pk: PK_CREDITOR,
    from: ADDR_CREDITOR,
  });
  assert.equal(r.ok, true);

  const credBal = await env.call({ contract: env.usdg, fn: "balanceOf", args: [ADDR_CREDITOR.toString()] });
  assert.equal(credBal.decoded[0], parseEther("5000"));
});

test("Optional sequencerUptimeFeed (address(0)) preserves oraclePaused & freshness checks and can be upgraded", async () => {
  const env = await setupEnv();
  // Set sequencerUptimeFeed to address(0)
  let r = await env.call({
    contract: env.kernel,
    fn: "setSequencerUptimeFeed",
    args: ["0x0000000000000000000000000000000000000000"],
  });
  assert.equal(r.ok, true);

  // Healthy price feed still passes
  r = await env.call({
    contract: env.kernel,
    fn: "readValidatedStockPriceUsd18",
    args: [env.stockToken.address.toString()],
  });
  assert.equal(r.ok, true);
  assert.equal(r.decoded[0], parseEther("500"));

  // oraclePaused() MUST still revert
  await env.call({ contract: env.stockFeed, fn: "setFeed", args: [500_00000000n, true, env.getNow()] });
  r = await env.call({
    contract: env.kernel,
    fn: "readValidatedStockPriceUsd18",
    args: [env.stockToken.address.toString()],
  });
  assert.equal(r.ok, false);

  // Stale feed MUST still revert
  await env.call({ contract: env.stockFeed, fn: "setFeed", args: [500_00000000n, false, env.getNow() - 7200n] });
  r = await env.call({
    contract: env.kernel,
    fn: "readValidatedStockPriceUsd18",
    args: [env.stockToken.address.toString()],
  });
  assert.equal(r.ok, false);

  // Upgrading back to a live sequencer feed enforces it again
  await env.call({ contract: env.stockFeed, fn: "setFeed", args: [500_00000000n, false, env.getNow()] });
  await env.call({ contract: env.seqFeed, fn: "setState", args: [1, env.getNow()] });
  r = await env.call({
    contract: env.kernel,
    fn: "setSequencerUptimeFeed",
    args: [env.seqFeed.address.toString()],
  });
  assert.equal(r.ok, true);
  r = await env.call({
    contract: env.kernel,
    fn: "readValidatedStockPriceUsd18",
    args: [env.stockToken.address.toString()],
  });
  assert.equal(r.ok, false);
});
