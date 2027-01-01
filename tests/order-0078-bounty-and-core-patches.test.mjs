import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Interface, Wallet, AbiCoder, keccak256, getBytes } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "../src/compile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const compiled = compileAll();
const ADMIN = "0x1111111111111111111111111111111111111111";
const SPONSOR = "0x2222222222222222222222222222222222222222";
const REPLICATOR = "0x3333333333333333333333333333333333333333";
const WORKER = "0x4444444444444444444444444444444444444444";
const JUROR1 = "0x5555555555555555555555555555555555555555";
const GOVERNOR = "0xf5cf34dee6555606d33133859dd21508fcee016b";
const H1 = "0x" + "11".repeat(32);
const H2 = "0x" + "22".repeat(32);
const H3 = "0x" + "33".repeat(32);

async function setupVm() {
  const common = createCustomCommon({ chainId: 4663, name: "robinhood-4663" }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let ts = 1_800_000_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function deploy(name, args = [], from = ADMIN) {
    const art = compiled[name];
    assert.ok(art, `Missing compiled artifact: ${name}`);
    const iface = new Interface(art.abi);
    const rawBytecode = art.bytecode.startsWith("0x") ? art.bytecode : "0x" + art.bytecode;
    const data = rawBytecode + iface.encodeDeploy(args).slice(2);
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      gasLimit: 20_000_000n,
      data: hexToBytes(data),
      block: block(),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed: ${res.execResult.exceptionError?.error}`);
    return { addr: bytesToHex(res.createdAddress.bytes), iface, art };
  }

  async function send(contract, fn, args = [], from = ADMIN) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      to: createAddressFromString(contract.addr),
      gasLimit: 10_000_000n,
      data: hexToBytes(data),
      block: block(),
    });
    return { res, decoded: res.execResult.exceptionError ? null : contract.iface.decodeFunctionResult(fn, res.execResult.returnValue) };
  }

  async function mustSend(contract, fn, args = [], from = ADMIN) {
    const out = await send(contract, fn, args, from);
    assert.equal(out.res.execResult.exceptionError, undefined, `${fn} reverted: ${out.res.execResult.exceptionError?.error}`);
    return out.decoded;
  }

  async function callView(contract, fn, args = []) {
    const out = await mustSend(contract, fn, args, ADMIN);
    return out.length === 1 ? out[0] : out;
  }

  const usdg = await deploy("MockUsdgToken", []);
  const ethUsdFeed = await deploy("MockEthUsdFeed", []);
  const treasury = await deploy("OSTreasuryRouter", [GOVERNOR, usdg.addr, ethUsdFeed.addr, 10_000_000_000n]);

  return {
    now: () => ts,
    advanceTime: (sec) => { ts += BigInt(sec); },
    deploy,
    send,
    mustSend,
    callView,
    usdg,
    treasury,
  };
}

test("ORDER-0078 (#468 Track A): ReplicationBountyMarket pays 0 on non-reproducing (100 vs 100, 50 vs 100) & 97/3 on >= 25 bps (125 vs 100)", async () => {
  const { now, advanceTime, deploy, mustSend, callView, usdg, treasury } = await setupVm();
  const VERIFIER_W = new Wallet("0x" + "88".repeat(32));
  const idReg = await deploy("ERC8004IdentityRegistry", [ADMIN]);
  const tee = await deploy("TEEAttestationValidator", [ADMIN, idReg.addr, 86400n]);
  const dcap = await deploy("MockDcapVerifier", []);
  await mustSend(tee, "setDcapVerifier", [dcap.addr]);
  const mrtd = keccak256(Buffer.from("MRTD"));
  await mustSend(tee, "setApprovedMrtd", [mrtd, true]);
  await mustSend(idReg, "registerPrincipal", ["ipfs://v"], VERIFIER_W.address);
  await mustSend(tee, "submitVerifiedQuote", [1n, mrtd, keccak256(Buffer.from("qv")), now()], VERIFIER_W.address);

  const market = await deploy("ReplicationBountyMarket", [
    usdg.addr,
    treasury.addr,
    ADMIN,
    ADMIN,
    ADMIN,
    idReg.addr,
    tee.addr,
    GOVERNOR,
  ]);
  const coder78 = AbiCoder.defaultAbiCoder();
  const signRep78 = (bId, cDig, evDig, obs, base) => {
    const h = keccak256(coder78.encode(
      ["uint256", "address", "uint256", "bytes32", "bytes32", "int256", "int256"],
      [4663n, market.addr, bId, cDig, evDig, obs, base]
    ));
    return VERIFIER_W.signMessage(getBytes(h));
  };

  await mustSend(usdg, "mint", [SPONSOR, 6_000_000n]);
  await mustSend(usdg, "approve", [market.addr, 6_000_000n], SPONSOR);
  const t0 = Number(now());

  // Case 1: 100 vs 100 (0 bps gain -> reproduced == false) -> 0 payout, 0 fee, 100% refundable after deadline
  await mustSend(market, "createBounty", [H1, 1_000_000n, t0 + 3600, SPONSOR, 500_000n], SPONSOR);
  await mustSend(market, "submitAndSettleReplication", [1n, REPLICATOR, H2, 100n, 100n, await signRep78(1n, H1, H2, 100n, 100n)], SPONSOR);
  assert.equal(await callView(usdg, "balanceOf", [REPLICATOR]), 0n);
  assert.equal(await callView(usdg, "balanceOf", [treasury.addr]), 0n);
  const b1 = await callView(market, "bounties", [1n]);
  assert.equal(b1.reproduced, false);
  assert.equal(b1.settled, false);

  // Case 2: 50 vs 100 (-50 bps -> reproduced == false) -> 0 payout, 0 fee, 100% refundable
  await mustSend(market, "createBounty", [H2, 1_000_000n, t0 + 3600, SPONSOR, 500_000n], SPONSOR);
  await mustSend(market, "submitAndSettleReplication", [2n, REPLICATOR, H3, 50n, 100n, await signRep78(2n, H2, H3, 50n, 100n)], SPONSOR);
  assert.equal(await callView(usdg, "balanceOf", [REPLICATOR]), 0n);
  assert.equal(await callView(usdg, "balanceOf", [treasury.addr]), 0n);

  // Advance past deadline and verify sponsor recovers 100% of both non-reproducing bounties
  advanceTime(3601);
  const sponsorBefore = await callView(usdg, "balanceOf", [SPONSOR]);
  await mustSend(market, "claimExpiredBounty", [1n], WORKER);
  await mustSend(market, "claimExpiredBounty", [2n], WORKER);
  const sponsorAfter = await callView(usdg, "balanceOf", [SPONSOR]);
  assert.equal(sponsorAfter - sponsorBefore, 2_000_000n);

  // Case 3: 125 vs 100 (+25 bps -> reproduced == true) -> 97% replicator, 3% OSTreasuryRouter
  await mustSend(market, "createBounty", [H3, 1_000_000n, Number(now()) + 10_000, SPONSOR, 500_000n], SPONSOR);
  await mustSend(market, "submitAndSettleReplication", [3n, REPLICATOR, H1, 125n, 100n, await signRep78(3n, H3, H1, 125n, 100n)], SPONSOR);
  assert.equal(await callView(usdg, "balanceOf", [REPLICATOR]), 970_000n);
  assert.equal(await callView(usdg, "balanceOf", [treasury.addr]), 30_000n);
  const b3 = await callView(market, "bounties", [3n]);
  assert.equal(b3.reproduced, true);
  assert.equal(b3.settled, true);
});

test("ORDER-0078 (#463 Track B): EscrowArbitrator.finalizeUnresolvedDispute handles 0-vote and 1-vote timeouts using TaskOrderbook.disputedAt", async () => {
  const { advanceTime, deploy, mustSend, callView, usdg, treasury } = await setupVm();
  const arb = await deploy("EscrowArbitrator", [
    usdg.addr,
    treasury.addr,
    1_000_000n,
    2500n,
    2_000_000n,
    600n,
  ]);
  const ob = await deploy("TaskOrderbook", [usdg.addr, treasury.addr, arb.addr]);
  await mustSend(arb, "setTaskOrderbook", [ob.addr]);

  await mustSend(usdg, "mint", [SPONSOR, 2_000_000n]);
  await mustSend(usdg, "approve", [ob.addr, 2_000_000n], SPONSOR);
  await mustSend(usdg, "mint", [JUROR1, 1_000_000n]);
  await mustSend(usdg, "approve", [arb.addr, 1_000_000n], JUROR1);
  await mustSend(arb, "stake", [1_000_000n], JUROR1);

  // Task 1: 0-vote timeout
  await mustSend(ob, "createTask", [H1, 1_000_000n, 300n], SPONSOR);
  await mustSend(ob, "submitWork", [1n, H2], WORKER);
  await mustSend(ob, "dispute", [1n], SPONSOR);
  assert.ok((await callView(ob, "disputedAt", [1n])) > 0n);
  advanceTime(601);
  await mustSend(arb, "finalizeUnresolvedDispute", [1n], WORKER);
  await mustSend(ob, "finalizeDispute", [1n], SPONSOR);

  // Task 2: 1-vote (< minQuorum=2) timeout unlocks juror stake
  await mustSend(ob, "createTask", [H2, 1_000_000n, 300n], SPONSOR);
  await mustSend(ob, "submitWork", [2n, H3], WORKER);
  await mustSend(ob, "dispute", [2n], SPONSOR);
  await mustSend(arb, "castVote", [2n, true], JUROR1);
  assert.equal(await callView(arb, "activeVotes", [JUROR1]), 1n);
  advanceTime(601);
  await mustSend(arb, "finalizeUnresolvedDispute", [2n], WORKER);
  assert.equal(await callView(arb, "activeVotes", [JUROR1]), 0n);
  await mustSend(arb, "unstake", [1_000_000n], JUROR1);
  assert.equal(await callView(usdg, "balanceOf", [JUROR1]), 1_000_000n);
});

test("ORDER-0078 (#459 Track B): X402SettlementProofDriver supports recurring identical payments via payerNonces & blocks exact nonce replay", async () => {
  const { deploy, send, mustSend, callView, usdg, treasury } = await setupVm();
  const x402 = await deploy("X402SettlementProofDriver", [usdg.addr, treasury.addr]);

  await mustSend(usdg, "mint", [SPONSOR, 3_000_000n]);
  await mustSend(usdg, "approve", [x402.addr, 3_000_000n], SPONSOR);

  await mustSend(x402, "settleX402Payment", [WORKER, 1_000_000n, H1], SPONSOR);
  assert.equal(await callView(x402, "payerNonces", [SPONSOR]), 1n);

  // Identical recurring payment succeeds with nonce 1
  await mustSend(x402, "settleX402Payment", [WORKER, 1_000_000n, H1], SPONSOR);
  assert.equal(await callView(x402, "payerNonces", [SPONSOR]), 2n);
  assert.equal(await callView(usdg, "balanceOf", [WORKER]), 1_940_000n);
  assert.equal(await callView(usdg, "balanceOf", [treasury.addr]), 60_000n);

  // Exact nonce replay reverts DuplicateProof
  const replay = await send(x402, "settleX402PaymentWithNonce", [WORKER, 1_000_000n, H1, 0n], SPONSOR);
  assert.notEqual(replay.res.execResult.exceptionError, undefined, "expected DuplicateProof revert");
});

test("ORDER-0078: deploy-order-0078-bounty-and-core-patches.mjs enforces oversight & test-context broadcast guard", () => {
  const scriptPath = path.join(ROOT, "scripts", "deploy-order-0078-bounty-and-core-patches.mjs");
  const unapproved = spawnSync("node", [scriptPath, "--execute"], { encoding: "utf8" });
  assert.notEqual(unapproved.status, 0);
  assert.match(unapproved.stderr + unapproved.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED|OVERSIGHT_REQUIRED/);

  const broadcast = spawnSync("node", [scriptPath, "--broadcast"], {
    env: { ...process.env, ORDER_0078_APPROVED: "1" },
    encoding: "utf8",
  });
  assert.notEqual(broadcast.status, 0);
  assert.match(broadcast.stderr + broadcast.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED/);
});
