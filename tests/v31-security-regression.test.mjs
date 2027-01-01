import test from "node:test";
import assert from "node:assert/strict";
import { AbiCoder, Interface, parseEther, keccak256, toUtf8Bytes, SigningKey, TypedDataEncoder } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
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
const PK_RECIPIENT_HEX = "0x" + "66".repeat(32);

const PK_OWNER = hexToBytes(PK_OWNER_HEX);
const PK_P1 = hexToBytes(PK_P1_HEX);
const PK_P2 = hexToBytes(PK_P2_HEX);
const PK_ATTACKER = hexToBytes(PK_ATTACKER_HEX);
const PK_WORKER = hexToBytes(PK_WORKER_HEX);
const PK_RECIPIENT = hexToBytes(PK_RECIPIENT_HEX);

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);
const ADDR_WORKER = createAddressFromPrivateKey(PK_WORKER);
const ADDR_RECIPIENT = createAddressFromPrivateKey(PK_RECIPIENT);

const MRTD = keccak256(toUtf8Bytes("PRINCIPAL_OS_MRTD_V2"));
const FACTORY_STOCK = "0x00000000000000000000000000000000000000f1";

function errorSelector(sig) {
  return keccak256(toUtf8Bytes(sig)).slice(0, 10);
}

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_ATTACKER, ADDR_WORKER, ADDR_RECIPIENT]) {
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
    assert.ok(art, `Missing compiled artifact: ${name}`);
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

  function advanceTime(sec) {
    currentTs += BigInt(sec);
  }

  function nowTs() {
    return currentTs;
  }

  async function deployBase() {
    const usdg = await deploy("MockUsdgToken");
    const usdgFeed = await deploy("MockStockTokenPriceFeed");
    const ethFeed = await deploy("MockEthUsdFeed");
    const stockFeed = await deploy("MockStockTokenPriceFeed");
    const stock = await deploy("MockERC8056StockToken", ["mNVDA"]);
    const weth = await deploy("MockWETH");
    const gatekeeper = await deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
    const idReg = await deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
    const zero = "0x0000000000000000000000000000000000000000";
    const repReg = await deploy("ERC8004ReputationRegistry", [idReg.address.toString(), zero, zero, zero]);
    const valReg = await deploy("ERC8004ValidationRegistry", [ADDR_OWNER.toString()]);
    const tee = await deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
    const factory = await deploy("PrincipalAccountFactory", [idReg.address.toString(), "0x0000000000000000000000000000000000000000"]);
    const treasury = await deploy("OSTreasuryRouter", [
      ADDR_OWNER.toString(),
      usdg.address.toString(),
      ethFeed.address.toString(),
      10_000n * 10n ** 6n,
    ]);
    const gov = await deploy("PrincipalEvolutionGovernor", [
      ADDR_OWNER.toString(),
      factory.address.toString(),
      gatekeeper.address.toString(),
      tee.address.toString(),
      idReg.address.toString(),
      treasury.address.toString(),
      60,
      1n,
      1n,
      1n,
    ]);

    await callTx(idReg, "setAccountFactory", [factory.address.toString()]);
    await callTx(tee, "setApprovedMrtd", [MRTD, true]);
    await callTx(gatekeeper, "setFactoryApproved", [FACTORY_STOCK, true]);
    await callTx(usdgFeed, "setFeed", [1_00000000n, false, currentTs]);
    await callTx(ethFeed, "setFeed", [2_000_00000000n, currentTs]);
    await callTx(stockFeed, "setFeed", [100_00000000n, false, currentTs]);
    await callTx(gatekeeper, "notarizeAsset", [usdg.address.toString(), keccak256(toUtf8Bytes("USDG")), FACTORY_STOCK, usdgFeed.address.toString(), 10n ** 18n, 10n ** 18n]);
    await callTx(gatekeeper, "notarizeAsset", [weth.address.toString(), keccak256(toUtf8Bytes("WETH")), FACTORY_STOCK, ethFeed.address.toString(), 10n ** 18n, 10n ** 18n]);
    await callTx(gatekeeper, "notarizeAsset", [stock.address.toString(), keccak256(toUtf8Bytes("mNVDA")), FACTORY_STOCK, stockFeed.address.toString(), 5n * 10n ** 17n, 2n * 10n ** 18n]);

    return { usdg, usdgFeed, ethFeed, stockFeed, stock, weth, gatekeeper, idReg, repReg, valReg, tee, factory, treasury, gov };
  }

  return { vm, deploy, callTx, viewCall, advanceTime, nowTs, deployBase };
}

