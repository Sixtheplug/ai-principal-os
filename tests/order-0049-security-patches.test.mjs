import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { ROOT_DIR } from "../src/config.mjs";
import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_P3 = hexToBytes("0x" + "44".repeat(32));
const PK_P4 = hexToBytes("0x" + "55".repeat(32));
const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_P3 = createAddressFromPrivateKey(PK_P3);
const ADDR_P4 = createAddressFromPrivateKey(PK_P4);

async function makeEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_P3, ADDR_P4]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  let ts = 1_766_500_000n;
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const acct = await vm.stateManager.getAccount(from);
    const tx = createLegacyTx(
      { nonce: acct ? acct.nonce : 0n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    return runTx(vm, { tx, block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }) });
  }
  async function deploy(name, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: "0x" + art.bytecode.replace(/^0x/, "") + enc });
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed`);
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
  return { deploy, call, view, advance: (s) => { ts += BigInt(s); } };
}

test("ORDER-0049: deploy-order-0049-hardened-referral-arbitrator.mjs defaults to dry-run & refuses --execute", () => {
  const out = execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-order-0049-hardened-referral-arbitrator.mjs")], { encoding: "utf8" });
  const plan = JSON.parse(out);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.throws(() => execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-order-0049-hardened-referral-arbitrator.mjs"), "--execute"], { stdio: "pipe" }));
});

test("ORDER-0049 (#320): AgentReferralRouter derives fee strictly from on-chain settlements(proofId).feeUsdg6 — zero pool drain", async () => {
  const env = await makeEnv();
  const usdg = await env.deploy("MockUsdgToken");
  const ethFeed = await env.deploy("MockEthUsdFeed");
  const osTreasury = await env.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const x402 = await env.deploy("X402SettlementProofDriver", [usdg.address, osTreasury.address]);
  const ref = await env.deploy("AgentReferralRouter", [usdg.address, x402.address, x402.address, 1000, 90 * 86400]);

  await env.call(usdg, "mint", [ADDR_P1.toString(), 100_000_000n]);
  await env.call(usdg, "mint", [ADDR_OWNER.toString(), 500_000_000n]);
  await env.call(usdg, "approve", [ref.address, 500_000_000n]);
  await env.call(ref, "fundRewardPool", [500_000_000n]); // huge 500 USDG pool

  // P1 is referred by P3; P1 settles a small 1.00 USDG x402 payment (real on-chain 3% fee = 0.03 USDG = 30_000)
  await env.call(ref, "registerReferral", [ADDR_P3.toString()], PK_P1, ADDR_P1);
  await env.call(usdg, "approve", [x402.address, 1_000_000n], PK_P1, ADDR_P1);
  const resHash = keccak256(toUtf8Bytes("small-payment"));
  const sRes = await env.call(x402, "settleX402Payment", [ADDR_P2.toString(), 1_000_000n, resHash], PK_P1, ADDR_P1);
  assert.equal(sRes.execResult.exceptionError, undefined);
  const proofId = "0x" + bytesToHex(sRes.execResult.returnValue).slice(-64);

  // Confirm caller CANNOT pass a forged osFeeUsdg (ABI has only 4 args!) and credit is strictly 10% of 30_000 = 3_000
  const fnAbi = ref.iface.getFunction("recordQualifiedFee");
  assert.equal(fnAbi.inputs.length, 4);
  const r = await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proofId, true]);
  assert.equal(r.execResult.exceptionError, undefined);
  const [credit] = await env.view(ref, "accruedReferralCredits", [ADDR_P3.toString()]);
  assert.equal(credit, 3_000n, "credit must equal exactly 10% of on-chain 30_000 fee");

  // Replay reverts
  assert.ok((await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proofId, true])).execResult.exceptionError);
  // Forged proof reverts
  assert.ok((await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), keccak256(toUtf8Bytes("forged")), true])).execResult.exceptionError);

  // Claim pays exact 3_000 USDG (pool retains 499_997_000)
  await env.call(ref, "claimReferralRewards", [], PK_P3, ADDR_P3);
  assert.equal((await env.view(usdg, "balanceOf", [ADDR_P3.toString()]))[0], 3_000n);
  assert.equal((await env.view(ref, "rewardPoolUsdg"))[0], 499_997_000n);
});

test("ORDER-0049 (#321): EscrowArbitrator enforces one-time setTaskOrderbook lock + owner renunciation & full dispute lifecycle", async () => {
  const env = await makeEnv();
  const usdg = await env.deploy("MockUsdgToken");
  const arb = await env.deploy("EscrowArbitrator", [usdg.address, ADDR_OWNER.toString(), 10_000_000n, 1000, 2, 120]);
  const ob = await env.deploy("TaskOrderbook", [usdg.address, ADDR_OWNER.toString(), arb.address]);

  // First bind succeeds and permanently renounces owner
  assert.equal((await env.call(arb, "setTaskOrderbook", [ob.address])).execResult.exceptionError, undefined);
  assert.equal((await env.view(arb, "owner"))[0], "0x0000000000000000000000000000000000000000");

  // Second bind MUST revert OrderbookAlreadyBound even from original deployer
  assert.ok((await env.call(arb, "setTaskOrderbook", [ADDR_P3.toString()], PK_OWNER, ADDR_OWNER)).execResult.exceptionError);

  // Full mutual dispute lifecycle
  for (const a of [ADDR_P1, ADDR_P2, ADDR_P3, ADDR_OWNER, ADDR_P4]) {
    await env.call(usdg, "mint", [a.toString(), 100_000_000n]);
  }
  await env.call(usdg, "approve", [ob.address, 50_000_000n], PK_P1, ADDR_P1);
  await env.call(ob, "createTask", [keccak256(toUtf8Bytes("spec")), 50_000_000n, 120], PK_P1, ADDR_P1);
  await env.call(ob, "submitWork", [1n, keccak256(toUtf8Bytes("work"))], PK_P2, ADDR_P2);
  await env.call(ob, "dispute", [1n], PK_P1, ADDR_P1);

  for (const [pk, addr] of [[PK_P3, ADDR_P3], [PK_OWNER, ADDR_OWNER], [PK_P4, ADDR_P4]]) {
    await env.call(usdg, "approve", [arb.address, 20_000_000n], pk, addr);
    await env.call(arb, "stake", [20_000_000n], pk, addr);
  }

  assert.equal((await env.call(arb, "castVote", [1n, true], PK_P3, ADDR_P3)).execResult.exceptionError, undefined);
  assert.equal((await env.call(arb, "castVote", [1n, true], PK_OWNER, ADDR_OWNER)).execResult.exceptionError, undefined);
  assert.equal((await env.call(arb, "castVote", [1n, false], PK_P4, ADDR_P4)).execResult.exceptionError, undefined);
  assert.ok((await env.call(arb, "unstake", [1_000_000n], PK_P3, ADDR_P3)).execResult.exceptionError);

  env.advance(121);
  assert.equal((await env.call(arb, "resolveDispute", [1n])).execResult.exceptionError, undefined);
  assert.equal((await env.view(arb, "jurorStake", [ADDR_P4.toString()]))[0], 18_000_000n);
  assert.equal((await env.call(arb, "unstake", [1_000_000n], PK_P3, ADDR_P3)).execResult.exceptionError, undefined);
  assert.equal((await env.call(ob, "finalizeDispute", [1n])).execResult.exceptionError, undefined);
});
