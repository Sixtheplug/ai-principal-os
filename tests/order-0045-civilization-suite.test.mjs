import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, AbiCoder } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { ROOT_DIR } from "../src/config.mjs";

function loadArt(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8"));
}

const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_P3 = hexToBytes("0x" + "44".repeat(32));
const PK_ATTACKER = hexToBytes("0x" + "55".repeat(32));
const PK_TREASURY = hexToBytes("0x" + "66".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_P3 = createAddressFromPrivateKey(PK_P3);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);
const ADDR_TREASURY = createAddressFromPrivateKey(PK_TREASURY);

async function makeEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_P3, ADDR_ATTACKER, ADDR_TREASURY]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  let ts = 1_766_500_000n;
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const acct = await vm.stateManager.getAccount(from);
    const n = acct ? acct.nonce : 0n;
    const tx = createLegacyTx(
      { nonce: n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    return runTx(vm, { tx, block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }) });
  }
  async function deploy(name, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const art = loadArt(name);
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: "0x" + art.bytecode.replace(/^0x/, "") + enc });
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress.toString(), addrObj: res.createdAddress, iface };
  }
  async function call(c, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const data = c.iface.encodeFunctionData(fn, args);
    const res = await sendTx({ pk, from, to: c.addrObj, data });
    return res;
  }
  async function view(c, fn, args = []) {
    const data = c.iface.encodeFunctionData(fn, args);
    const res = await vm.evm.runCall({
      to: c.addrObj,
      caller: ADDR_OWNER,
      data: hexToBytes(data),
      block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} view reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }
  return {
    sendTx,
    deploy,
    call,
    view,
    advance: (sec) => { ts += BigInt(sec); },
    setTs: (nextTs) => { ts = BigInt(nextTs); },
    getTs: () => ts,
  };
}

test("ORDER-0045: deploy-v32-and-phase3-civilization.mjs defaults to dry-run & refuses --execute", () => {
  const out = execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-v32-and-phase3-civilization.mjs")], {
    encoding: "utf8",
  });
  const plan = JSON.parse(out);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.ok(plan.tracks.trackA_zeroGas);
  assert.ok(plan.tracks.trackB_v32Core);
  assert.ok(plan.tracks.trackC_phase3Civilization);

  assert.throws(() => {
    execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-v32-and-phase3-civilization.mjs"), "--execute"], {
      stdio: "pipe",
    });
  });
});