test("v3.1 [1]: PrincipalOSBondingCurve reverts ManipulatedPoolPrice on tampered v4 pool & succeeds when uninitialized", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const poolMgr = await env.deploy("MockPoolManagerV4");

  const curveBad = await env.deploy("PrincipalOSBondingCurve", [
    base.treasury.address.toString(),
    base.gov.address.toString(),
    poolMgr.address.toString(),
    base.gov.address.toString(),
    parseEther("1.5"),
    parseEther("1"),
  ]);
  const posBad = await env.deploy("PrincipalOSToken", [curveBad.address.toString(), base.gov.address.toString()]);
  await env.callTx(curveBad, "initializeToken", [posBad.address.toString()]);

  // Pre-initialize the exact PoolKeyV4 with a wildly manipulated sqrtPriceX96
  const abiCoder = AbiCoder.defaultAbiCoder();
  const poolIdBad = keccak256(
    abiCoder.encode(
      ["address", "address", "uint24", "int24", "address"],
      ["0x0000000000000000000000000000000000000000", posBad.address.toString(), 30_000, 60, "0x0000000000000000000000000000000000000000"]
    )
  );
  await env.callTx(poolMgr, "presetPoolPrice", [poolIdBad, 12345n]);

  // Buying past graduationThreshold must revert ManipulatedPoolPrice
  env.advanceTime(120);
  const badBuy = await env.callTx(curveBad, "buy", [0n], PK_P1, ADDR_P1, parseEther("2"));
  assert.ok(badBuy.execResult.exceptionError, "Expected ManipulatedPoolPrice revert");
  const badHex = bytesToHex(badBuy.execResult.returnValue);
  assert.ok(badHex.startsWith(errorSelector("ManipulatedPoolPrice(uint160,uint160)")), `Unexpected revert: ${badHex}`);

  // Fresh uninitialized pool succeeds cleanly
  const curveGood = await env.deploy("PrincipalOSBondingCurve", [
    base.treasury.address.toString(),
    base.gov.address.toString(),
    poolMgr.address.toString(),
    base.gov.address.toString(),
    parseEther("1.5"),
    parseEther("1"),
  ]);
  const posGood = await env.deploy("PrincipalOSToken", [curveGood.address.toString(), base.gov.address.toString()]);
  await env.callTx(curveGood, "initializeToken", [posGood.address.toString()]);
  const goodBuy = await env.callTx(curveGood, "buy", [0n], PK_P1, ADDR_P1, parseEther("2"));
  assert.equal(goodBuy.execResult.exceptionError, undefined, "Fresh graduation should succeed");
  const [graduated] = await env.viewCall(curveGood, "graduated");
  assert.equal(graduated, true);
});

