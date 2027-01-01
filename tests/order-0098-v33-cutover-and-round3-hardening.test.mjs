import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, keccak256, toUtf8Bytes } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "../src/compile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadCompiled() {
  const names = [
    "MockUsdgToken",
    "MockDcapVerifier",
    "MockStockTokenPriceFeed",
    "OSTreasuryRouter",
    "NotarizedRegistry",
    "ERC8004IdentityRegistry",
    "ERC8004ReputationRegistry",
    "ERC8004ValidationRegistry",
    "TEEAttestationValidator",
    "PrincipalRiskKernel",
    "PrincipalAccountFactory",
    "PrincipalEvolutionGovernor",
    "DriverPackageStore",
    "EscrowArbitrator",
    "TaskOrderbook",
    "SwarmFactory",
    "SwarmTreasury",
    "ExternalGDPAccountant",
    "UnderwritingSlashingVault",
    "SubAgentEscrowDriverV2",
    "X402SettlementProofDriver",
  ];
  const out = {};
  for (const n of names) {
    const p = path.join(ROOT, "artifacts", `${n}.json`);
    if (!fs.existsSync(p)) return compileAll();
    out[n] = JSON.parse(fs.readFileSync(p, "utf8"));
  }
  return out;
}

const compiled = loadCompiled();
const W1 = new Wallet("0x1111111111111111111111111111111111111111111111111111111111111111");
const W2 = new Wallet("0x2222222222222222222222222222222222222222222222222222222222222222");
const W3 = new Wallet("0x3333333333333333333333333333333333333333333333333333333333333333");
const W4 = new Wallet("0x4444444444444444444444444444444444444444444444444444444444444444");
const W5 = new Wallet("0x5555555555555555555555555555555555555555555555555555555555555555");

