import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, AbiCoder, keccak256, getBytes } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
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
    "X402SettlementProofDriver",
    "SubAgentEscrowDriverV2",
    "EscrowArbitrator",
    "ExternalGDPAccountant",
    "UnderwritingSlashingVault",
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
  let ts = 1_798_600_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function deploy(name, args = [], from = W1.address) {
    const art = compiled[name];
    assert.ok(art, `Missing artifact ${name}`);
    const iface = new Interface(art.abi);
    const raw = art.bytecode.startsWith("0x") ? art.bytecode : "0x" + art.bytecode;
    const data = raw + iface.encodeDeploy(args).slice(2);
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      gasLimit: 20_000_000n,
      data: hexToBytes(data),
      block: block(),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed: ${res.execResult.exceptionError?.error}`);
    return { addr: bytesToHex(res.createdAddress.bytes), iface };
  }

  async function send(contract, fn, args = [], from = W1.address) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      to: createAddressFromString(contract.addr),
      gasLimit: 10_000_000n,
      data: hexToBytes(data),
      block: block(),
    });
    return {
      ok: !res.execResult.exceptionError,
      res,
      decoded: res.execResult.exceptionError ? null : contract.iface.decodeFunctionResult(fn, res.execResult.returnValue),
    };
  }

  async function call(contract, fn, args = []) {
    const r = await send(contract, fn, args, W1.address);
    assert.equal(r.ok, true, `call ${fn} failed`);
    return r.decoded.length === 1 ? r.decoded[0] : r.decoded;
  }

  function advanceTime(sec) {
    ts += BigInt(sec);
  }

  return { deploy, send, call, advanceTime, getTs: () => ts };
}

test("ORDER-0096 Track A (#663, #664): ExternalGDPAccountant classifies cross-principal affiliate payment as external and same-principal affiliate as internal; UnderwritingSlashingVault wires active EscrowArbitrator", async () => {
  const { deploy, send, call } = await setupEnv();
  const deployer = W1.address;
  const treasury = W5.address;
  const brain = W2.address;
  const sense = W3.address;
  const outsider = W4.address;
  const affWallet = Wallet.createRandom();

  const idReg = await deploy("ERC8004IdentityRegistry", [deployer]);
  assert.equal((await send(idReg, "registerPrincipal", ["ipfs://brain"], brain)).ok, true);
  assert.equal((await send(idReg, "registerPrincipal", ["ipfs://sense"], sense)).ok, true);

  const usdg = await deploy("MockUsdgToken", []);
  const ethFeed = await deploy("MockStockTokenPriceFeed", []);
  await send(ethFeed, "setFeed", [2000_00000000n, false, 1_798_600_000n], deployer);
  const treasuryRouter = await deploy("OSTreasuryRouter", [deployer, usdg.addr, ethFeed.addr, 10_000_000_000n]);
  const x402 = await deploy("X402SettlementProofDriver", [usdg.addr, treasuryRouter.addr]);
  const escV2 = await deploy("SubAgentEscrowDriverV2", [usdg.addr, treasuryRouter.addr, idReg.addr, deployer, 10_000_000n]);
  const gdp = await deploy("ExternalGDPAccountant", [x402.addr, escV2.addr, idReg.addr, deployer]);

  await send(usdg, "mint", [affWallet.address, 10_000_000n], deployer);
  await send(usdg, "mint", [outsider, 10_000_000n], deployer);

  // Unconsented registerAffiliate reverts InvalidAffiliateConsent
  const badAff = await send(gdp, "registerAffiliate", [affWallet.address, "0x" + "11".repeat(65)], brain);
  assert.equal(badAff.ok, false);

  // Consented registration for Brain
  const structHash = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "address", "address"], [4663n, gdp.addr, brain, affWallet.address]));
  const sig = await affWallet.signMessage(getBytes(structHash));
  assert.equal((await send(gdp, "registerAffiliate", [affWallet.address, sig], brain)).ok, true);
  assert.equal((await send(gdp, "registerAffiliate", [affWallet.address, sig], brain)).ok, false); // AffiliateAlreadyBound

  // 1) Consented affiliate of Brain pays Sense (different principal) -> netExternalInflowUsdg6 +1_000_000
  await send(usdg, "approve", [x402.addr, 5_000_000n], affWallet.address);
  const s1 = "0x" + "01".repeat(32);
  const p1 = await call(x402, "computeProofId", [affWallet.address, sense, 1_000_000n, s1]);
  assert.equal((await send(x402, "settleX402Payment", [sense, 1_000_000n, s1], affWallet.address)).ok, true);
  assert.equal((await send(gdp, "recordX402Cycle", [p1, 0n, 0n, 0n, "0x" + "00".repeat(32), "0x"], sense)).ok, true);
  assert.equal(await call(gdp, "netExternalInflowUsdg6", []), 1_000_000n);
  assert.equal(await call(gdp, "internalVelocityUsdg6", []), 0n);

  // 2) Same affiliate pays Brain (own principal) -> internalVelocityUsdg6 +1_000_000
  const s2 = "0x" + "02".repeat(32);
  const p2 = await call(x402, "computeProofId", [affWallet.address, brain, 1_000_000n, s2]);
  assert.equal((await send(x402, "settleX402Payment", [brain, 1_000_000n, s2], affWallet.address)).ok, true);
  assert.equal((await send(gdp, "recordX402Cycle", [p2, 0n, 0n, 0n, "0x" + "00".repeat(32), "0x"], brain)).ok, true);
  assert.equal(await call(gdp, "netExternalInflowUsdg6", []), 1_000_000n);
  assert.equal(await call(gdp, "internalVelocityUsdg6", []), 1_000_000n);

  // 3) Unrelated outside payer pays Sense -> external
  await send(usdg, "approve", [x402.addr, 5_000_000n], outsider);
  const s3 = "0x" + "03".repeat(32);
  const p3 = await call(x402, "computeProofId", [outsider, sense, 1_000_000n, s3]);
  assert.equal((await send(x402, "settleX402Payment", [sense, 1_000_000n, s3], outsider)).ok, true);
  assert.equal((await send(gdp, "recordX402Cycle", [p3, 0n, 0n, 0n, "0x" + "00".repeat(32), "0x"], sense)).ok, true);
  assert.equal(await call(gdp, "netExternalInflowUsdg6", []), 2_000_000n);

  // #663: UnderwritingSlashingVault wires active EscrowArbitrator
  const arb = await deploy("EscrowArbitrator", [usdg.addr, treasuryRouter.addr, 10_000_000n, 1000n, 2n, 3600n]);
  const rep = await deploy("ERC8004ReputationRegistry", [idReg.addr, escV2.addr, escV2.addr, x402.addr]);
  const usv = await deploy("UnderwritingSlashingVault", [
    usdg.addr, treasuryRouter.addr, idReg.addr, rep.addr, arb.addr, treasuryRouter.addr, treasuryRouter.addr, 10_000n, 1_000_000n, 50_000_000_000n, deployer
  ]);
  assert.equal((await call(usv, "escrowArbitrator", [])).toLowerCase(), arb.addr.toLowerCase());
});

test("ORDER-0096 Track B (v3.3 Milestone 1): Governor stale-oracle retention (#620), snapshot (#628), quorum=1 (#395), DriverPackageStore (#662), CrisisCoordinatorLease, 24h rotation (#429), and sovereign rebind (#398/#563)", async () => {
  const { deploy, send, call, advanceTime, getTs } = await setupEnv();
  const deployer = W1.address;
  const p1 = W2.address;
  const p1New = W3.address;
  const coordinator = W4.address;

  const idReg = await deploy("ERC8004IdentityRegistry", [deployer]);
  const gatekeeper = await deploy("NotarizedRegistry", [deployer]);
  const dcap = await deploy("MockDcapVerifier", []);
  const tee = await deploy("TEEAttestationValidator", [deployer, idReg.addr, 86400n]);
  await send(tee, "setDcapVerifier", [dcap.addr], deployer);
  const usdg = await deploy("MockUsdgToken", []);
  const feed = await deploy("MockStockTokenPriceFeed", []);
  await send(feed, "setFeed", [1_00000000n, false, getTs()], deployer);
  await send(gatekeeper, "setFactoryApproved", [deployer, true], deployer);
  await send(gatekeeper, "notarizeAsset", [usdg.addr, "0x" + "55".repeat(32), deployer, feed.addr, 95n * 10n ** 16n, 105n * 10n ** 16n], deployer);
  const treasury = await deploy("OSTreasuryRouter", [deployer, usdg.addr, feed.addr, 10_000_000_000n]);
  const riskParams = {
    maxDailyDrawdownBps: 1000,
    maxSingleAssetBps: 2000,
    offSessionMaxNotionalBps: 500,
    offSessionMaxSlippageBps: 100,
    insolvencyFloorUsd18: 10n ** 18n,
    minGasRunwayWei: 1000n,
    opExDailyBudget: 100n * 10n ** 6n,
    sequencerGracePeriodSec: 3600,
    oracleHeartbeatSec: 86400,
    maxActionsPerL2Block: 5,
  };
  const kernelArgs = [p1, treasury.addr, deployer, deployer, deployer, "0x0000000000000000000000000000000000000000", deployer, deployer, 3600n, 10n ** 18n, riskParams];
  const kernelImpl = await deploy("PrincipalRiskKernel", kernelArgs);
  const factory = await deploy("PrincipalAccountFactory", [idReg.addr, kernelImpl.addr]);
  await send(idReg, "setAccountFactory", [factory.addr], deployer);
  const valReg = await deploy("ERC8004ValidationRegistry", [deployer]);
  const pkgStore = await deploy("DriverPackageStore", [deployer, valReg.addr, gatekeeper.addr, tee.addr, usdg.addr, treasury.addr, deployer, 10_000_000n, 86400n]);

  const gov = await deploy("PrincipalEvolutionGovernor", [
    deployer, factory.addr, gatekeeper.addr, tee.addr, idReg.addr, treasury.addr, 3600n, 1n, 1n, 1n
  ]);
  await send(gov, "setGraduationTargets", [valReg.addr, pkgStore.addr], deployer);
  assert.equal((await call(gov, "driverPackageStore", [])).toLowerCase(), pkgStore.addr.toLowerCase());

  // Spawn Principal #1 and mint USDG + attest
  assert.equal((await send(factory, "spawnPrincipal", [p1, 0n, "ipfs://p1"], p1)).ok, true);
  await send(usdg, "mint", [p1, 100n * 10n ** 6n], deployer);
  await send(tee, "setApprovedMrtd", ["0x" + "aa".repeat(32), true], deployer);
  assert.equal((await send(tee, "submitVerifiedQuote", [1n, "0x" + "aa".repeat(32), "0x" + "bb".repeat(32), getTs()], p1)).ok, true);

  // Sync fresh telemetry, then pause oracle (#620): NAV is retained, not zeroed
  assert.equal((await send(gov, "syncPrincipalTelemetry", [1n], p1)).ok, true);
  const navBefore = await call(gov, "verifiedNavUsd18", [1n]);
  assert.ok(navBefore > 0n);
  await send(feed, "setFeed", [1_00000000n, true, getTs()], deployer);
  assert.equal((await send(gov, "syncPrincipalTelemetry", [1n], p1)).ok, true);
  assert.equal(await call(gov, "verifiedNavUsd18", [1n]), navBefore);
  assert.equal(await call(gov, "telemetryOracleStale", [1n]), true);

  // CrisisCoordinatorLease: grant, verify active, revoke immediately
  const scope = "0x" + "cc".repeat(32);
  assert.equal((await send(gov, "grantCrisisLease", [coordinator, scope, 3600n], deployer)).ok, true);
  assert.equal(await call(gov, "isCrisisLeaseActive", [coordinator, scope]), true);
  assert.equal((await send(gov, "revokeCrisisLease", [coordinator], deployer)).ok, true);
  assert.equal(await call(gov, "isCrisisLeaseActive", [coordinator, scope]), false);

  // #429: 24h timelocked sovereign key rotation
  assert.equal((await send(idReg, "initiateSovereignRotation", [1n, p1New], p1)).ok, true);
  assert.equal((await send(idReg, "acceptSovereignRotation", [1n], p1New)).ok, false); // timelock active
  advanceTime(86401n);
  assert.equal((await send(idReg, "acceptSovereignRotation", [1n], p1New)).ok, true);
  assert.equal(await call(idReg, "agentIdOf", [p1New]), 1n);

  // #398/#563: sovereign-initiated rebindPrincipalKernel without Governor quorum
  const freshKernel = await deploy("PrincipalRiskKernel", kernelArgs, p1New);
  assert.equal((await send(factory, "rebindPrincipalKernel", [1n, freshKernel.addr], p1New)).ok, true);
  assert.equal((await call(factory, "principalKernelOf", [1n])).toLowerCase(), freshKernel.addr.toLowerCase());
});

test("ORDER-0096: deploy-order-0096-hotfixes-and-v33-milestone1.mjs refuses --execute without ORDER_0096_APPROVED=1 and under NODE_TEST_CONTEXT", () => {
  const rNoApp = spawnSync("node", ["scripts/deploy-order-0096-hotfixes-and-v33-milestone1.mjs", "--execute"], {
    cwd: ROOT,
    env: { ...process.env, NODE_TEST_CONTEXT: "" },
    encoding: "utf8",
  });
  assert.notEqual(rNoApp.status, 0);
  const rTest = spawnSync("node", ["scripts/deploy-order-0096-hotfixes-and-v33-milestone1.mjs", "--execute"], {
    cwd: ROOT,
    env: { ...process.env, NODE_TEST_CONTEXT: "child", ORDER_0096_APPROVED: "1" },
    encoding: "utf8",
  });
  assert.notEqual(rTest.status, 0);
  assert.match(`${rTest.stdout}\n${rTest.stderr}`, /TEST_CONTEXT_BROADCAST_BLOCKED/);
});