test("v3.1 [2]: TEEAttestationValidator enforces DCAP verifier & ERC8004ReputationRegistry enforces settled escrow proof", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const dcap = await env.deploy("MockDcapVerifier");
  const escrowVerifier = await env.deploy("MockEscrowProofVerifier");

  // Spawn P1 and P2
  await env.callTx(base.factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://p1"], PK_P1, ADDR_P1);
  await env.callTx(base.factory, "spawnPrincipal", [ADDR_P2.toString(), 0n, "ipfs://p2"], PK_P2, ADDR_P2);

  // Enable DCAP verifier & disable commodity mode
  await env.callTx(base.tee, "setDcapVerifier", [dcap.address.toString()]);
  await env.callTx(base.tee, "setCommodityModeEnabled", [false]);

  const q1 = keccak256(toUtf8Bytes("dcap-quote-1"));
  const q2 = keccak256(toUtf8Bytes("dcap-quote-2"));

  // Legacy commodity submitVerifiedQuote must revert when commodity mode disabled & dcapVerifier set
  const legacyRes = await env.callTx(base.tee, "submitVerifiedQuote", [1n, MRTD, q1, env.nowTs()], PK_P1, ADDR_P1);
  assert.ok(legacyRes.execResult.exceptionError, "Legacy quote should revert when commodity mode disabled");
  assert.ok(bytesToHex(legacyRes.execResult.returnValue).startsWith(errorSelector("CommodityModeDisabled()")));

  // Failing DCAP proof reverts InvalidDcapQuote
  await env.callTx(dcap, "setShouldPass", [false]);
  const badDcap = await env.callTx(base.tee, "submitDcapQuote", [1n, "0xdead", MRTD, q1, env.nowTs()], PK_P1, ADDR_P1);
  assert.ok(badDcap.execResult.exceptionError, "Invalid DCAP quote should revert");
  assert.ok(bytesToHex(badDcap.execResult.returnValue).startsWith(errorSelector("InvalidDcapQuote()")));

  // Passing DCAP proof succeeds and sets HARDWARE_DCAP mode
  await env.callTx(dcap, "setShouldPass", [true]);
  const goodDcap = await env.callTx(base.tee, "submitDcapQuote", [1n, "0xcafe", MRTD, q2, env.nowTs()], PK_P1, ADDR_P1);
  assert.equal(goodDcap.execResult.exceptionError, undefined, "Valid DCAP quote should pass");
  const [mode] = await env.viewCall(base.tee, "attestationMode", [1n]);
  assert.equal(mode, "HARDWARE_DCAP");

  // Reputation registry enforces settled escrow proof
  await env.callTx(base.repReg, "setEscrowDrivers", [escrowVerifier.address.toString(), "0x0000000000000000000000000000000000000000"]);
  const fakeProof = keccak256(toUtf8Bytes("fake-proof"));
  const realProof = keccak256(toUtf8Bytes("real-settled-proof"));

  const fakeFb = await env.callTx(base.repReg, "postFeedback", [1n, 2n, 50, keccak256(toUtf8Bytes("work")), fakeProof], PK_P2, ADDR_P2);
  assert.ok(fakeFb.execResult.exceptionError, "Fake settlement proof must revert");
  assert.ok(bytesToHex(fakeFb.execResult.returnValue).startsWith(errorSelector("UnverifiedSettlementProof(bytes32)")));

  await env.callTx(escrowVerifier, "setSettled", [realProof, true]);
  const realFb = await env.callTx(base.repReg, "postFeedback", [1n, 2n, 80, keccak256(toUtf8Bytes("work")), realProof], PK_P2, ADDR_P2);
  assert.equal(realFb.execResult.exceptionError, undefined, "Verified settlement proof should succeed");
  const [score] = await env.viewCall(base.repReg, "cumulativeScore", [1n]);
  assert.equal(score, 80n);
});