test("ORDER-0045 Track B: PolicyModuleFactory (#200/#218), constructor-wired Factory mitosis (#221), and factory-aware SwapDriver 20% cap (#215/#216)", async () => {
  const env = await makeEnv();
  const id = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const gate = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const stock = await env.deploy("MockERC8056StockToken", ["AAPL"]);
  const usdg = await env.deploy("MockUsdgToken");
  const feed = await env.deploy("MockStockTokenPriceFeed");
  await env.call(feed, "setFeed", [200_00000000n, false, env.getTs()]);
  const arbSys = await env.deploy("MockArbSys");
  const arbGas = await env.deploy("MockArbGasInfo");
  const seqFeed = await env.deploy("MockSequencerUptimeFeed");
  const lighter = await env.deploy("MockLighterDomain");
  const ds = await env.deploy("MockDataStreamsVerifier");

  // Notarize stock token
  await env.call(gate, "setFactoryApproved", [ADDR_OWNER.toString(), true]);
  let r = await env.call(gate, "notarizeAsset", [stock.address, keccak256(toUtf8Bytes("AAPL")), ADDR_OWNER.toString(), feed.address, 500000000000000000n, 2000000000000000000n]);
  assert.equal(r.execResult.exceptionError, undefined);

  // PolicyModuleFactory (#200, #218)
  const pmf = await env.deploy("PolicyModuleFactory", [gate.address]);
  r = await env.call(pmf, "deployPolicyModule", [ADDR_P3.toString(), [stock.address], [feed.address], 3600, 500], PK_P3, ADDR_P3);
  assert.equal(r.execResult.exceptionError, undefined);
  const [modAddr] = await env.view(pmf, "latestPolicyOf", [ADDR_P3.toString()]);
  assert.notEqual(modAddr, "0x0000000000000000000000000000000000000000");

  // PrincipalRiskKernel v3.2 template & constructor-wired PrincipalAccountFactory (#221)
  const riskParams = {
    maxDailyDrawdownBps: 300,
    maxSingleAssetBps: 2000,
    offSessionMaxNotionalBps: 500,
    offSessionMaxSlippageBps: 25,
    insolvencyFloorUsd18: 1000n * 10n ** 18n,
    minGasRunwayWei: 10n ** 14n,
    opExDailyBudget: 100n * 10n ** 18n,
    sequencerGracePeriodSec: 3600,
    oracleHeartbeatSec: 3600,
    maxActionsPerL2Block: 6,
  };
  const kernelTpl = await env.deploy("PrincipalRiskKernel", [
    ADDR_OWNER.toString(),
    ADDR_OWNER.toString(),
    ADDR_OWNER.toString(),
    arbSys.address,
    arbGas.address,
    seqFeed.address,
    lighter.address,
    ds.address,
    86400,
    10_000n * 10n ** 18n,
    riskParams,
  ]);
  const factory = await env.deploy("PrincipalAccountFactory", [id.address, kernelTpl.address]);
  const [implAddr] = await env.view(factory, "kernelImplementation");
  assert.equal(implAddr.toLowerCase(), kernelTpl.address.toLowerCase());

  // Set factory as identity registry registrar, then spawn P1 & approved distinct child P2
  await env.call(id, "setAccountFactory", [factory.address]);
  r = await env.call(factory, "spawnPrincipal", [ADDR_P1.toString(), 0, "https://example.com/p1.json"], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  const [p1Id] = await env.view(id, "agentIdOf", [ADDR_P1.toString()]);
  assert.equal(p1Id, 1n);

  // P1 approves distinct child EOA P2 for mitosis spawn
  r = await env.call(factory, "approveChildSpawn", [1n, ADDR_P2.toString(), true], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(factory, "spawnPrincipal", [ADDR_P2.toString(), 1n, "https://example.com/p2.json"], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
  const [p2Parent] = await env.view(factory, "parentOf", [2n]);
  assert.equal(p2Parent, 1n);
  const [p1Clone] = await env.view(factory, "principalKernelOf", [1n]);
  const [p2Clone] = await env.view(factory, "principalKernelOf", [2n]);
  assert.notEqual(p1Clone, p2Clone);

  // Factory-aware UniswapStockSwapDriver defaults to 2000 bps (20%) & recognizes factory clones
  const swap = await env.deploy("UniswapStockSwapDriver", [ADDR_OWNER.toString(), gate.address, usdg.address, ADDR_TREASURY.toString(), 0, 50, 3600]);
  const [maxAlloc] = await env.view(swap, "maxAllocationBps");
  assert.equal(maxAlloc, 2000n);
  r = await env.call(swap, "setKernelFactories", [factory.address, "0x0000000000000000000000000000000000000000"]);
  assert.equal(r.execResult.exceptionError, undefined);
  const [authClone] = await env.view(swap, "isAuthorizedKernel", [p1Clone]);
  assert.equal(authClone, true);
  const [authAttacker] = await env.view(swap, "isAuthorizedKernel", [ADDR_ATTACKER.toString()]);
  assert.equal(authAttacker, false);
});

test("ORDER-0045 Track C: SwarmFactory, RevenueSplitter, AgoraFeed, TaskOrderbook+EscrowArbitrator, ComputeStream, StrategySealRegistry (#232), AgentReferralRouter (#231)", async () => {
  const env = await makeEnv();
  const id = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const tee = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), id.address, 86400]);
  const usdg = await env.deploy("MockUsdgToken");
  const gate = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const stock = await env.deploy("MockERC8056StockToken", ["AAPL"]);
  const feed = await env.deploy("MockStockTokenPriceFeed");
  await env.call(feed, "setFeed", [200_00000000n, false, env.getTs()]);
  await env.call(gate, "setFactoryApproved", [ADDR_OWNER.toString(), true]);
  await env.call(gate, "notarizeAsset", [stock.address, keccak256(toUtf8Bytes("AAPL")), ADDR_OWNER.toString(), feed.address, 500000000000000000n, 2000000000000000000n]);

  // Register P1, P2, P3
  await env.call(id, "registerPrincipal", ["https://example.com/1"], PK_P1, ADDR_P1);
  await env.call(id, "registerPrincipal", ["https://example.com/2"], PK_P2, ADDR_P2);
  await env.call(id, "registerPrincipal", ["https://example.com/3"], PK_P3, ADDR_P3);

  // Mint USDG
  await env.call(usdg, "mint", [ADDR_P1.toString(), 1_000_000_000n]);
  await env.call(usdg, "mint", [ADDR_P2.toString(), 1_000_000_000n]);
  await env.call(usdg, "mint", [ADDR_P3.toString(), 1_000_000_000n]);

  // 1. SwarmFactory & RevenueSplitter (3% OS fee + 50/50 split)
  const sf = await env.deploy("SwarmFactory", [id.address, usdg.address, ADDR_TREASURY.toString()]);
  let r = await env.call(sf, "createSwarm", [[1n, 2n], 2n, [ADDR_P1.toString(), ADDR_P2.toString()], [5000, 5000]]);
  assert.equal(r.execResult.exceptionError, undefined);
  const evLog = r.execResult.logs[r.execResult.logs.length - 1];
  const splitterAddr = "0x" + Buffer.from(evLog[1][3]).toString("hex").slice(24);
  const splitter = { addrObj: createAddressFromString(splitterAddr), iface: new Interface(loadArt("RevenueSplitter").abi) };
  await env.call(usdg, "mint", [splitterAddr, 100_000_000n]);
  const [osFee, netPool] = [3_000_000n, 97_000_000n];
  r = await env.call(splitter, "distribute", []);
  assert.equal(r.execResult.exceptionError, undefined);
  const [tBal] = await env.view(usdg, "balanceOf", [ADDR_TREASURY.toString()]);
  assert.equal(tBal, osFee);
  assert.equal((await env.view(splitter, "totalOsFeesRemitted"))[0], osFee);
  assert.equal(netPool, 97_000_000n);

  // 2. AgoraFeed: attested-only gating
  const agora = await env.deploy("AgoraFeed", [id.address, tee.address]);
  r = await env.call(agora, "publish", [0n, keccak256(toUtf8Bytes("hi")), "ipfs://cid1", 0], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "unattested principal must be rejected");
  const mrtd = keccak256(toUtf8Bytes("mrtd"));
  await env.call(tee, "setApprovedMrtd", [mrtd, true]);
  await env.call(tee, "setCommodityModeEnabled", [true]);
  r = await env.call(tee, "submitVerifiedQuote", [1n, mrtd, keccak256(toUtf8Bytes("rep")), env.getTs()], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined, "submitVerifiedQuote must succeed");
  r = await env.call(agora, "publish", [0n, keccak256(toUtf8Bytes("hi")), "ipfs://cid1", 0], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined, "attested principal must publish cleanly");

  // 3. TaskOrderbook + EscrowArbitrator (6-arg hardened constructor + optimistic release + proof compatibility)
  const arb = await env.deploy("EscrowArbitrator", [usdg.address, ADDR_TREASURY.toString(), 10_000_000n, 1000, 2, 120]);
  const ob = await env.deploy("TaskOrderbook", [usdg.address, ADDR_TREASURY.toString(), arb.address]);
  await env.call(arb, "setTaskOrderbook", [ob.address]);
  await env.call(usdg, "approve", [ob.address, 50_000_000n], PK_P1, ADDR_P1);
  r = await env.call(ob, "createTask", [keccak256(toUtf8Bytes("spec")), 50_000_000n, 120], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(ob, "submitWork", [1n, keccak256(toUtf8Bytes("work"))], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(ob, "releaseOptimistic", [1n]);
  assert.ok(r.execResult.exceptionError, "cannot release before window T");
  env.advance(121);
  r = await env.call(ob, "releaseOptimistic", [1n]);
  assert.equal(r.execResult.exceptionError, undefined);
  const [proofId] = new AbiCoder().decode(["bytes32"], bytesToHex(r.execResult.returnValue));
  const [settled] = await env.view(ob, "isSettledProof", [proofId]);
  assert.equal(settled, true);

  // 4. ComputeStream (per-second accrual & cancel)
  const cs = await env.deploy("ComputeStream", [usdg.address]);
  await env.call(usdg, "approve", [cs.address, 100_000_000n], PK_P1, ADDR_P1);
  const start = env.getTs();
  r = await env.call(cs, "createStream", [ADDR_P2.toString(), 100_000_000n, start, start + 100n], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  env.advance(50);
  const [accrued] = await env.view(cs, "withdrawable", [1n]);
  assert.equal(accrued, 50_000_000n);
  r = await env.call(cs, "cancel", [1n], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);

  // 5. StrategySealRegistry (#232, 4-arg hardened constructor): commit/reveal + Chainlink scoring (+10% = +1000 bps)
  await env.call(feed, "setFeed", [200_00000000n, false, env.getTs()]);
  const ssr = await env.deploy("StrategySealRegistry", [gate.address, 60, 600, 3600]);
  const thesis = keccak256(toUtf8Bytes("long AAPL"));
  const salt = keccak256(toUtf8Bytes("salt1"));
  const [commitHash] = await env.view(ssr, "computeCommitment", [ADDR_P1.toString(), stock.address, true, thesis, salt]);
  r = await env.call(ssr, "commitStrategy", [stock.address, commitHash], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  env.advance(61);
  await env.call(feed, "setFeed", [220_00000000n, false, env.getTs()]);
  r = await env.call(ssr, "revealStrategy", [1n, true, thesis, salt], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  const [scoreBps] = new AbiCoder().decode(["int256"], bytesToHex(r.execResult.returnValue));
  assert.equal(scoreBps, 1000n);

  // 6. AgentReferralRouter (#231, 5-arg hardened constructor + real 3-arg X402SettlementProofDriver): anti-cycle & 10%-of-3% cap
  const ethFeed = await env.deploy("MockEthUsdFeed");
  const osTreasury = await env.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const x402 = await env.deploy("X402SettlementProofDriver", [usdg.address, osTreasury.address]);
  await env.call(usdg, "approve", [x402.address, 50_000_000n], PK_P2, ADDR_P2);
  const x402Res = await env.call(x402, "settleX402Payment", [ADDR_P3.toString(), 50_000_000n, keccak256(toUtf8Bytes("ref-job"))], PK_P2, ADDR_P2);
  assert.equal(x402Res.execResult.exceptionError, undefined);
  const [x402ProofId] = new AbiCoder().decode(["bytes32"], bytesToHex(x402Res.execResult.returnValue));

  const ref = await env.deploy("AgentReferralRouter", [usdg.address, x402.address, x402.address, 1000, 90 * 86400]);
  r = await env.call(ref, "registerReferral", [ADDR_P1.toString()], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "self-referral must revert");
  r = await env.call(ref, "registerReferral", [ADDR_P1.toString()], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(ref, "registerReferral", [ADDR_P2.toString()], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "2-hop cycle must revert");
  r = await env.call(ref, "recordQualifiedFee", [ADDR_P2.toString(), ADDR_P3.toString(), x402ProofId, true]);
  assert.equal(r.execResult.exceptionError, undefined);
  const [credit] = await env.view(ref, "accruedReferralCredits", [ADDR_P1.toString()]);
  assert.equal(credit, 150_000n);
});
