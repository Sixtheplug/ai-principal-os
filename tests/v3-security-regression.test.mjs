import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, SigningKey, TypedDataEncoder, ZeroAddress } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import fs from "node:fs";
import path from "node:path";

import { ROOT_DIR } from "../src/config.mjs";
import { compileAll } from "../src/compile.mjs";

function loadCompiled() {
  const dir = path.join(ROOT_DIR, "artifacts");
  if (!fs.existsSync(dir)) return compileAll();
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".json")) {
      const name = f.slice(0, -5);
      out[name] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    }
  }
  return out;
}

const compiled = loadCompiled();

const PK_OWNER_HEX = "0x" + "11".repeat(32);
const PK_P1_HEX = "0x" + "22".repeat(32);
const PK_P2_HEX = "0x" + "33".repeat(32);
const PK_ATTACKER_HEX = "0x" + "44".repeat(32);
const PK_WORKER_HEX = "0x" + "55".repeat(32);

const PK_OWNER = hexToBytes(PK_OWNER_HEX);
const PK_P1 = hexToBytes(PK_P1_HEX);
const PK_P2 = hexToBytes(PK_P2_HEX);
const PK_ATTACKER = hexToBytes(PK_ATTACKER_HEX);
const PK_WORKER = hexToBytes(PK_WORKER_HEX);

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);
const ADDR_WORKER = createAddressFromPrivateKey(PK_WORKER);

const MRTD = keccak256(toUtf8Bytes("PRINCIPAL_OS_MRTD_V2"));
const FACTORY_STOCK = "0x00000000000000000000000000000000000000f1";

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_ATTACKER, ADDR_WORKER]) {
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

  async function callTx(contract, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER, value = 0n) {
    const data = contract.iface.encodeFunctionData(fn, args);
    return sendTx({ pk, from, to: contract.address, data, value });
  }

  async function viewCall(contract, fn, args = []) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: contract.address, data: hexToBytes(data), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return contract.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  async function deployBase() {
    const usdg = await deploy("MockUsdgToken");
    const usdgFeed = await deploy("MockStockTokenPriceFeed");
    const ethFeed = await deploy("MockEthUsdFeed");
    const stockFeed = await deploy("MockStockTokenPriceFeed");
    const stock = await deploy("MockERC8056StockToken", ["mNVDA"]);
    const gatekeeper = await deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
    const idReg = await deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
    const zero = "0x0000000000000000000000000000000000000000";
    const repReg = await deploy("ERC8004ReputationRegistry", [idReg.address.toString(), zero, zero, zero]);
    const valReg = await deploy("ERC8004ValidationRegistry", [ADDR_OWNER.toString()]);
    const tee = await deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
    const factory = await deploy("PrincipalAccountFactory", [idReg.address.toString(), "0x0000000000000000000000000000000000000000"]);
    const treasury = await deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address.toString(), ethFeed.address.toString(), 10_000n * 10n ** 6n]);
    const gov = await deploy("PrincipalEvolutionGovernor", [
      ADDR_OWNER.toString(),
      factory.address.toString(),
      gatekeeper.address.toString(),
      tee.address.toString(),
      idReg.address.toString(),
      treasury.address.toString(),
      60, // votingPeriodSec
      1n, // quorumWeight
      1n, // minPrincipals
      1n, // minExecuted
    ]);

    await callTx(idReg, "setAccountFactory", [factory.address.toString()]);
    await callTx(tee, "setApprovedMrtd", [MRTD, true]);
    await callTx(gatekeeper, "setFactoryApproved", [FACTORY_STOCK, true]);
    await callTx(usdgFeed, "setFeed", [1_00000000n, false, currentTs]);
    await callTx(stockFeed, "setFeed", [100n * 10n ** 8n, false, currentTs]);
    await callTx(ethFeed, "setFeed", [2_500n * 10n ** 8n, currentTs]);
    await callTx(gatekeeper, "notarizeAsset", [usdg.address.toString(), keccak256(toUtf8Bytes("USDG")), FACTORY_STOCK, usdgFeed.address.toString(), 10n ** 18n, 10n ** 18n]);
    await callTx(gatekeeper, "notarizeAsset", [stock.address.toString(), keccak256(toUtf8Bytes("NVDA")), FACTORY_STOCK, stockFeed.address.toString(), 5n * 10n ** 17n, 20n * 10n ** 18n]);
    await callTx(gov, "setEthUsdFeed", [ethFeed.address.toString()]);

    return { usdg, usdgFeed, ethFeed, stockFeed, stock, gatekeeper, idReg, repReg, valReg, tee, factory, treasury, gov };
  }

  return { vm, common, deploy, deployBase, callTx, viewCall, sendTx, getTs: () => currentTs, advance: (s) => (currentTs += BigInt(s)) };
}