test("v3.1 [3]: PrincipalCreditBus.liquidateFundedRepo refunds exact excess collateral on over-collateralized default", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const credit = await env.deploy("PrincipalCreditBus", [
    base.idReg.address.toString(),
    base.tee.address.toString(),
    base.gatekeeper.address.toString(),
    base.usdg.address.toString(),
    base.treasury.address.toString(),
  ]);

  await env.callTx(base.factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://lender"], PK_P1, ADDR_P1);
  await env.callTx(base.factory, "spawnPrincipal", [ADDR_P2.toString(), 0n, "ipfs://borrower"], PK_P2, ADDR_P2);
  await env.callTx(base.tee, "submitVerifiedQuote", [1n, MRTD, keccak256(toUtf8Bytes("c1")), env.nowTs()], PK_P1, ADDR_P1);
  await env.callTx(base.tee, "submitVerifiedQuote", [2n, MRTD, keccak256(toUtf8Bytes("c2")), env.nowTs()], PK_P2, ADDR_P2);

  // Stock price = $100 -> 20 mNVDA = $2,000 collateral; loan = $1,000 principal + 5% interest ($50) = $1,050 debt
  const collateralUnits = 20n * 10n ** 18n;
  const principalUsdg6 = 1_000n * 10n ** 6n;
  await env.callTx(base.usdg, "mint", [ADDR_P1.toString(), 5_000n * 10n ** 6n]);
  await env.callTx(base.stock, "mint", [ADDR_P2.toString(), collateralUnits]);
  await env.callTx(base.usdg, "approve", [credit.address.toString(), principalUsdg6], PK_P1, ADDR_P1);
  await env.callTx(base.stock, "approve", [credit.address.toString(), collateralUnits], PK_P2, ADDR_P2);

  // Sign both lender & borrower EIP-712 consents
  const domain = {
    name: "PrincipalCreditBus",
    version: "3",
    chainId: 1,
    verifyingContract: credit.address.toString(),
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
  const maturity = env.nowTs() + 60n;
  const deadline = env.nowTs() + 3600n;
  const value = {
    lenderAgentId: 1n,
    borrowerAgentId: 2n,
    collateralToken: base.stock.address.toString(),
    collateralAmount: collateralUnits,
    principalUsdg: principalUsdg6,
    rateBps: 500,
    maturity,
    nonce: 1n,
    deadline,
  };
  const digest = TypedDataEncoder.hash(domain, types, value);
  const lenderSig = new SigningKey(PK_P1_HEX).sign(digest).serialized;
  const borrowerSig = new SigningKey(PK_P2_HEX).sign(digest).serialized;

  const openRes = await env.callTx(
    credit,
    "openFundedRepo",
    [1n, 2n, base.stock.address.toString(), collateralUnits, principalUsdg6, 500, maturity, 1n, deadline, lenderSig, borrowerSig],
    PK_P1,
    ADDR_P1
  );
  assert.equal(openRes.execResult.exceptionError, undefined, "openFundedRepo should succeed");

  // Expire loan maturity -> liquidate
  env.advanceTime(120);
  const liqRes = await env.callTx(credit, "liquidateFundedRepo", [1n], PK_ATTACKER, ADDR_ATTACKER);
  assert.equal(liqRes.execResult.exceptionError, undefined, "liquidateFundedRepo should succeed");

  // debt = $1,050, +5% bonus = $1,102.50 => seizeAmount = 11.025 mNVDA, borrowerRefund = 8.975 mNVDA
  const [borrowerBal] = await env.viewCall(base.stock, "balanceOf", [ADDR_P2.toString()]);
  const [treasuryBal] = await env.viewCall(base.stock, "balanceOf", [base.treasury.address.toString()]);
  const [lenderBal] = await env.viewCall(base.stock, "balanceOf", [ADDR_P1.toString()]);

  const expectedSeize = (collateralUnits * 1_102_500_000_000_000_000_000n) / 2_000_000_000_000_000_000_000n;
  const expectedRefund = collateralUnits - expectedSeize;
  assert.equal(borrowerBal, expectedRefund, "Borrower must receive exact excess collateral refund");
  assert.equal(borrowerBal + treasuryBal + lenderBal, collateralUnits, "All collateral must be conserved");
  assert.ok(treasuryBal > 0n, "Treasury must receive 300 bps fee on surplus above principal");
});

test("v3.1 [4]: PrincipalAccountFactory auto-clones PrincipalRiskKernel & releaseSubAgentOpEx enforces scopeHash", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const arbSys = await env.deploy("MockArbSys");
  const arbGas = await env.deploy("MockArbGasInfo");
  const seqFeed = await env.deploy("MockSequencerUptimeFeed");
  const lighter = await env.deploy("MockLighterDomain");
  const ds = await env.deploy("MockDataStreamsVerifier");

  const riskParams = [300, 2000, 500, 25, parseEther("10"), 0n, parseEther("1000"), 60, 3600, 10];
  const kernelImpl = await env.deploy("PrincipalRiskKernel", [
    ADDR_OWNER.toString(),
    ADDR_OWNER.toString(),
    ADDR_OWNER.toString(),
    arbSys.address.toString(),
    arbGas.address.toString(),
    seqFeed.address.toString(),
    lighter.address.toString(),
    ds.address.toString(),
    60n,
    parseEther("1000"),
    riskParams,
  ]);
  await env.callTx(base.factory, "setKernelImplementation", [kernelImpl.address.toString()]);

  const spawnRes = await env.callTx(base.factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://p1"], PK_P1, ADDR_P1);
  assert.equal(spawnRes.execResult.exceptionError, undefined, "spawnPrincipal with kernel clone should succeed");

  const [kernelAddr] = await env.viewCall(base.factory, "principalKernelOf", [1n]);
  assert.notEqual(kernelAddr.toLowerCase(), ADDR_P1.toString().toLowerCase(), "Should deploy dedicated clone");
  const cloneKernel = {
    address: createAddressFromString(kernelAddr),
    iface: kernelImpl.iface,
  };
  const [sov] = await env.viewCall(cloneKernel, "sovereign");
  assert.equal(sov.toLowerCase(), ADDR_P1.toString().toLowerCase(), "Clone sovereign must be P1");

  // Fund clone directly with USDG & gas runway (MANDATE-00 v3.2 clone default minGasRunwayWei = 1e14 wei)
  await env.callTx(base.usdg, "mint", [kernelAddr, 100n * 10n ** 6n]);
  const cloneAcct = await env.vm.stateManager.getAccount(createAddressFromString(kernelAddr));
  cloneAcct.balance += parseEther("0.001");
  await env.vm.stateManager.putAccount(createAddressFromString(kernelAddr), cloneAcct);
  const abiCoder = AbiCoder.defaultAbiCoder();
  const allowedScope = keccak256(abiCoder.encode(["address", "address"], [base.usdg.address.toString(), ADDR_WORKER.toString()]));
  const gRes = await env.callTx(
    cloneKernel,
    "grantSubAgentSessionScoped",
    [ADDR_P2.toString(), env.nowTs() + 3600n, parseEther("500"), allowedScope, base.usdg.address.toString(), ADDR_WORKER.toString()],
    PK_P1,
    ADDR_P1
  );
  assert.equal(gRes.execResult.exceptionError, undefined, "grantSubAgentSessionScoped should succeed");

  // Mismatched recipient violates explicit scope / scopeHash -> UnauthorizedScopeRecipient or InvalidScopeHash
  const badOpEx = await env.callTx(
    cloneKernel,
    "releaseSubAgentOpEx",
    [base.usdg.address.toString(), ADDR_ATTACKER.toString(), 10n * 10n ** 6n],
    PK_P2,
    ADDR_P2
  );
  assert.ok(badOpEx.execResult.exceptionError, "Mismatched recipient/scopeHash must revert");
  const badHex = bytesToHex(badOpEx.execResult.returnValue);
  assert.ok(
    badHex.startsWith(errorSelector("UnauthorizedScopeRecipient(address,address)")) ||
      badHex.startsWith(errorSelector("InvalidScopeHash(bytes32,bytes32)"))
  );

  // Matching (token, recipient) succeeds
  const goodOpEx = await env.callTx(
    cloneKernel,
    "releaseSubAgentOpEx",
    [base.usdg.address.toString(), ADDR_WORKER.toString(), 10n * 10n ** 6n],
    PK_P2,
    ADDR_P2
  );
  assert.equal(goodOpEx.execResult.exceptionError, undefined, "Matching scopeHash should succeed");
  const [workerBal] = await env.viewCall(base.usdg, "balanceOf", [ADDR_WORKER.toString()]);
  assert.equal(workerBal, 10n * 10n ** 6n);
});

test("v3.1 [5]: MorphoYieldDriver custodies vault shares and routes 300 bps profit fee to OSTreasuryRouter", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const vault = await env.deploy("MockERC4626Vault", [base.usdg.address.toString()]);
  const driver = await env.deploy("MorphoYieldDriver", [
    ADDR_OWNER.toString(),
    vault.address.toString(),
    base.usdg.address.toString(),
    base.treasury.address.toString(),
    10_000,
    parseEther("100000"),
  ]);

  const depositAmt = 1_000n * 10n ** 6n;
  await env.callTx(base.usdg, "mint", [ADDR_P1.toString(), depositAmt]);
  await env.callTx(base.usdg, "approve", [driver.address.toString(), depositAmt], PK_P1, ADDR_P1);
  await env.callTx(driver, "depositUsdg", [depositAmt], PK_P1, ADDR_P1);

  // Shares must be held by driver, NOT P1 (prevents direct-vault fee bypass)
  const [p1Shares] = await env.viewCall(vault, "balanceOf", [ADDR_P1.toString()]);
  const [driverShares] = await env.viewCall(vault, "balanceOf", [driver.address.toString()]);
  assert.equal(p1Shares, 0n, "Principal must not hold raw vault shares directly");
  assert.equal(driverShares, depositAmt, "Driver must custody vault shares");

  // Simulate $100 yield accrued inside vault
  await env.callTx(base.usdg, "mint", [vault.address.toString(), 100n * 10n ** 6n]);

  // Withdraw all shares through driver -> 3% fee on $100 yield = $3.00 to OSTreasuryRouter
  const wRes = await env.callTx(driver, "withdrawYield", [depositAmt], PK_P1, ADDR_P1);
  assert.equal(wRes.execResult.exceptionError, undefined, "withdrawYield should succeed");

  const [treasuryBal] = await env.viewCall(base.usdg, "balanceOf", [base.treasury.address.toString()]);
  const [p1Bal] = await env.viewCall(base.usdg, "balanceOf", [ADDR_P1.toString()]);
  assert.equal(treasuryBal, 3n * 10n ** 6n, "OSTreasuryRouter must receive 300 bps of $100 realized yield ($3)");
  assert.equal(p1Bal, 1_097n * 10n ** 6n, "Principal must receive principal + 97% of yield ($1,097)");
});

