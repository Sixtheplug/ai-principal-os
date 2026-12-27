import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, zeroPadValue, toBeHex } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_P3 = hexToBytes("0x" + "44".repeat(32));
const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_P3 = createAddressFromPrivateKey(PK_P3);

async function makeEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_P3]) {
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
  return { deploy, call, view, now: () => ts, advance: (s) => { ts += BigInt(s); } };
}

test("ORDER-0052 (#330): AgentReferralRouter accepts real SubAgentEscrowDriverV2 SETTLED (4), uses computeCeilFee & rejects DISPUTED (3)", async () => {
  const env = await makeEnv();
  const usdg = await env.deploy("MockUsdgToken");
  const ethFeed = await env.deploy("MockEthUsdFeed");
  const identity = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const osTreasury = await env.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const escrowV2 = await env.deploy("SubAgentEscrowDriverV2", [usdg.address, osTreasury.address, identity.address, ADDR_OWNER.toString(), 0n]);
  const x402 = await env.deploy("X402SettlementProofDriver", [usdg.address, osTreasury.address]);
  // Real distinct escrowProofDriver (SubAgentEscrowDriverV2) and x402ProofDriver (X402SettlementProofDriver)!
  const ref = await env.deploy("AgentReferralRouter", [usdg.address, escrowV2.address, x402.address, 1000, 90 * 86400]);

  await env.call(usdg, "mint", [ADDR_P1.toString(), 100_000_000n]);
  await env.call(usdg, "mint", [ADDR_OWNER.toString(), 500_000_000n]);
  await env.call(usdg, "approve", [ref.address, 500_000_000n]);
  await env.call(ref, "fundRewardPool", [500_000_000n]);

  // P1 is referred by P3
  await env.call(ref, "registerReferral", [ADDR_P3.toString()], PK_P1, ADDR_P1);

  // Escrow #1: amount = 9_999 (floor 300 bps = 299 -> 10% = 29; ceil 300 bps = 300 -> 10% = 30)
  const amount = 9_999n;
  const deadline = env.now() + 7n * 86400n;
  await env.call(usdg, "approve", [escrowV2.address, amount * 2n], PK_P1, ADDR_P1);
  const c1 = await env.call(
    escrowV2,
    "createEscrowStage0",
    [ADDR_P2.toString(), 0n, amount, keccak256(toUtf8Bytes("spec-1")), 3600n, 0n, deadline, 86400n],
    PK_P1,
    ADDR_P1
  );
  assert.equal(c1.execResult.exceptionError, undefined, "createEscrowStage0 #1 failed");
  const proof1 = zeroPadValue(toBeHex(1n), 32);

  // FUNDED (status=1): MUST revert
  assert.ok((await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proof1, false])).execResult.exceptionError);

  await env.call(escrowV2, "submitDeliverable", [1n, keccak256(toUtf8Bytes("out-1")), "ipfs://out-1"], PK_P2, ADDR_P2);
  // SUBMITTED (status=2): MUST revert
  assert.ok((await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proof1, false])).execResult.exceptionError);

  env.advance(3601);
  const s1 = await env.call(escrowV2, "settleEscrow", [1n]);
  assert.equal(s1.execResult.exceptionError, undefined, "settleEscrow #1 failed");
  const escrow1 = await env.view(escrowV2, "escrows", [1n]);
  assert.equal(Number(escrow1.status), 4, "SubAgentEscrowDriverV2.EscrowStatus.SETTLED must be 4");

  const [expectedFee] = await env.view(escrowV2, "computeCeilFee", [amount]);
  assert.equal(expectedFee, 300n, "computeCeilFee(9_999) must be 300 (ceil), not 299 (floor)");

  // Wrong counterparty MUST revert
  assert.ok((await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P3.toString(), proof1, false])).execResult.exceptionError);

  // SETTLED (status=4): MUST succeed and credit exact 10% of computeCeilFee = 30
  const r1 = await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proof1, false]);
  assert.equal(r1.execResult.exceptionError, undefined, "recordQualifiedFee for SETTLED escrow failed");
  const [credit] = await env.view(ref, "accruedReferralCredits", [ADDR_P3.toString()]);
  assert.equal(credit, 30n, "credit must equal exact 10% of computeCeilFee (30), not floor (29)");

  // Replay MUST revert
  assert.ok((await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proof1, false])).execResult.exceptionError);

  // Escrow #2: DISPUTED (status=3) MUST revert
  const c2 = await env.call(
    escrowV2,
    "createEscrowStage0",
    [ADDR_P2.toString(), 0n, amount, keccak256(toUtf8Bytes("spec-2")), 3600n, 0n, env.now() + 7n * 86400n, 86400n],
    PK_P1,
    ADDR_P1
  );
  assert.equal(c2.execResult.exceptionError, undefined, "createEscrowStage0 #2 failed");
  await env.call(escrowV2, "submitDeliverable", [2n, keccak256(toUtf8Bytes("out-2")), "ipfs://out-2"], PK_P2, ADDR_P2);
  await env.call(escrowV2, "disputeDeliverable", [2n, keccak256(toUtf8Bytes("bad"))], PK_P1, ADDR_P1);
  const escrow2 = await env.view(escrowV2, "escrows", [2n]);
  assert.equal(Number(escrow2.status), 3, "DISPUTED must be 3");
  const proof2 = zeroPadValue(toBeHex(2n), 32);
  assert.ok(
    (await env.call(ref, "recordQualifiedFee", [ADDR_P1.toString(), ADDR_P2.toString(), proof2, false])).execResult.exceptionError,
    "DISPUTED (status=3) escrow MUST be rejected"
  );

  // Claim pays exact 30 USDG to referrer P3
  await env.call(ref, "claimReferralRewards", [], PK_P3, ADDR_P3);
  assert.equal((await env.view(usdg, "balanceOf", [ADDR_P3.toString()]))[0], 30n);
});
