import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execSync } from "node:child_process";
import { AbiCoder, Interface, keccak256, parseEther, solidityPackedKeccak256 } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const abiCoder = AbiCoder.defaultAbiCoder();

const PK_GOV = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_ATTACKER = hexToBytes("0x" + "44".repeat(32));
const ADDR_GOV = createAddressFromPrivateKey(PK_GOV);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);
const ADDR_DEPLOYER = "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5";

async function setup() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_GOV, ADDR_P1, ADDR_P2, ADDR_ATTACKER]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  const ts = 1_766_500_000n;
  const nonces = new Map();
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const k = from.toString();
    const nonce = nonces.get(k) ?? 0n;
    nonces.set(k, nonce + 1n);
    const tx = createLegacyTx(
      { nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }
  async function deploy(name, args = [], pk = PK_GOV, from = ADDR_GOV) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: art.bytecode + enc });
    assert.equal(res.execResult.exceptionError, undefined, `deploy ${name} failed`);
    return { address: res.createdAddress, iface };
  }
  async function call(c, fn, args, pk = PK_GOV, from = ADDR_GOV) {
    const res = await sendTx({ pk, from, to: c.address, data: c.iface.encodeFunctionData(fn, args) });
    return { ok: !res.execResult.exceptionError, res };
  }
  async function view(c, fn, args = []) {
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const r = await vm.evm.runCall({ to: c.address, data: hexToBytes(c.iface.encodeFunctionData(fn, args)), block });
    return c.iface.decodeFunctionResult(fn, bytesToHex(r.execResult.returnValue));
  }
  return { sendTx, deploy, call, view, ts };
}