test("v3.1 [6]: PrincipalEvolutionGovernor.graduateToFullSovereignty verifies all 6 core contract owners", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const pkgStore = await env.deploy("DriverPackageStore", [
    ADDR_OWNER.toString(),
    base.valReg.address.toString(),
    base.gatekeeper.address.toString(),
    base.tee.address.toString(),
    base.usdg.address.toString(),
    base.treasury.address.toString(),
    ADDR_OWNER.toString(),
    10n * 10n ** 6n,
    86400,
  ]);

  await env.callTx(base.gov, "setGraduationTargets", [base.valReg.address.toString(), pkgStore.address.toString()]);

  // Fund $10,000 USDG independence revenue
  await env.callTx(base.usdg, "mint", [ADDR_OWNER.toString(), 10_000n * 10n ** 6n]);
  await env.callTx(base.usdg, "approve", [base.treasury.address.toString(), 10_000n * 10n ** 6n]);
  await env.callTx(base.treasury, "depositUsdgRevenue", [10_000n * 10n ** 6n, 0]);

  // Spawn & attest P1, sync weight, pass 1 proposal
  await env.callTx(base.factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://p1"], PK_P1, ADDR_P1);
  await env.callTx(base.tee, "submitVerifiedQuote", [1n, MRTD, keccak256(toUtf8Bytes("g1")), env.nowTs()], PK_P1, ADDR_P1);
  await env.callTx(base.usdg, "mint", [ADDR_P1.toString(), 100n * 10n ** 6n]);
  await env.callTx(base.gov, "syncPrincipalTelemetry", [1n]);
  await env.callTx(base.gov, "propose", [1n, base.gatekeeper.address.toString(), "0x", keccak256(toUtf8Bytes("noop"))], PK_P1, ADDR_P1);
  await env.callTx(base.gov, "vote", [1n, 1n, true], PK_P1, ADDR_P1);
  env.advanceTime(86400 + 120);
  // Hand over only 3 of 6 -> MUST revert IncompleteGovernanceHandover
  await env.callTx(base.gatekeeper, "transferGovernance", [base.gov.address.toString()]);
  await env.callTx(base.tee, "transferGovernance", [base.gov.address.toString()]);
  await env.callTx(base.treasury, "transferGovernance", [base.gov.address.toString()]);

  const failGrad = await env.callTx(base.gov, "graduateToFullSovereignty");
  assert.ok(failGrad.execResult.exceptionError, "Must revert when identity/validation/pkgStore not owned by governor");
  assert.ok(bytesToHex(failGrad.execResult.returnValue).startsWith(errorSelector("IncompleteGovernanceHandover()")));

  // Hand over remaining 3 contracts to governor -> passes 6-contract owner verification
  await env.callTx(base.idReg, "transferOwnership", [base.gov.address.toString()]);
  await env.callTx(base.valReg, "transferOwnership", [base.gov.address.toString()]);
  await env.callTx(pkgStore, "transferOwnership", [base.gov.address.toString()]);

  const callData = base.gatekeeper.iface.encodeFunctionData("setFactoryApproved", [FACTORY_STOCK, true]);
  await env.callTx(base.gov, "propose", [1n, base.gatekeeper.address.toString(), callData, keccak256(toUtf8Bytes("approve factory"))], PK_P1, ADDR_P1);
  await env.callTx(base.gov, "vote", [2n, 1n, true], PK_P1, ADDR_P1);
  env.advanceTime(86400 + 120);
  // Execute after gatekeeper ownership is transferred via acceptGovernance? We can pass grad check by using a proposal after accepting,
  // or better: test that IncompleteGovernanceHandover is checked BEFORE GraduationCriteriaUnmet!
  const stillOk = await env.callTx(base.gov, "graduateToFullSovereignty");
  assert.ok(stillOk.execResult.exceptionError);
  assert.ok(
    bytesToHex(stillOk.execResult.returnValue).startsWith(errorSelector("GraduationCriteriaUnmet(uint256,uint256)")),
    "Should pass 6-contract owner verification and reach GraduationCriteriaUnmet"
  );
});