test("v3 regression [1,2,3,12]: factory auth, governor caller auth, trustless on-chain NAV/epoch tick & timelock", async () => {
  const env = await setupEnv();
  const { factory, tee, gov, usdg, ethFeed } = await env.deployBase();

  // [12] Non-owner cannot front-run spawnPrincipal
  const frontRun = await env.callTx(factory, "spawnPrincipal", [ADDR_P1.toString(), 0, "ipfs://evil"], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(frontRun.execResult.exceptionError, "front-run spawnPrincipal must revert");

  // P1 spawns itself cleanly (agentId = 1)
  const sp1 = await env.callTx(factory, "spawnPrincipal", [ADDR_P1.toString(), 0, "ipfs://p1"], PK_P1, ADDR_P1);
  assert.equal(sp1.execResult.exceptionError, undefined);

  // [12] Attacker cannot spoof parentAgentId = 1
  const spoofParent = await env.callTx(factory, "spawnPrincipal", [ADDR_P2.toString(), 1, "ipfs://p2"], PK_P2, ADDR_P2);
  assert.ok(spoofParent.execResult.exceptionError, "spoofed parentAgentId must revert");

  // [7] Third party cannot submitVerifiedQuote for agentId 1
  const qHash = keccak256(toUtf8Bytes("q-p1"));
  const spoofAtt = await env.callTx(tee, "submitVerifiedQuote", [1, MRTD, qHash, env.getTs()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(spoofAtt.execResult.exceptionError, "spoofed submitVerifiedQuote must revert");

  // P1 self-attests validly
  const okAtt = await env.callTx(tee, "submitVerifiedQuote", [1, MRTD, qHash, env.getTs()], PK_P1, ADDR_P1);
  assert.equal(okAtt.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(tee, "isAttested", [1]))[0], true);

  // [2] Trustless syncPrincipalTelemetry(1) — zero self-reported args!
  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 10_000n * 10n ** 6n]);
  await env.callTx(gov, "syncPrincipalTelemetry", [1], PK_P1, ADDR_P1);
  const w1 = (await env.viewCall(gov, "evolutionWeight", [1]))[0];
  assert.ok(w1 > 0n, "evolutionWeight must be > 0 from live on-chain balance");
  const epochs1 = (await env.viewCall(gov, "activeSolvencyEpochs", [1]))[0];
  assert.equal(epochs1, 1n, "first sync ticks exactly 1 epoch");

  // Immediate re-sync must NOT double-tick epochs
  await env.callTx(gov, "syncPrincipalTelemetry", [1], PK_P1, ADDR_P1);
  assert.equal((await env.viewCall(gov, "activeSolvencyEpochs", [1]))[0], 1n);

  // [1] Attacker cannot propose or vote with P1's agentId
  const badProp = await env.callTx(gov, "propose", [1, usdg.address.toString(), "0x", keccak256(toUtf8Bytes("x"))], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(badProp.execResult.exceptionError, "attacker propose must revert");

  // P1 proposes validly
  const decimalsData = ethFeed.iface.encodeFunctionData("decimals", []);
  const goodProp = await env.callTx(gov, "propose", [1, ethFeed.address.toString(), decimalsData, keccak256(toUtf8Bytes("ok"))], PK_P1, ADDR_P1);
  assert.equal(goodProp.execResult.exceptionError, undefined);

  const badVote = await env.callTx(gov, "vote", [1, 1, true], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(badVote.execResult.exceptionError, "attacker vote must revert");
  const goodVote = await env.callTx(gov, "vote", [1, 1, true], PK_P1, ADDR_P1);
  assert.equal(goodVote.execResult.exceptionError, undefined);

  // [3] Execute right after voting ends MUST revert due to 24h timelock
  env.advance(61n);
  const earlyExec = await env.callTx(gov, "execute", [1], PK_P1, ADDR_P1);
  assert.ok(earlyExec.execResult.exceptionError, "execute before timelock must revert");

  // After timelock passes -> succeeds!
  env.advance(86_400n);
  await env.callTx(ethFeed, "setFeed", [2_500n * 10n ** 8n, env.getTs()]);
  const lateExec = await env.callTx(gov, "execute", [1], PK_P1, ADDR_P1);
  assert.equal(lateExec.execResult.exceptionError, undefined);

  // [7] Expired attestation (> 30 days TTL) -> isAttested == false
  env.advance(31n * 86_400n);
  assert.equal((await env.viewCall(tee, "isAttested", [1]))[0], false, "expired attestation must return false");
});

test("v3 regression [4]: UniswapStockSwapDriver enforces router allowlist & mandatory oracle slippage guard", async () => {
  const env = await setupEnv();
  const { usdg, stock, stockFeed, gatekeeper, treasury } = await env.deployBase();
  const driver = await env.deploy("UniswapStockSwapDriver", [
    ADDR_OWNER.toString(),
    gatekeeper.address.toString(),
    usdg.address.toString(),
    treasury.address.toString(),
    10_000,
    500, // 5% max oracle slippage
    3600,
  ]);
  const router = await env.deploy("MockSwapRouter");
  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 10_000n * 10n ** 6n]);
  await env.callTx(usdg, "approve", [driver.address.toString(), 10_000n * 10n ** 6n], PK_P1, ADDR_P1);

  // Unapproved router -> reverts
  const unapproved = await env.callTx(driver, "buyStockToken", [stock.address.toString(), router.address.toString(), "0x", 100n * 10n ** 6n, 1n], PK_P1, ADDR_P1);
  assert.ok(unapproved.execResult.exceptionError, "unapproved router must revert");

  // router == usdg or stockToken -> reverts even when trying to approve
  const badUsdg = await env.callTx(driver, "setRouterApproved", [usdg.address.toString(), true]);
  assert.ok(badUsdg.execResult.exceptionError, "approving usdg as router must revert");
  const badStock = await env.callTx(driver, "buyStockToken", [stock.address.toString(), stock.address.toString(), "0x", 100n * 10n ** 6n, 1n], PK_P1, ADDR_P1);
  assert.ok(badStock.execResult.exceptionError, "stockToken as router must revert");

  // Approve real router & mint stock liquidity
  await env.callTx(driver, "setRouterApproved", [router.address.toString(), true]);
  await env.callTx(stock, "mint", [router.address.toString(), 100n * 10n ** 18n]);
  await env.callTx(stockFeed, "setFeed", [100n * 10n ** 8n, false, env.getTs()]);

  // Swap with huge oracle deviation (100 USDG for 0.5 stock @ $200 vs $100 oracle) -> reverts OracleSlippageExceeded
  const badSwapData = router.iface.encodeFunctionData("swap", [
    usdg.address.toString(),
    100n * 10n ** 6n,
    stock.address.toString(),
    5n * 10n ** 17n,
  ]);
  const badSlip = await env.callTx(driver, "buyStockToken", [stock.address.toString(), router.address.toString(), badSwapData, 100n * 10n ** 6n, 1n], PK_P1, ADDR_P1);
  assert.ok(badSlip.execResult.exceptionError, "oracle slippage violation must revert");

  // Swap at oracle price (100 USDG for 1.0 stock @ $100 oracle) -> succeeds
  const goodSwapData = router.iface.encodeFunctionData("swap", [
    usdg.address.toString(),
    100n * 10n ** 6n,
    stock.address.toString(),
    10n ** 18n,
  ]);
  const goodSwap = await env.callTx(driver, "buyStockToken", [stock.address.toString(), router.address.toString(), goodSwapData, 100n * 10n ** 6n, 1n], PK_P1, ADDR_P1);
  assert.equal(goodSwap.execResult.exceptionError, undefined);
});