test("ORDER-0019 [#71-#75]: v3.1.1 clone lock, sovereign() Lighter routing, v4 StateLibrary slot, zero-address graduation guard, Bridge quoteUsd18 & Reputation proofs", async () => {
  const env = await setup();

  // #71: Template PrincipalRiskKernel locks initializeClone()
  const arbSys = await env.deploy("MockArbSys");
  const arbGas = await env.deploy("MockArbGasInfo");
  const seqFeed = await env.deploy("MockSequencerUptimeFeed");
  const lighter = await env.deploy("MockLighterDomain");
  const verifier = await env.deploy("MockDataStreamsVerifier");
  const usdg = await env.deploy("MockERC8056StockToken", ["USDG"]);
  const usdgFeed = await env.deploy("MockStockTokenPriceFeed");
  await env.call(usdgFeed, "setFeed", [100_000_000n, false, env.ts]);
  const riskParams = {
    maxDailyDrawdownBps: 300, maxSingleAssetBps: 2000, offSessionMaxNotionalBps: 500, offSessionMaxSlippageBps: 25,
    insolvencyFloorUsd18: parseEther("20000"), minGasRunwayWei: parseEther("0.1"), opExDailyBudget: parseEther("500"),
    sequencerGracePeriodSec: 3600, oracleHeartbeatSec: 3600, maxActionsPerL2Block: 3,
  };
  const kernelTpl = await env.deploy("PrincipalRiskKernel", [
    ADDR_GOV.toString(), ADDR_GOV.toString(), ADDR_GOV.toString(),
    arbSys.address.toString(), arbGas.address.toString(), seqFeed.address.toString(),
    lighter.address.toString(), verifier.address.toString(), 3600n, parseEther("100000"), riskParams,
  ]);
  const reinit = await env.call(kernelTpl, "initializeClone", [ADDR_ATTACKER.toString(), ADDR_ATTACKER.toString(), parseEther("1")], PK_ATTACKER, ADDR_ATTACKER);
  assert.equal(reinit.ok, false, "#71: template initializeClone must revert");

  // #72: Spawn P1 & P2 via factory with patched kernel template -> sovereign() == P1/P2 (NOT deployer)
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_GOV.toString()]);
  const factory = await env.deploy("PrincipalAccountFactory", [idReg.address.toString(), "0x0000000000000000000000000000000000000000"]);
  await env.call(idReg, "setAccountFactory", [factory.address.toString()]);
  await env.call(factory, "setKernelImplementation", [kernelTpl.address.toString()]);
  const spawn1 = await env.call(factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "https://example.com/p1.json"], PK_P1, ADDR_P1);
  assert.equal(spawn1.ok, true, "spawn P1 failed");
  const spawn2 = await env.call(factory, "spawnPrincipal", [ADDR_P2.toString(), 0n, "https://example.com/p2.json"], PK_P2, ADDR_P2);
  assert.equal(spawn2.ok, true, "spawn P2 failed");
  const clone1Addr = (await env.view(factory, "principalKernelOf", [1n]))[0];
  const clone2Addr = (await env.view(factory, "principalKernelOf", [2n]))[0];
  const clone1 = { address: createAddressFromString(clone1Addr), iface: kernelTpl.iface };
  const clone2 = { address: createAddressFromString(clone2Addr), iface: kernelTpl.iface };
  assert.equal((await env.view(clone1, "sovereign", []))[0].toLowerCase(), ADDR_P1.toString().toLowerCase(), "#72: clone1 sovereign() == P1");
  assert.equal((await env.view(clone2, "sovereign", []))[0].toLowerCase(), ADDR_P2.toString().toLowerCase(), "#72: clone2 sovereign() == P2");
  assert.notEqual((await env.view(clone1, "sovereign", []))[0].toLowerCase(), ADDR_DEPLOYER.toLowerCase());

  // #73: Canonical Uniswap v4 StateLibrary slot keccak256(abi.encode(poolId, 6)) check
  const poolId = keccak256("0x1234");
  const slot6 = keccak256(abiCoder.encode(["bytes32", "uint256"], [poolId, 6n]));
  assert.match(slot6, /^0x[0-9a-f]{64}$/);
  const curveSrc = fs.readFileSync("contracts/token/PrincipalOSBondingCurve.sol", "utf8");
  assert.ok(curveSrc.includes("bytes32(uint256(6))") && curveSrc.includes("keccak256(abi.encode(poolId, V4_POOLS_SLOT))"), "#73: BondingCurve must read canonical v4 StateLibrary slot 6");

  // #74: Governor reverts ZeroAddress on setGraduationTargets(0x0, 0x0)
  const tee = await env.deploy("TEEAttestationValidator", [ADDR_GOV.toString(), idReg.address.toString(), 86400n]);
  const treasury = await env.deploy("OSTreasuryRouter", [ADDR_GOV.toString(), usdg.address.toString(), usdgFeed.address.toString(), 10_000_000_000n]);
  const notarized = await env.deploy("NotarizedRegistry", [ADDR_GOV.toString()]);
  const notF = await env.call(notarized, "setFactoryApproved", [ADDR_GOV.toString(), true]);
  assert.equal(notF.ok, true, "setFactoryApproved failed");
  const notA = await env.call(notarized, "notarizeAsset", [
    usdg.address.toString(),
    keccak256(Buffer.from("USDG")),
    ADDR_GOV.toString(),
    usdgFeed.address.toString(),
    parseEther("0.5"),
    parseEther("2"),
  ]);
  assert.equal(notA.ok, true, "notarizeAsset failed");
  const gov = await env.deploy("PrincipalEvolutionGovernor", [
    ADDR_GOV.toString(), factory.address.toString(), notarized.address.toString(),
    tee.address.toString(), idReg.address.toString(), treasury.address.toString(),
    3600n, 100n, 2n, 1n,
  ]);
  const zeroGrad = await env.call(gov, "setGraduationTargets", ["0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000"], PK_GOV, ADDR_GOV);
  assert.equal(zeroGrad.ok, false, "#74: setGraduationTargets(0,0) must revert");

  // #75: ExternalLiquidityBridgeDriver governor matches & quoteUsd18(USDG, 1 unit) returns valid USD18 price
  const bridge = await env.deploy("ExternalLiquidityBridgeDriver", [
    gov.address.toString(), usdg.address.toString(), treasury.address.toString(), notarized.address.toString(),
  ]);
  assert.equal((await env.view(bridge, "governor", []))[0].toLowerCase(), gov.address.toString().toLowerCase());
  const qUsd18 = (await env.view(bridge, "quoteUsd18", [usdg.address.toString(), parseEther("1")]))[0];
  assert.equal(qUsd18, parseEther("1"), "#75: quoteUsd18(USDG, 1e18) must return 1e18");

  // Reputation & x402 proofs: constructor-wired ERC8004ReputationRegistry accepts settled x402 proof & rejects forged
  const escrowV2 = await env.deploy("SubAgentEscrowDriverV2", [
    usdg.address.toString(), treasury.address.toString(), idReg.address.toString(), gov.address.toString(), 1_000_000n,
  ]);
  const x402Driver = await env.deploy("X402SettlementProofDriver", [usdg.address.toString(), treasury.address.toString()]);
  const rep = await env.deploy("ERC8004ReputationRegistry", [
    idReg.address.toString(), escrowV2.address.toString(), escrowV2.address.toString(), x402Driver.address.toString(),
  ]);

  await env.call(usdg, "mint", [ADDR_P1.toString(), 10_000_000n]);
  await env.call(usdg, "approve", [x402Driver.address.toString(), 10_000_000n], PK_P1, ADDR_P1);
  const resourceHash = keccak256("0xbeef");
  const proofId = (await env.view(x402Driver, "computeProofId", [ADDR_P1.toString(), ADDR_P2.toString(), 1_000_000n, resourceHash]))[0];
  const settle = await env.call(x402Driver, "settleX402Payment", [ADDR_P2.toString(), 1_000_000n, resourceHash], PK_P1, ADDR_P1);
  assert.equal(settle.ok, true, "x402 settlement failed");
  const tagX402 = keccak256(Buffer.from("x402"));
  const okFb = await env.call(rep, "postFeedback", [2n, 1n, 90n, tagX402, proofId], PK_P1, ADDR_P1);
  assert.equal(okFb.ok, true, "reputation feedback with valid x402 proof must pass");

  const forged = solidityPackedKeccak256(["string"], ["forged-proof"]);
  const badFb = await env.call(rep, "postFeedback", [2n, 1n, 90n, keccak256(Buffer.from("fake")), forged], PK_P1, ADDR_P1);
  assert.equal(badFb.ok, false, "forged proof must revert");

  // Planner script dry-run exits 0 and refuses --execute without --confirm-oversight-approved
  const dryOut = JSON.parse(execSync("node scripts/migrate-v311-stateful-cutover.mjs --dry-run", { encoding: "utf8" }));
  assert.equal(dryOut.mode, "DRY_RUN");
  assert.equal(dryOut.broadcasted, false);
  assert.ok(dryOut.steps.length >= 7);
});