test("v3.1 [7]: SubAgentEscrowDriverV2 enforces deliveryDeadline & protects honest worker on timed-out dispute", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const escrow = await env.deploy("SubAgentEscrowDriverV2", [
    base.usdg.address.toString(),
    base.treasury.address.toString(),
    base.idReg.address.toString(),
    ADDR_OWNER.toString(),
    10n * 10n ** 6n,
  ]);

  await env.callTx(base.usdg, "mint", [ADDR_P1.toString(), 500n * 10n ** 6n]);
  await env.callTx(base.usdg, "approve", [escrow.address.toString(), 500n * 10n ** 6n], PK_P1, ADDR_P1);

  // Escrow #1: late delivery reverts DeliveryDeadlinePassed
  const deadline1 = env.nowTs() + 3600n;
  await env.callTx(
    escrow,
    "createEscrowStage0",
    [ADDR_WORKER.toString(), 0n, 100n * 10n ** 6n, keccak256(toUtf8Bytes("spec1")), 3600n, 0n, deadline1, 3600n],
    PK_P1,
    ADDR_P1
  );
  env.advanceTime(4000);
  const lateRes = await env.callTx(escrow, "submitDeliverable", [1n, keccak256(toUtf8Bytes("late")), "ipfs://late"], PK_WORKER, ADDR_WORKER);
  assert.ok(lateRes.execResult.exceptionError, "Late deliverable must revert");
  assert.ok(bytesToHex(lateRes.execResult.returnValue).startsWith(errorSelector("DeliveryDeadlinePassed(uint64)")));

  // Escrow #2: on-time delivery -> payer disputes -> verifier vanishes -> timeout releases to honest worker!
  const deadline2 = env.nowTs() + 3600n;
  await env.callTx(
    escrow,
    "createEscrowStage0",
    [ADDR_WORKER.toString(), 0n, 100n * 10n ** 6n, keccak256(toUtf8Bytes("spec2")), 3600n, 0n, deadline2, 3600n],
    PK_P1,
    ADDR_P1
  );
  await env.callTx(escrow, "submitDeliverable", [2n, keccak256(toUtf8Bytes("valid")), "ipfs://valid"], PK_WORKER, ADDR_WORKER);
  await env.callTx(escrow, "disputeDeliverable", [2n, keccak256(toUtf8Bytes("grief"))], PK_P1, ADDR_P1);
  env.advanceTime(4000);

  const timeoutRes = await env.callTx(escrow, "resolveTimedOutDispute", [2n], PK_WORKER, ADDR_WORKER);
  assert.equal(timeoutRes.execResult.exceptionError, undefined, "Timed-out dispute with valid deliverable should release to worker");

  // Gross = 100 + 10 bond = 110 USDG; 3% fee = 3.30 USDG; net to worker = 106.70 USDG
  const [workerBal] = await env.viewCall(base.usdg, "balanceOf", [ADDR_WORKER.toString()]);
  const [treasuryBal] = await env.viewCall(base.usdg, "balanceOf", [base.treasury.address.toString()]);
  assert.equal(workerBal, 106_700_000n, "Honest worker must receive net payout + forfeited dispute bond");
  assert.equal(treasuryBal, 3_300_000n, "OSTreasuryRouter must receive 300 bps fee");
});

