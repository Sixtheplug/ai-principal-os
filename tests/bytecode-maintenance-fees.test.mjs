import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, SigningKey, TypedDataEncoder } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const USDG_DEC = 1_000_000n;
const MOCK_FACTORY = "0x000000000000000000000000000000000000fac7";

const PK_OWNER_HEX = "0x" + "11".repeat(32);
const PK_PRINCIPAL_HEX = "0x" + "22".repeat(32);
const PK_BORROWER_HEX = "0x" + "33".repeat(32);
const PK_SUBAGENT_HEX = "0x" + "44".repeat(32);

const PK_OWNER = hexToBytes(PK_OWNER_HEX);
const PK_PRINCIPAL = hexToBytes(PK_PRINCIPAL_HEX);
const PK_BORROWER = hexToBytes(PK_BORROWER_HEX);
const PK_SUBAGENT = hexToBytes(PK_SUBAGENT_HEX);

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_PRINCIPAL = createAddressFromPrivateKey(PK_PRINCIPAL);
const ADDR_BORROWER = createAddressFromPrivateKey(PK_BORROWER);
const ADDR_SUBAGENT = createAddressFromPrivateKey(PK_SUBAGENT);

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_PRINCIPAL, ADDR_BORROWER, ADDR_SUBAGENT]) {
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

  async function callTx(contract, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const res = await sendTx({ pk, from, to: contract.address, data });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} reverted: ${res.execResult.exceptionError?.error}`);
    return res;
  }

  async function viewCall(contract, fn, args = []) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: contract.address, data: hexToBytes(data), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return contract.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  return { deploy, callTx, viewCall, getTs: () => currentTs };
}

test("All 5 contracts enforce 0% fee on break-even/loss and atomic 3% fee on profit/yield/interest/payout into OSTreasuryRouter", async () => {
  const env = await setupEnv();
  const usdg = await env.deploy("MockUsdgToken", []);
  const ethFeed = await env.deploy("MockEthUsdFeed", []);
  const osTreasury = await env.deploy("OSTreasuryRouter", [
    ADDR_OWNER.toString(),
    usdg.address.toString(),
    ethFeed.address.toString(),
    10_000n * USDG_DEC,
  ]);
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const teeVal = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const nvda = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const nvdaFeed = await env.deploy("MockStockTokenPriceFeed", []);
  const vault = await env.deploy("MockERC4626Vault", [usdg.address.toString()]);
  const router = await env.deploy("MockSwapRouter", []);
  const lighterDomain = await env.deploy("MockLighterRHDomain", [usdg.address.toString()]);

  // Notarize USDG and NVDA
  await env.callTx(gatekeeper, "setFactoryApproved", [MOCK_FACTORY, true]);
  await env.callTx(gatekeeper, "notarizeAsset", [
    usdg.address.toString(),
    keccak256(toUtf8Bytes("USDG")),
    MOCK_FACTORY,
    nvdaFeed.address.toString(),
    parseEther("0.5"),
    parseEther("2"),
  ]);
  await env.callTx(gatekeeper, "notarizeAsset", [
    nvda.address.toString(),
    keccak256(toUtf8Bytes("NVDA")),
    MOCK_FACTORY,
    nvdaFeed.address.toString(),
    parseEther("0.5"),
    parseEther("20"),
  ]);

  // Register & attest Principal, Borrower, SubAgent
  const mrtd = keccak256(toUtf8Bytes("MRTD_V2"));
  await env.callTx(teeVal, "setApprovedMrtd", [mrtd, true]);
  await env.callTx(idReg, "registerPrincipal", ["ipfs://lender"], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(idReg, "registerPrincipal", ["ipfs://borrower"], PK_BORROWER, ADDR_BORROWER);
  await env.callTx(idReg, "registerPrincipal", ["ipfs://sub"], PK_SUBAGENT, ADDR_SUBAGENT);
  await env.callTx(teeVal, "submitVerifiedQuote", [1n, mrtd, keccak256(toUtf8Bytes("Q1")), env.getTs()], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(teeVal, "submitVerifiedQuote", [2n, mrtd, keccak256(toUtf8Bytes("Q2")), env.getTs()], PK_BORROWER, ADDR_BORROWER);

  // Deploy all 5 fee-enforcing contracts
  const morpho = await env.deploy("MorphoYieldDriver", [
    ADDR_OWNER.toString(),
    vault.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
    4000,
    parseEther("500000"),
  ]);
  const swapDriver = await env.deploy("UniswapStockSwapDriver", [
    ADDR_OWNER.toString(),
    gatekeeper.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
    3500,
    50,
    3600,
  ]);
  const lighter = await env.deploy("LighterHedgeDriver", [
    ADDR_OWNER.toString(),
    lighterDomain.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
    3000,
    200,
    120,
  ]);
  const escrow = await env.deploy("SubAgentEscrowDriver", [
    ADDR_OWNER.toString(),
    idReg.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
    1500,
  ]);
  const creditBus = await env.deploy("PrincipalCreditBus", [
    idReg.address.toString(),
    teeVal.address.toString(),
    gatekeeper.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
  ]);

  // --- 1. MorphoYieldDriver: break-even = 0 fee, +200 USDG yield = exact 6 USDG fee ---
  await env.callTx(usdg, "mint", [ADDR_PRINCIPAL.toString(), 2_000n * USDG_DEC]);
  await env.callTx(usdg, "approve", [morpho.address.toString(), 2_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(morpho, "depositUsdg", [1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  // v3.1.0 hardening: 100% of vault shares custodied in driver to prevent direct-vault fee bypass
  assert.equal((await env.viewCall(vault, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0], 0n);
  assert.equal((await env.viewCall(vault, "balanceOf", [morpho.address.toString()]))[0], 1_000n * USDG_DEC);
  // Break-even withdraw -> 0 fee
  await env.callTx(morpho, "withdrawUsdg", [1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 0n);

  // Deposit 1,000 USDG, simulate +200 USDG vault yield -> redeem -> 6 USDG fee, 1,194 USDG to Principal
  const pBalBeforeMorpho = (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0];
  await env.callTx(morpho, "depositUsdg", [1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(usdg, "mint", [vault.address.toString(), 200n * USDG_DEC]);
  await env.callTx(morpho, "withdrawUsdg", [1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  const pBalAfterMorpho = (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0];
  assert.equal(pBalAfterMorpho - pBalBeforeMorpho, 194n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 6n * USDG_DEC);

  // --- 2. UniswapStockSwapDriver: 100% direct RWA custody, 0 fee on loss, +500 profit = exact 15 USDG fee ---
  await env.callTx(swapDriver, "setRouterApproved", [router.address.toString(), true]);
  await env.callTx(nvda, "mint", [router.address.toString(), parseEther("10")]);
  await env.callTx(usdg, "mint", [router.address.toString(), 2_400n * USDG_DEC]);
  await env.callTx(usdg, "mint", [ADDR_PRINCIPAL.toString(), 2_000n * USDG_DEC]);
  await env.callTx(usdg, "approve", [swapDriver.address.toString(), 2_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  const buyCalldata1 = router.iface.encodeFunctionData("swap", [usdg.address.toString(), 1_000n * USDG_DEC, nvda.address.toString(), parseEther("2")]);
  await env.callTx(swapDriver, "buyStockToken", [nvda.address.toString(), router.address.toString(), buyCalldata1, 1_000n * USDG_DEC, parseEther("2")], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(nvda, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0], parseEther("2")); // 100% direct RWA custody

  // Sell half (1 NVDA, basis 500 -> market drops to $400 -> sell for 400 loss) -> 0 fee!
  await env.callTx(nvdaFeed, "setFeed", [400n * 10n ** 8n, false, env.getTs()]);
  await env.callTx(nvda, "approve", [swapDriver.address.toString(), parseEther("2")], PK_PRINCIPAL, ADDR_PRINCIPAL);
  const sellLossData = router.iface.encodeFunctionData("swap", [nvda.address.toString(), parseEther("1"), usdg.address.toString(), 400n * USDG_DEC]);
  await env.callTx(swapDriver, "sellStockToken", [nvda.address.toString(), router.address.toString(), sellLossData, parseEther("1"), 400n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 6n * USDG_DEC);

  // Sell remaining 1 NVDA (basis 500 -> market rises to $1,000 -> +500 profit) -> exact 15 USDG fee, 985 USDG net!
  await env.callTx(nvdaFeed, "setFeed", [1_000n * 10n ** 8n, false, env.getTs()]);
  const pBalBeforeSell = (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0];
  const sellWinData = router.iface.encodeFunctionData("swap", [nvda.address.toString(), parseEther("1"), usdg.address.toString(), 1_000n * USDG_DEC]);
  await env.callTx(swapDriver, "sellStockToken", [nvda.address.toString(), router.address.toString(), sellWinData, parseEther("1"), 985n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0] - pBalBeforeSell, 985n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 21n * USDG_DEC); // 6 + 15
  await env.callTx(nvdaFeed, "setFeed", [500n * 10n ** 8n, false, env.getTs()]);

  // --- 3. LighterHedgeDriver: loss = 0 fee, +400 profit = exact 12 USDG fee ---
  await env.callTx(usdg, "mint", [ADDR_PRINCIPAL.toString(), 4_250n * USDG_DEC]);
  await env.callTx(usdg, "approve", [lighter.address.toString(), 10_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(lighter, "depositMarginUsdg", [42, 1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(lighterDomain, "marginOf", [ADDR_PRINCIPAL.toString(), 3]))[0], 1_000n * USDG_DEC);
  // Loss settlement (850 vs 1000 margin) -> 0 fee
  await env.callTx(lighter, "settleHedgeWithdrawal", [850n * USDG_DEC, 1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 21n * USDG_DEC);
  // Profit settlement (1,400 vs 1,000 margin -> +400 profit) -> 12 USDG fee
  await env.callTx(lighter, "depositMarginUsdg", [42, 1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  const pBalBeforeHedge = (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0];
  await env.callTx(lighter, "settleHedgeWithdrawal", [1_400n * USDG_DEC, 1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal(pBalBeforeHedge - (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0], 12n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 33n * USDG_DEC); // 21 + 12

  // --- 4. SubAgentEscrowDriver: 1,000 USDG task payout -> 30 USDG fee, 970 USDG to sub-agent ---
  await env.callTx(usdg, "mint", [ADDR_PRINCIPAL.toString(), 1_000n * USDG_DEC]);
  await env.callTx(usdg, "approve", [escrow.address.toString(), 1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(escrow, "fundEscrowUsdg", [ADDR_SUBAGENT.toString(), 1_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.callTx(escrow, "claimUsdg", [], PK_SUBAGENT, ADDR_SUBAGENT);
  assert.equal((await env.viewCall(usdg, "balanceOf", [ADDR_SUBAGENT.toString()]))[0], 970n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 63n * USDG_DEC); // 33 + 30

  // --- 5. PrincipalCreditBus: 0% rate = 0 fee; 10,000 USDG repo @ 5% (500 interest) = 15 USDG fee, RWA returned ---
  await env.callTx(nvda, "mint", [ADDR_BORROWER.toString(), parseEther("60")]);
  await env.callTx(nvda, "approve", [creditBus.address.toString(), parseEther("70")], PK_BORROWER, ADDR_BORROWER);
  await env.callTx(usdg, "mint", [ADDR_PRINCIPAL.toString(), 20_000n * USDG_DEC]);
  await env.callTx(usdg, "approve", [creditBus.address.toString(), 20_000n * USDG_DEC], PK_PRINCIPAL, ADDR_PRINCIPAL);

  const repoDomain = { name: "PrincipalCreditBus", version: "3", chainId: 1, verifyingContract: creditBus.address.toString() };
  const repoTypes = {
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
  async function openSignedRepo(collateralAmount, principalUsdg, rateBps, nonce) {
    const maturity = Number(env.getTs() + 86400n);
    const deadline = Number(env.getTs() + 3600n);
    const d = TypedDataEncoder.hash(repoDomain, repoTypes, {
      lenderAgentId: 1n, borrowerAgentId: 2n, collateralToken: nvda.address.toString(),
      collateralAmount, principalUsdg, rateBps, maturity, nonce, deadline,
    });
    const sigL = new SigningKey(PK_PRINCIPAL_HEX).sign(d).serialized;
    const sigB = new SigningKey(PK_BORROWER_HEX).sign(d).serialized;
    return env.callTx(creditBus, "openFundedRepo", [
      1n, 2n, nvda.address.toString(), collateralAmount, principalUsdg, rateBps, maturity, nonce, deadline, sigL, sigB,
    ], PK_PRINCIPAL, ADDR_PRINCIPAL);
  }

  // Zero-interest repo -> 0 fee
  await openSignedRepo(parseEther("30"), 5_000n * USDG_DEC, 0, 1);
  await env.callTx(usdg, "approve", [creditBus.address.toString(), 5_000n * USDG_DEC], PK_BORROWER, ADDR_BORROWER);
  await env.callTx(creditBus, "repayFundedRepo", [1n], PK_BORROWER, ADDR_BORROWER);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 63n * USDG_DEC);
  assert.equal((await env.viewCall(nvda, "balanceOf", [ADDR_BORROWER.toString()]))[0], parseEther("60"));

  // 10,000 USDG repo at 500 bps (500 USDG interest) -> exact 15 USDG fee, 10,485 USDG to lender, 40 NVDA back to borrower
  await openSignedRepo(parseEther("40"), 10_000n * USDG_DEC, 500, 2);
  assert.equal((await env.viewCall(nvda, "balanceOf", [ADDR_BORROWER.toString()]))[0], parseEther("20")); // 40 locked
  const lenderBeforeRepay = (await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0];
  await env.callTx(usdg, "mint", [ADDR_BORROWER.toString(), 500n * USDG_DEC]);
  await env.callTx(usdg, "approve", [creditBus.address.toString(), 10_500n * USDG_DEC], PK_BORROWER, ADDR_BORROWER);
  await env.callTx(creditBus, "repayFundedRepo", [2n], PK_BORROWER, ADDR_BORROWER);
  assert.equal((await env.viewCall(usdg, "balanceOf", [ADDR_PRINCIPAL.toString()]))[0] - lenderBeforeRepay, 10_485n * USDG_DEC);
  assert.equal((await env.viewCall(nvda, "balanceOf", [ADDR_BORROWER.toString()]))[0], parseEther("60")); // 100% RWA returned!

  // Final OSTreasuryRouter reconciliation: 6 + 15 + 12 + 30 + 15 = 78 USDG (0.78% = 78 bps toward 10,000 USDG)
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 78n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "maintenanceFeeRevenueUsd6"))[0], 78n * USDG_DEC);
  assert.equal((await env.viewCall(osTreasury, "independenceProgressBps"))[0], 78n);
  assert.equal((await env.viewCall(osTreasury, "independenceMet"))[0], false);
});