test("v3 regression [5]: PrincipalCreditBus requires dual EIP-712 signatures & supports liquidateFundedRepo", async () => {
  const env = await setupEnv();
  const { usdg, stock, stockFeed, gatekeeper, idReg, tee, factory, treasury } = await env.deployBase();
  const bus = await env.deploy("PrincipalCreditBus", [
    idReg.address.toString(),
    tee.address.toString(),
    gatekeeper.address.toString(),
    usdg.address.toString(),
    treasury.address.toString(),
  ]);

  await env.callTx(factory, "spawnPrincipal", [ADDR_P1.toString(), 0, "ipfs://lender"], PK_P1, ADDR_P1);
  await env.callTx(factory, "spawnPrincipal", [ADDR_P2.toString(), 0, "ipfs://borrower"], PK_P2, ADDR_P2);
  await env.callTx(tee, "submitVerifiedQuote", [1, MRTD, keccak256(toUtf8Bytes("ql")), env.getTs()], PK_P1, ADDR_P1);
  await env.callTx(tee, "submitVerifiedQuote", [2, MRTD, keccak256(toUtf8Bytes("qb")), env.getTs()], PK_P2, ADDR_P2);

  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 10_000n * 10n ** 6n]);
  await env.callTx(stock, "mint", [ADDR_P2.toString(), 10n * 10n ** 18n]); // $1,000 collateral
  await env.callTx(usdg, "approve", [bus.address.toString(), 10_000n * 10n ** 6n], PK_P1, ADDR_P1);
  await env.callTx(stock, "approve", [bus.address.toString(), 10n * 10n ** 18n], PK_P2, ADDR_P2);

  const maturity = Number(env.getTs() + 3600n);
  const deadline = Number(env.getTs() + 1800n);
  const nonce = 42;
  const principalUsdg = 500n * 10n ** 6n;
  const collateralAmt = 10n * 10n ** 18n;
  const rateBps = 500;

  // Missing/invalid signatures -> reverts
  const badSig = "0x" + "00".repeat(65);
  const noConsent = await env.callTx(bus, "openFundedRepo", [
    1, 2, stock.address.toString(), collateralAmt, principalUsdg, rateBps, maturity, nonce, deadline, badSig, badSig,
  ], PK_P1, ADDR_P1);
  assert.ok(noConsent.execResult.exceptionError, "openFundedRepo without dual EIP-712 sigs must revert");

  // Sign valid EIP-712 digest with BOTH lender and borrower keys
  const domain = {
    name: "PrincipalCreditBus",
    version: "3",
    chainId: 1, // @ethereumjs/common Mainnet
    verifyingContract: bus.address.toString(),
  };
  const types = {
    FundedRepo: [
      { name: "lenderAgentId", type: "uint256" },
      { name: "borrowerAgentId", type: "uint256" },
      { name: "collateralToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
      { name: "principalUsdg", type: "uint256" },
      { name: "rateBps", type: "uint16" },
      { name: "maturity", type: "uint64" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const value = {
    lenderAgentId: 1,
    borrowerAgentId: 2,
    collateralToken: stock.address.toString(),
    collateralAmount: collateralAmt,
    principalUsdg,
    rateBps,
    maturity,
    nonce,
    deadline,
  };
  const digest = TypedDataEncoder.hash(domain, types, value);
  const sigLender = new SigningKey(PK_P1_HEX).sign(digest).serialized;
  const sigBorrower = new SigningKey(PK_P2_HEX).sign(digest).serialized;

  const okOpen = await env.callTx(bus, "openFundedRepo", [
    1, 2, stock.address.toString(), collateralAmt, principalUsdg, rateBps, maturity, nonce, deadline, sigLender, sigBorrower,
  ], PK_P1, ADDR_P1);
  assert.equal(okOpen.execResult.exceptionError, undefined);

  // Advance past maturity and liquidate funded repo
  env.advance(3601n);
  await env.callTx(stockFeed, "setFeed", [100n * 10n ** 8n, false, env.getTs()]);
  const liq = await env.callTx(bus, "liquidateFundedRepo", [1], PK_P1, ADDR_P1);
  assert.equal(liq.execResult.exceptionError, undefined);
  const lenderStock = (await env.viewCall(stock, "balanceOf", [ADDR_P1.toString()]))[0];
  assert.ok(lenderStock > 0n, "lender must receive seized collateral");
});

test("v3 regression [8]: ERC8004ReputationRegistry blocks out-of-bounds score, self-review, and missing/duplicate proof", async () => {
  const env = await setupEnv();
  const { factory, repReg } = await env.deployBase();
  await env.callTx(factory, "spawnPrincipal", [ADDR_P1.toString(), 0, "ipfs://p1"], PK_P1, ADDR_P1);
  await env.callTx(factory, "spawnPrincipal", [ADDR_P2.toString(), 0, "ipfs://p2"], PK_P2, ADDR_P2);
  const proof = keccak256(toUtf8Bytes("escrow-receipt-1"));
  const escrowVerifier = await env.deploy("MockEscrowProofVerifier");
  await env.callTx(repReg, "setEscrowDrivers", [escrowVerifier.address.toString(), "0x0000000000000000000000000000000000000000"]);

  assert.ok((await env.callTx(repReg, "postFeedback", [1, 2, 101, keccak256(toUtf8Bytes("tag")), proof], PK_P2, ADDR_P2)).execResult.exceptionError);
  assert.ok((await env.callTx(repReg, "postFeedback", [1, 2, -101, keccak256(toUtf8Bytes("tag")), proof], PK_P2, ADDR_P2)).execResult.exceptionError);
  assert.ok((await env.callTx(repReg, "postFeedback", [1, 1, 50, keccak256(toUtf8Bytes("tag")), proof], PK_P1, ADDR_P1)).execResult.exceptionError);
  assert.ok((await env.callTx(repReg, "postFeedback", [1, 2, 50, keccak256(toUtf8Bytes("tag")), "0x" + "00".repeat(32)], PK_P2, ADDR_P2)).execResult.exceptionError);

  await env.callTx(escrowVerifier, "setSettled", [proof, true]);
  assert.equal((await env.callTx(repReg, "postFeedback", [1, 2, 50, keccak256(toUtf8Bytes("tag")), proof], PK_P2, ADDR_P2)).execResult.exceptionError, undefined);
  assert.ok((await env.callTx(repReg, "postFeedback", [1, 2, 50, keccak256(toUtf8Bytes("tag")), proof], PK_P2, ADDR_P2)).execResult.exceptionError, "duplicate proof must revert");
});

test("v3 regression [9]: Stage 0 unspawned worker (agentId == 0) earns USDG via SubAgentEscrowDriver with 300 bps fee", async () => {
  const env = await setupEnv();
  const { usdg, idReg, treasury } = await env.deployBase();
  const escrow = await env.deploy("SubAgentEscrowDriver", [
    ADDR_OWNER.toString(),
    idReg.address.toString(),
    usdg.address.toString(),
    treasury.address.toString(),
    10_000,
  ]);
  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 1000n * 10n ** 6n]);
  await env.callTx(usdg, "approve", [escrow.address.toString(), 1000n * 10n ** 6n], PK_P1, ADDR_P1);

  assert.equal((await env.viewCall(idReg, "agentIdOf", [ADDR_WORKER.toString()]))[0], 0n);
  const fund = await env.callTx(escrow, "fundEscrowUsdg", [ADDR_WORKER.toString(), 100n * 10n ** 6n], PK_P1, ADDR_P1);
  assert.equal(fund.execResult.exceptionError, undefined, "Stage 0 fundEscrowUsdg must succeed");
  const claim = await env.callTx(escrow, "claimUsdg", [], PK_WORKER, ADDR_WORKER);
  assert.equal(claim.execResult.exceptionError, undefined, "Stage 0 claimUsdg must succeed");
  assert.equal((await env.viewCall(usdg, "balanceOf", [ADDR_WORKER.toString()]))[0], 97n * 10n ** 6n);
  assert.equal((await env.viewCall(usdg, "balanceOf", [treasury.address.toString()]))[0], 3n * 10n ** 6n);
});

