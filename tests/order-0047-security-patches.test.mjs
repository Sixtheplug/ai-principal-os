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
import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
function loadArt(name) {
  return compiled[name] || JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8"));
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
    return sendTx({ pk, from, to: c.addrObj, data: c.iface.encodeFunctionData(fn, args) });
  }
  async function view(c, fn, args = []) {
    const res = await vm.evm.runCall({
      to: c.addrObj,
      caller: ADDR_OWNER,
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} view reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }
  return { vm, deploy, call, view, advance: (s) => { ts += BigInt(s); }, getTs: () => ts };
}

test("ORDER-0047: deploy-order-0047-hardened-v32.mjs defaults to dry-run & refuses --execute", () => {
  const out = execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-order-0047-hardened-v32.mjs")], { encoding: "utf8" });
  const plan = JSON.parse(out);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.throws(() => execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-order-0047-hardened-v32.mjs"), "--execute"], { stdio: "pipe" }));
});

test("ORDER-0047 (#302-#307): all 6 patched contracts pass real-ABI security regression proofs", async () => {
  const env = await makeEnv();
  const usdg = await env.deploy("MockUsdgToken");
  const gate = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const stock = await env.deploy("MockERC8056StockToken", ["AAPL"]);
  const feed = await env.deploy("MockStockTokenPriceFeed");
  await env.call(feed, "setFeed", [200_00000000n, false, env.getTs()]);
  await env.call(gate, "setFactoryApproved", [ADDR_OWNER.toString(), true]);
  await env.call(gate, "notarizeAsset", [stock.address, keccak256(toUtf8Bytes("AAPL")), ADDR_OWNER.toString(), feed.address, 500000000000000000n, 2000000000000000000n]);

  // Mint USDG
  for (const a of [ADDR_P1, ADDR_P2, ADDR_P3, ADDR_OWNER]) {
    await env.call(usdg, "mint", [a.toString(), 500_000_000n]);
  }

  // --- #302 AgentReferralRouter with REAL 3-arg X402SettlementProofDriver + real OSTreasuryRouter ---
  const ethFeed = await env.deploy("MockEthUsdFeed");
  const osTreasury = await env.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const x402 = await env.deploy("X402SettlementProofDriver", [usdg.address, osTreasury.address]);
  const ref = await env.deploy("AgentReferralRouter", [usdg.address, x402.address, x402.address, 1000, 90 * 86400]);
  await env.call(usdg, "approve", [x402.address, 100_000_000n], PK_P1, ADDR_P1);
  const resHash = keccak256(toUtf8Bytes("job-302"));
  let r = await env.call(x402, "settleX402Payment", [ADDR_P2.toString(), 100_000_000n, resHash], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined, "real x402 settlement must succeed");
  const [proofId] = new AbiCoder().decode(["bytes32"], bytesToHex(r.execResult.returnValue));
  const [isSettled] = await env.view(x402, "isSettledProof", [proofId, ADDR_P1.toString(), ADDR_P2.toString()]);
  assert.equal(isSettled, true);

  await env.call(ref, "registerReferral", [ADDR_P3.toString()], PK_P1, ADDR_P1);
  // Forged proof must revert
  r = await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), keccak256(toUtf8Bytes("fake")), true]);
  assert.ok(r.execResult.exceptionError, "forged proof must revert");
  // Real proof succeeds & credits P3 strictly from on-chain feeUsdg6 (3_000_000 -> 10% = 300_000); claimReferralRewards pays real USDG
  r = await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proofId, true]);
  assert.equal(r.execResult.exceptionError, undefined, "real 3-arg proof must succeed");
  await env.call(usdg, "approve", [ref.address, 1_000_000n]);
  await env.call(ref, "fundRewardPool", [1_000_000n]);
  const [p3Before] = await env.view(usdg, "balanceOf", [ADDR_P3.toString()]);
  r = await env.call(ref, "claimReferralRewards", [], PK_P3, ADDR_P3);
  assert.equal(r.execResult.exceptionError, undefined);
  const [p3After] = await env.view(usdg, "balanceOf", [ADDR_P3.toString()]);
  assert.equal(p3After - p3Before, 300_000n);

  // --- #303 EscrowArbitrator + #304 TaskOrderbook ---
  const arb = await env.deploy("EscrowArbitrator", [usdg.address, ADDR_TREASURY.toString(), 10_000_000n, 1000, 2, 120]);
  const ob = await env.deploy("TaskOrderbook", [usdg.address, ADDR_TREASURY.toString(), arb.address]);
  await env.call(arb, "setTaskOrderbook", [ob.address]);

  // #304: submitWork(0) & submitWork(999) revert
  assert.ok((await env.call(ob, "submitWork", [0n, resHash], PK_P2, ADDR_P2)).execResult.exceptionError);
  assert.ok((await env.call(ob, "submitWork", [999n, resHash], PK_P2, ADDR_P2)).execResult.exceptionError);

  // #304: cancelTask refunds OPEN task USDG
  await env.call(usdg, "approve", [ob.address, 50_000_000n], PK_P1, ADDR_P1);
  await env.call(ob, "createTask", [resHash, 20_000_000n, 120], PK_P1, ADDR_P1);
  const [p1BalMid] = await env.view(usdg, "balanceOf", [ADDR_P1.toString()]);
  assert.equal((await env.call(ob, "cancelTask", [1n], PK_P1, ADDR_P1)).execResult.exceptionError, undefined);
  assert.equal((await env.view(usdg, "balanceOf", [ADDR_P1.toString()]))[0] - p1BalMid, 20_000_000n);

  // #303: create task 2, submit, dispute -> vote lock, quorum, votingDuration, slashing
  await env.call(ob, "createTask", [resHash, 30_000_000n, 120], PK_P1, ADDR_P1);
  // Voting on non-disputed task reverts
  for (const [pk, addr] of [[PK_P3, ADDR_P3], [PK_OWNER, ADDR_OWNER], [PK_ATTACKER, ADDR_ATTACKER]]) {
    await env.call(usdg, "mint", [addr.toString(), 50_000_000n]);
    await env.call(usdg, "approve", [arb.address, 50_000_000n], pk, addr);
    await env.call(arb, "stake", [20_000_000n], pk, addr);
  }
  assert.ok((await env.call(arb, "castVote", [2n, true], PK_P3, ADDR_P3)).execResult.exceptionError);

  await env.call(ob, "submitWork", [2n, resHash], PK_P2, ADDR_P2);
  await env.call(ob, "dispute", [2n], PK_P1, ADDR_P1);
  assert.equal((await env.call(arb, "castVote", [2n, true], PK_P3, ADDR_P3)).execResult.exceptionError, undefined);
  // Unstake locked during active vote
  assert.ok((await env.call(arb, "unstake", [1_000_000n], PK_P3, ADDR_P3)).execResult.exceptionError);
  // Resolve reverts before quorum
  assert.ok((await env.call(arb, "resolveDispute", [2n])).execResult.exceptionError);
  assert.equal((await env.call(arb, "castVote", [2n, true], PK_OWNER, ADDR_OWNER)).execResult.exceptionError, undefined);
  assert.equal((await env.call(arb, "castVote", [2n, false], PK_ATTACKER, ADDR_ATTACKER)).execResult.exceptionError, undefined); // minority -> slashed 10%
  // Resolve reverts before votingDuration
  assert.ok((await env.call(arb, "resolveDispute", [2n])).execResult.exceptionError);
  env.advance(121);
  r = await env.call(arb, "resolveDispute", [2n]);
  assert.equal(r.execResult.exceptionError, undefined);
  // Losing juror ATTACKER slashed 10% (20M -> 18M)
  assert.equal((await env.view(arb, "jurorStake", [ADDR_ATTACKER.toString()]))[0], 18_000_000n);
  // P3 unlocked after resolution
  assert.equal((await env.call(arb, "unstake", [1_000_000n], PK_P3, ADDR_P3)).execResult.exceptionError, undefined);

  // --- #305 PrincipalRiskKernel newborn $1 clone survives ---
  const arbSys = await env.deploy("MockArbSys");
  const arbGas = await env.deploy("MockArbGasInfo");
  const seqFeed = await env.deploy("MockSequencerUptimeFeed");
  const lighter = await env.deploy("MockLighterDomain");
  const ds = await env.deploy("MockDataStreamsVerifier");
  const id = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const rp = [300, 2000, 500, 25, parseEther("1000"), 10n ** 14n, parseEther("100"), 3600, 3600, 6];
  const kTpl = await env.deploy("PrincipalRiskKernel", [ADDR_OWNER.toString(), ADDR_OWNER.toString(), ADDR_OWNER.toString(), arbSys.address, arbGas.address, seqFeed.address, lighter.address, ds.address, 60, parseEther("1000"), rp]);
  const fac = await env.deploy("PrincipalAccountFactory", [id.address, kTpl.address]);
  await env.call(id, "setAccountFactory", [fac.address]);
  await env.call(fac, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://p1"], PK_P1, ADDR_P1);
  const [cloneAddr] = await env.view(fac, "principalKernelOf", [1n]);
  const cloneK = { addrObj: createAddressFromString(cloneAddr), iface: kTpl.iface };
  const cloneRp = await env.view(cloneK, "riskParams");
  assert.equal(cloneRp.insolvencyFloorUsd18, 0n, "newborn $1 clone floor must be 0");
  // Out-of-bounds updateRiskParams reverts
  assert.ok((await env.call(cloneK, "updateRiskParams", [[5000, 2000, 500, 25, 0n, 0n, parseEther("100"), 3600, 3600, 6]], PK_P1, ADDR_P1)).execResult.exceptionError);

  // --- #306 PolicyModuleFactory blocks third-party pointer hijack ---
  const pmf = await env.deploy("PolicyModuleFactory", [gate.address]);
  assert.ok((await env.call(pmf, "deployPolicyModule", [ADDR_P2.toString(), [stock.address], [feed.address], 3600, 500], PK_ATTACKER, ADDR_ATTACKER)).execResult.exceptionError);
  assert.equal((await env.call(pmf, "deployPolicyModule", [ADDR_P2.toString(), [stock.address], [feed.address], 3600, 500], PK_P2, ADDR_P2)).execResult.exceptionError, undefined);
  const [modAddr] = await env.view(pmf, "latestPolicyOf", [ADDR_P2.toString()]);
  const mod = { addrObj: createAddressFromString(modAddr), iface: new Interface(loadArt("SovereignBrowserPolicyModule").abi) };
  // Stale feed returns healthy=false cleanly
  await env.call(feed, "setFeed", [200_00000000n, false, 1n]);
  const [healthy] = await env.view(mod, "isFeedHealthy", [stock.address, env.getTs()]);
  assert.equal(healthy, false);

  // --- #307 StrategySealRegistry staleness, minHold, revealDeadline, dual-commit block ---
  await env.call(feed, "setFeed", [200_00000000n, false, env.getTs()]);
  const ssr = await env.deploy("StrategySealRegistry", [gate.address, 60, 600, 3600]);
  const thesis = keccak256(toUtf8Bytes("AAPL up"));
  const salt = keccak256(toUtf8Bytes("s1"));
  const [ch] = await env.view(ssr, "computeCommitment", [ADDR_P1.toString(), stock.address, true, thesis, salt]);
  assert.equal((await env.call(ssr, "commitStrategy", [stock.address, ch], PK_P1, ADDR_P1)).execResult.exceptionError, undefined);
  // Opposing dual-commit blocked while seal active
  assert.ok((await env.call(ssr, "commitStrategy", [stock.address, keccak256(toUtf8Bytes("opp"))], PK_P1, ADDR_P1)).execResult.exceptionError);
  // Same-block reveal blocked by minHoldSeconds
  assert.ok((await env.call(ssr, "revealStrategy", [1n, true, thesis, salt], PK_P1, ADDR_P1)).execResult.exceptionError);
  // Advance past minHold -> succeeds
  env.advance(61);
  await env.call(feed, "setFeed", [220_00000000n, false, env.getTs()]);
  assert.equal((await env.call(ssr, "revealStrategy", [1n, true, thesis, salt], PK_P1, ADDR_P1)).execResult.exceptionError, undefined);
});