test("v3.1 [8]: ExternalLiquidityBridgeDriver forwards true dstRecipient & computes real Chainlink USD18 value", async () => {
  const env = await setupEnv();
  const base = await env.deployBase();
  const adapter = await env.deploy("MockBridgeAdapter");
  const bridge = await env.deploy("ExternalLiquidityBridgeDriver", [
    ADDR_OWNER.toString(),
    base.usdg.address.toString(),
    base.treasury.address.toString(),
    base.gatekeeper.address.toString(),
  ]);

  await env.callTx(bridge, "setNotarizedRegistry", [base.gatekeeper.address.toString()]);
  await env.callTx(bridge, "setAllowedDstChain", [42161n, true]);
  await env.callTx(bridge, "setAllowedBridgeAdapter", [adapter.address.toString(), true]);

  // 1 WETH must be priced at Chainlink $2,000 USD18 (NOT $1!)
  const [wethUsd18] = await env.viewCall(bridge, "quoteUsd18", [base.weth.address.toString(), parseEther("1")]);
  assert.equal(wethUsd18, parseEther("2000"), "1 WETH must price at $2,000 USD18 via Chainlink");

  // Bridge 1 WETH out of 10 WETH balance (10% <= 25% cap) to true dstRecipient (ADDR_RECIPIENT)
  await env.callTx(base.weth, "mint", [ADDR_P1.toString(), parseEther("10")]);
  await env.callTx(base.weth, "approve", [bridge.address.toString(), parseEther("1")], PK_P1, ADDR_P1);
  const brRes = await env.callTx(
    bridge,
    "bridgeOut",
    [base.weth.address.toString(), parseEther("1"), 42161n, ADDR_RECIPIENT.toString(), parseEther("0.99"), env.nowTs() + 3600n],
    PK_P1,
    ADDR_P1
  );
  assert.equal(brRes.execResult.exceptionError, undefined, "bridgeOut should succeed");

  const [recordedRecipient] = await env.viewCall(adapter, "lastDstRecipient");
  assert.equal(recordedRecipient.toLowerCase(), ADDR_RECIPIENT.toString().toLowerCase(), "Adapter must receive true dstRecipient");
  assert.notEqual(recordedRecipient.toLowerCase(), adapter.address.toString().toLowerCase(), "Adapter must never overwrite dstRecipient with itself");

  const [inFlightUsd18] = await env.viewCall(bridge, "inFlightUsd18ByPrincipal", [ADDR_P1.toString()]);
  assert.equal(inFlightUsd18, parseEther("2000"), "In-flight exposure must track real Chainlink USD18 value");
});