async function setupEnv() {
  const common = createCustomCommon({ chainId: 4663, name: "robinhood-4663" }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let ts = 1_798_700_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function deploy(name, args = [], from = W1.address) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const data = (art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`) + iface.encodeDeploy(args).slice(2);
    const r = await vm.evm.runCall({ caller: createAddressFromString(from), data: hexToBytes(data), gasLimit: 25_000_000n, block: block() });
    if (r.execResult.exceptionError) {
      throw new Error(`Deploy ${name} failed: ${r.execResult.exceptionError.error}`);
    }
    return { addr: r.createdAddress.toString(), iface };
  }

  async function send(c, fn, args = [], from = W1.address, value = 0n) {
    const r = await vm.evm.runCall({
      caller: createAddressFromString(from),
      to: createAddressFromString(c.addr),
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      value,
      gasLimit: 10_000_000n,
      block: block(),
    });
    const ok = !r.execResult.exceptionError;
    return { ok, decoded: ok && r.execResult.returnValue.length ? c.iface.decodeFunctionResult(fn, r.execResult.returnValue) : null };
  }

  async function call(c, fn, args = []) {
    const r = await send(c, fn, args);
    if (!r.ok) throw new Error(`Call ${fn} failed`);
    return r.decoded?.length === 1 ? r.decoded[0] : r.decoded;
  }

  return { deploy, send, call, advanceTime: (s) => { ts += BigInt(s); }, getTs: () => ts };
}

test("ORDER-0098 Track A (#666, #667, #668, #669): multi-juror quorum, constructor payment config + contested slash lock, SwarmTreasury active quorum", async () => {
  const { deploy, send, call, advanceTime, getTs } = await setupEnv();
  const deployer = W1.address;
  const employer = W2.address;
  const worker = W3.address;
  const juror1 = W4.address;
  const juror2 = W5.address;

  const usdg = await deploy("MockUsdgToken", []);
  const feed = await deploy("MockStockTokenPriceFeed", []);
  await send(feed, "setFeed", [100_000_000n, false, getTs()], deployer);
  const treasury = await deploy("OSTreasuryRouter", [deployer, usdg.addr, feed.addr, 10_000_000_000n]);
  const gatekeeper = await deploy("NotarizedRegistry", [deployer]);
  const idReg = await deploy("ERC8004IdentityRegistry", [deployer]);
  const valReg = await deploy("ERC8004ValidationRegistry", [deployer]);
  const tee = await deploy("TEEAttestationValidator", [deployer, idReg.addr, 86400n]);

  // #666: EscrowArbitrator requires MIN_JURORS=2 AND minQuorumStake=20_000_000
  const arb = await deploy("EscrowArbitrator", [usdg.addr, treasury.addr, 10_000_000n, 1000n, 20_000_000n, 3600n]);
  const ob = await deploy("TaskOrderbook", [usdg.addr, treasury.addr, arb.addr]);
  await send(arb, "setTaskOrderbook", [ob.addr], deployer);

  await send(usdg, "mint", [employer, 100_000_000n], deployer);
  await send(usdg, "mint", [juror1, 50_000_000n], deployer);
  await send(usdg, "mint", [juror2, 50_000_000n], deployer);
  await send(usdg, "approve", [ob.addr, 100_000_000n], employer);
  await send(usdg, "approve", [arb.addr, 50_000_000n], juror1);
  await send(usdg, "approve", [arb.addr, 50_000_000n], juror2);

  await send(ob, "createTask", [keccak256(toUtf8Bytes("spec")), 20_000_000n, 3600n], employer);
  await send(ob, "submitWork", [1n, keccak256(toUtf8Bytes("del"))], worker);
  await send(ob, "dispute", [1n], employer);

  // Single juror stakes 20_000_000 (meets stake quorum alone) and votes -> resolveDispute MUST revert (#666)
  await send(arb, "stake", [20_000_000n], juror1);
  assert.equal((await send(arb, "castVote", [1n, true], juror1)).ok, true);
  assert.equal(await call(arb, "votersCount", [1n]), 1n);
  advanceTime(3601n);
  assert.equal((await send(arb, "resolveDispute", [1n], deployer)).ok, false);

  // Second distinct juror votes -> resolveDispute succeeds
  await send(arb, "stake", [10_000_000n], juror2);
  assert.equal((await send(arb, "castVote", [1n, true], juror2)).ok, true);
  assert.equal((await send(arb, "resolveDispute", [1n], deployer)).ok, true);

  // #669: DriverPackageStore reverts on zero usdg or zero osTreasury in constructor
  await assert.rejects(() => deploy("DriverPackageStore", [deployer, valReg.addr, gatekeeper.addr, tee.addr, "0x0000000000000000000000000000000000000000", treasury.addr, arb.addr, 10_000_000n, 3600n]));
  const dps = await deploy("DriverPackageStore", [deployer, valReg.addr, gatekeeper.addr, tee.addr, usdg.addr, treasury.addr, arb.addr, 10_000_000n, 3600n]);
  await send(usdg, "mint", [worker, 50_000_000n], deployer);
  await send(usdg, "approve", [dps.addr, 50_000_000n], worker);
  const drvHash = keccak256(toUtf8Bytes("drv-v33"));
  assert.equal((await send(dps, "submitPackage", [worker, drvHash, "ipfs://drv", 10_000_000n], worker)).ok, true);
  await send(valReg, "validationRequest", [1n, drvHash, keccak256(toUtf8Bytes("meta"))], deployer);
  await send(valReg, "submitValidation", [1n, true, 10000], deployer);
  assert.equal((await send(dps, "applyValidationVerdict", [1n, 1n], deployer)).ok, true);

  // #667: Contested canary slash blocks BOTH finalizeCanarySlash AND promoteToCanonical until neutral arbitrator resolves
  assert.equal((await send(dps, "slashCanary", [1n, keccak256(toUtf8Bytes("fault"))], deployer)).ok, true);
  assert.equal((await send(dps, "contestCanarySlash", [1n, keccak256(toUtf8Bytes("rebuttal"))], worker)).ok, true);
  advanceTime(172801n);
  assert.equal((await send(dps, "finalizeCanarySlash", [1n], deployer)).ok, false);
  assert.equal((await send(dps, "promoteToCanonical", [1n], worker)).ok, false);
  // Neutral arbitrator rejects slash -> promoteToCanonical now succeeds
  assert.equal((await send(dps, "resolveContestedCanarySlash", [1n, false], deployer)).ok, false); // only arbitrator (arb.addr)
  // Test with deployer-as-arbitrator instance for direct ruling
  const dpsNeutral = await deploy("DriverPackageStore", [deployer, valReg.addr, gatekeeper.addr, tee.addr, usdg.addr, treasury.addr, juror1, 10_000_000n, 3600n]);
  await send(usdg, "approve", [dpsNeutral.addr, 50_000_000n], worker);
  await send(dpsNeutral, "submitPackage", [worker, drvHash, "ipfs://drv2", 10_000_000n], worker);
  await send(dpsNeutral, "applyValidationVerdict", [1n, 1n], deployer);
  await send(dpsNeutral, "slashCanary", [1n, keccak256(toUtf8Bytes("fault"))], deployer);
  await send(dpsNeutral, "contestCanarySlash", [1n, keccak256(toUtf8Bytes("rebuttal"))], worker);
  advanceTime(172801n);
  assert.equal((await send(dpsNeutral, "resolveContestedCanarySlash", [1n, false], juror1)).ok, true);
  assert.equal((await send(dpsNeutral, "promoteToCanonical", [1n], worker)).ok, true);

  // #668: SwarmTreasury tracks activeMemberCount, ignores exited approvals, clamps effectiveQuorum
  await send(idReg, "registerPrincipal", ["ipfs://p1"], employer);
  await send(idReg, "registerPrincipal", ["ipfs://p2"], worker);
  await send(idReg, "registerPrincipal", ["ipfs://p3"], juror1);
  const sf = await deploy("SwarmFactory", [idReg.addr, usdg.addr, treasury.addr]);
  const swRes = await send(sf, "createSwarm", [[1n, 2n, 3n], 2n, [employer], [10000]], employer);
  const swT = { addr: swRes.decoded[0], iface: new Interface(compiled.SwarmTreasury.abi) };
  await send(swT, "acceptMembership", [], employer);
  await send(swT, "acceptMembership", [], worker);
  assert.equal(await call(swT, "activeMemberCount", []), 2n);

  // Proposal 1 approved by 1 & 2, then 2 leaves -> activeApprovals=1 < quorum(2) -> wait: effectiveQuorum=min(2,1)=1!
  // Let's test 3 active members, quorum=2: member 2 approves & leaves -> 1 active approval < effectiveQuorum(2) -> execute reverts!
  await send(swT, "acceptMembership", [], juror1);
  assert.equal(await call(swT, "activeMemberCount", []), 3n);
  await send(swT, "propose", [juror2, 0n, "0x"], employer);
  await send(swT, "approve", [1n], worker);
  await send(swT, "leaveSwarm", [], worker);
  assert.equal(await call(swT, "activeMemberCount", []), 2n);
  assert.equal((await send(swT, "execute", [1n], employer)).ok, false); // exited member approval ignored!
  // Now member 3 (juror1) leaves -> activeMemberCount=1 < quorum(2), remaining member 1 (employer) recovers via effectiveQuorum=1
  await send(swT, "leaveSwarm", [], juror1);
  assert.equal(await call(swT, "activeMemberCount", []), 1n);
  assert.equal((await send(swT, "execute", [1n], employer)).ok, true);
});

test("ORDER-0098 Track B (#695, #696): Governor stale-NAV hard 7d TTL & Option 1 unified v3.3 migration", async () => {
  const { deploy, send, call, advanceTime, getTs } = await setupEnv();
  const deployer = W1.address;
  const p1 = W2.address;

  const idReg = await deploy("ERC8004IdentityRegistry", [deployer]);
  const gatekeeper = await deploy("NotarizedRegistry", [deployer]);
  const dcap = await deploy("MockDcapVerifier", []);
  const tee = await deploy("TEEAttestationValidator", [deployer, idReg.addr, 8640000n]);
  await send(tee, "setDcapVerifier", [dcap.addr], deployer);
  const usdg = await deploy("MockUsdgToken", []);
  const feed = await deploy("MockStockTokenPriceFeed", []);
  await send(feed, "setFeed", [1_00000000n, false, getTs()], deployer);
  await send(gatekeeper, "setFactoryApproved", [deployer, true], deployer);
  await send(gatekeeper, "notarizeAsset", [usdg.addr, "0x" + "55".repeat(32), deployer, feed.addr, 95n * 10n ** 16n, 105n * 10n ** 16n], deployer);
  const treasury = await deploy("OSTreasuryRouter", [deployer, usdg.addr, feed.addr, 10_000_000_000n]);
  const riskParams = {
    maxDailyDrawdownBps: 1000, maxSingleAssetBps: 2000, offSessionMaxNotionalBps: 500, offSessionMaxSlippageBps: 100,
    insolvencyFloorUsd18: 10n ** 18n, minGasRunwayWei: 1000n, opExDailyBudget: 100n * 10n ** 6n,
    sequencerGracePeriodSec: 3600, oracleHeartbeatSec: 86400, maxActionsPerL2Block: 5,
  };
  const kernelImpl = await deploy("PrincipalRiskKernel", [p1, treasury.addr, deployer, deployer, deployer, "0x0000000000000000000000000000000000000000", deployer, deployer, 3600n, 10n ** 18n, riskParams]);
  const factory = await deploy("PrincipalAccountFactory", [idReg.addr, kernelImpl.addr]);
  await send(idReg, "setAccountFactory", [factory.addr], deployer);
  const gov = await deploy("PrincipalEvolutionGovernor", [deployer, factory.addr, gatekeeper.addr, tee.addr, idReg.addr, treasury.addr, 3600n, 1n, 1n, 1n]);

  // Spawn Principal #1 & attest & sync fresh NAV
  await send(factory, "spawnPrincipal", [p1, 0n, "ipfs://p1"], p1);
  await send(usdg, "mint", [p1, 100n * 10n ** 6n], deployer);
  await send(tee, "setApprovedMrtd", ["0x" + "aa".repeat(32), true], deployer);
  await send(tee, "submitVerifiedQuote", [1n, "0x" + "aa".repeat(32), "0x" + "bb".repeat(32), getTs()], p1);
  assert.equal((await send(gov, "syncPrincipalTelemetry", [1n], p1)).ok, true);
  const verifiedAt0 = await call(gov, "lastVerifiedNavAt", [1n]);
  assert.ok(verifiedAt0 > 0n);

  // Pause oracle within 7d -> stale fallback succeeds WITHOUT refreshing lastVerifiedNavAt (#695)
  await send(feed, "setFeed", [1_00000000n, true, getTs()], deployer);
  advanceTime(3600n);
  assert.equal((await send(gov, "syncPrincipalTelemetry", [1n], p1)).ok, true);
  assert.equal(await call(gov, "lastVerifiedNavAt", [1n]), verifiedAt0);
  assert.ok((await call(gov, "evolutionWeight", [1n])) > 0n);

  // Advance past MAX_STALE_NAV_AGE_SEC (7 days) -> stale fallback reverts, evolutionWeight() == 0, propose() reverts (#695)
  advanceTime(7n * 86400n);
  assert.equal((await send(gov, "syncPrincipalTelemetry", [1n], p1)).ok, false);
  assert.equal(await call(gov, "evolutionWeight", [1n]), 0n);
  assert.equal((await send(gov, "propose", [1n, treasury.addr, "0x", keccak256(toUtf8Bytes("p"))], p1)).ok, false);

  // #696 Option 1: ExternalGDPAccountant wired to idReg accepts migrated Principal #1
  const gdp = await deploy("ExternalGDPAccountant", [deployer, deployer, idReg.addr, gov.addr]);
  assert.equal((await call(gdp, "identityRegistry", [])).toLowerCase(), idReg.addr.toLowerCase());
});

test("ORDER-0098: deploy-order-0098-v33-cutover-and-round3-hardening.mjs refuses --execute without ORDER_0098_APPROVED=1 and under NODE_TEST_CONTEXT", () => {
  const rNoApp = spawnSync("node", ["scripts/deploy-order-0098-v33-cutover-and-round3-hardening.mjs", "--execute"], {
    cwd: ROOT,
    env: { ...process.env, NODE_TEST_CONTEXT: "" },
    encoding: "utf8",
  });
  assert.notEqual(rNoApp.status, 0);
  const rTest = spawnSync("node", ["scripts/deploy-order-0098-v33-cutover-and-round3-hardening.mjs", "--execute"], {
    cwd: ROOT,
    env: { ...process.env, NODE_TEST_CONTEXT: "child", ORDER_0098_APPROVED: "1" },
    encoding: "utf8",
  });
  assert.notEqual(rTest.status, 0);
  assert.match(`${rTest.stdout}\n${rTest.stderr}`, /TEST_CONTEXT_BROADCAST_BLOCKED/);
});