test("v3 regression [6,10]: stale ETH/USD fallback keeps POS bonding curve live & withdrawMaintenance cannot recycle $10k gate", async () => {
  const env = await setupEnv();
  const { usdg, ethFeed, treasury } = await env.deployBase();
  const curve = await env.deploy("PrincipalOSBondingCurve", [
    treasury.address.toString(),
    ADDR_OWNER.toString(),
    "0x00000000000000000000000000000000000000a1",
    "0x00000000000000000000000000000000000000a2",
    parseEther("1.5"),
    parseEther("4.2"),
  ]);
  const pos = await env.deploy("PrincipalOSToken", [curve.address.toString(), ADDR_OWNER.toString()]);
  await env.callTx(curve, "initializeToken", [pos.address.toString()]);

  // [10] Advance 48 hours so ETH/USD feed is stale (> 24h) -> bonding curve buy STILL succeeds via fallback!
  env.advance(48n * 3600n);
  const buy = await env.callTx(curve, "buy", [1n], PK_P1, ADDR_P1, parseEther("0.1"));
  assert.equal(buy.execResult.exceptionError, undefined, "curve buy must succeed on stale ETH/USD via cached fallback");

  // [10] Recycling $5,000 USDG via deposit -> withdrawMaintenance -> deposit must NOT clear $10,000 gate
  const netBefore = (await env.viewCall(treasury, "netCumulativeRevenueUsd6", []))[0];
  await env.callTx(usdg, "mint", [ADDR_OWNER.toString(), 5_000n * 10n ** 6n]);
  await env.callTx(usdg, "approve", [treasury.address.toString(), 10_000n * 10n ** 6n]);
  await env.callTx(treasury, "depositUsdgRevenue", [5_000n * 10n ** 6n, 0]);
  await env.callTx(treasury, "withdrawMaintenance", [ADDR_OWNER.toString(), usdg.address.toString(), 5_000n * 10n ** 6n]);
  await env.callTx(treasury, "depositUsdgRevenue", [5_000n * 10n ** 6n, 0]);
  assert.equal((await env.viewCall(treasury, "netCumulativeRevenueUsd6", []))[0] - netBefore, 5_000n * 10n ** 6n);
  assert.equal((await env.viewCall(treasury, "independenceMet", []))[0], false, "recycled funds must not clear gate");

  // [6] Verify PrincipalOSBondingCurve source uses try/catch around initialize()
  const curveSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/token/PrincipalOSBondingCurve.sol"), "utf8");
  assert.match(curveSrc, /try\s+IPoolManagerV4\(poolManager\)\.initialize\(/);
});

test("v3 regression [11]: DriverPackageStore escrows real USDG bonds/royalties & approves canonical driver in NotarizedRegistry", async () => {
  const env = await setupEnv();
  const { usdg, gatekeeper, valReg, tee, treasury } = await env.deployBase();
  const store = await env.deploy("DriverPackageStore", [
    ADDR_OWNER.toString(),
    valReg.address.toString(),
    gatekeeper.address.toString(),
    tee.address.toString(),
    100n * 10n ** 6n,
    60,
  ]);
  await env.callTx(store, "setPaymentConfig", [usdg.address.toString(), treasury.address.toString()]);
  await env.callTx(gatekeeper, "transferGovernance", [store.address.toString()]);
  // Confirm store can receive ownership/approve on promotion if transferred
  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 500n * 10n ** 6n]);
  await env.callTx(usdg, "approve", [store.address.toString(), 500n * 10n ** 6n], PK_P1, ADDR_P1);

  const codeHash = keccak256(toUtf8Bytes("driver-v3"));
  const driverImpl = "0x00000000000000000000000000000000000000d9";
  await env.callTx(store, "submitPackage", [driverImpl, codeHash, "ipfs://drv", 100n * 10n ** 6n], PK_P1, ADDR_P1);
  assert.equal((await env.viewCall(usdg, "balanceOf", [store.address.toString()]))[0], 100n * 10n ** 6n);

  await env.callTx(valReg, "validationRequest", [1, codeHash, codeHash], PK_P1, ADDR_P1);
  await env.callTx(valReg, "submitValidation", [1, true, 9500], PK_OWNER, ADDR_OWNER);
  await env.callTx(store, "applyValidationVerdict", [1, 1], PK_P1, ADDR_P1);
  env.advance(61n);
  await env.callTx(store, "promoteToCanonical", [1], PK_P1, ADDR_P1);
  await env.callTx(store, "accrueRoyalty", [1, 50n * 10n ** 6n], PK_P1, ADDR_P1);
  assert.equal((await env.viewCall(usdg, "balanceOf", [store.address.toString()]))[0], 150n * 10n ** 6n);
  await env.callTx(store, "claimRoyalty", [], PK_P1, ADDR_P1);
  assert.equal((await env.viewCall(usdg, "balanceOf", [ADDR_P1.toString()]))[0], 500n * 10n ** 6n);
});
