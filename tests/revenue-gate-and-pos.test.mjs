import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, ZeroAddress, AbiCoder } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";
import { SoftwareKeystore, derivePrincipalKeys } from "../src/runtime/software-keystore.mjs";

const compiled = compileAll();

const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_BUYER = hexToBytes("0x" + "44".repeat(32));
const PK_PEER = hexToBytes("0x" + "55".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_BUYER = createAddressFromPrivateKey(PK_BUYER);
const ADDR_PEER = createAddressFromPrivateKey(PK_PEER);
const DUMMY_PM = "0x00000000000000000000000000000000000000a1";
const DUMMY_LOCKER = "0x00000000000000000000000000000000000000a2";

function decodeRevertString(returnValue) {
  const hex = bytesToHex(returnValue);
  if (!hex || !hex.startsWith("0x08c379a0")) return hex;
  const [msg] = AbiCoder.defaultAbiCoder().decode(["string"], "0x" + hex.slice(10));
  return msg;
}

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_BUYER, ADDR_PEER]) {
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

  return { deploy, callTx, viewCall, getTs: () => currentTs, advance: (s) => (currentTs += BigInt(s)) };
}

test("Revenue gate blocks graduation until 10,000 USDG combined 3% revenue, then transfers all 3 governances", async () => {
  const env = await setupEnv();
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const teeVal = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const factory = await env.deploy("PrincipalAccountFactory", [idReg.address.toString(), "0x0000000000000000000000000000000000000000"]);
  const usdg = await env.deploy("MockUsdgToken", []);
  const ethFeed = await env.deploy("MockEthUsdFeed", []);
  // $2,000 ETH/USD (8 dec)
  await env.callTx(ethFeed, "setFeed", [2_000_00000000n, env.getTs()]);

  const osTreasury = await env.deploy("OSTreasuryRouter", [
    ADDR_OWNER.toString(),
    usdg.address.toString(),
    ethFeed.address.toString(),
    10_000_000_000n, // 10,000 USDG (6 dec)
  ]);

  const governor = await env.deploy("PrincipalEvolutionGovernor", [
    ADDR_OWNER.toString(),
    factory.address.toString(),
    gatekeeper.address.toString(),
    teeVal.address.toString(),
    idReg.address.toString(),
    osTreasury.address.toString(),
    60,
    100,
    2,
    1,
  ]);

  await env.callTx(idReg, "setAccountFactory", [factory.address.toString()]);
  await env.callTx(factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://p1"], PK_P1, ADDR_P1);
  await env.callTx(factory, "spawnPrincipal", [ADDR_P2.toString(), 0n, "ipfs://p2"], PK_P2, ADDR_P2);

  const mrtd = keccak256(toUtf8Bytes("MRTD_V2"));
  await env.callTx(teeVal, "setApprovedMrtd", [mrtd, true]);
  await env.callTx(teeVal, "submitVerifiedQuote", [1n, mrtd, keccak256(toUtf8Bytes("Q1")), env.getTs()], PK_P1, ADDR_P1);

  const usdgFeed = await env.deploy("MockStockTokenPriceFeed");
  await env.callTx(usdgFeed, "setFeed", [1_00000000n, false, env.getTs()]);
  const dummyFactory = "0x00000000000000000000000000000000000000f1";
  await env.callTx(gatekeeper, "setFactoryApproved", [dummyFactory, true]);
  await env.callTx(gatekeeper, "notarizeAsset", [usdg.address.toString(), keccak256(toUtf8Bytes("USDG")), dummyFactory, usdgFeed.address.toString(), 10n ** 18n, 10n ** 18n]);
  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 10_000_000_000n]);
  await env.callTx(governor, "syncPrincipalTelemetry", [1n], PK_P1, ADDR_P1);

  await env.callTx(gatekeeper, "transferGovernance", [governor.address.toString()]);
  await env.callTx(teeVal, "transferGovernance", [governor.address.toString()]);
  await env.callTx(osTreasury, "transferGovernance", [governor.address.toString()]);

  // Execute 1 governance proposal so executedProposals >= 1
  const acceptGkData = gatekeeper.iface.encodeFunctionData("acceptGovernance", []);
  await env.callTx(governor, "propose", [1n, gatekeeper.address.toString(), acceptGkData, keccak256(toUtf8Bytes("ACCEPT_GK"))], PK_P1, ADDR_P1);
  await env.callTx(governor, "vote", [1n, 1n, true], PK_P1, ADDR_P1);
  env.advance(61 + 86_400);
  const execRes = await env.callTx(governor, "execute", [1n], PK_P1, ADDR_P1);
  assert.equal(execRes.execResult.exceptionError, undefined);

  // Even with totalSpawned == 2 and executedProposals == 1, graduation MUST revert with INDEPENDENCE_REVENUE_NOT_MET
  const blockedRes = await env.callTx(governor, "graduateToFullSovereignty", []);
  assert.ok(blockedRes.execResult.exceptionError, "Graduation must revert when revenue < 10,000 USDG");
  assert.equal(decodeRevertString(blockedRes.execResult.returnValue), "INDEPENDENCE_REVENUE_NOT_MET");

  // Record 6,000 USDG maintenance revenue (bucket 0)
  await env.callTx(usdg, "mint", [ADDR_P1.toString(), 6_000_000_000n]);
  await env.callTx(usdg, "approve", [osTreasury.address.toString(), 6_000_000_000n], PK_P1, ADDR_P1);
  let res = await env.callTx(osTreasury, "depositUsdgRevenue", [6_000_000_000n, 0], PK_P1, ADDR_P1);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(osTreasury, "independenceMet"))[0], false);
  assert.equal((await env.viewCall(osTreasury, "independenceProgressBps"))[0], 6000n);

  // Record 2.0 ETH bonding curve revenue (bucket 1) at $2,000/ETH = $4,000 USDG -> total 10,000 USDG!
  await env.callTx(ethFeed, "setFeed", [2_000_00000000n, env.getTs()]);
  res = await env.callTx(osTreasury, "depositEthRevenue", [1], PK_BUYER, ADDR_BUYER, parseEther("2"));
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(osTreasury, "cumulativeRevenueUsd6"))[0], 10_000_000_000n);
  assert.equal((await env.viewCall(osTreasury, "netCumulativeRevenueUsd6"))[0], 10_000_000_000n);
  assert.equal((await env.viewCall(osTreasury, "maintenanceFeeRevenueUsd6"))[0], 6_000_000_000n);
  assert.equal((await env.viewCall(osTreasury, "curveFeeRevenueUsd6"))[0], 4_000_000_000n);
  assert.equal((await env.viewCall(osTreasury, "independenceMet"))[0], true);
  assert.equal((await env.viewCall(osTreasury, "independenceProgressBps"))[0], 10000n);

  // Hand over identityRegistry ownership to governor (v3.1.0 6-contract graduation check)
  await env.callTx(idReg, "transferOwnership", [governor.address.toString()]);

  // Graduation now succeeds and hands over all 6 core contracts!
  const valRegGrad = await env.deploy("ERC8004ValidationRegistry", [ADDR_OWNER.toString()]);
  const pkgStoreGrad = await env.deploy("DriverPackageStore", [
    ADDR_OWNER.toString(),
    valRegGrad.address.toString(),
    gatekeeper.address.toString(),
    teeVal.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
    ADDR_OWNER.toString(),
    10n * 10n ** 6n,
    86400,
  ]);
  await env.callTx(valRegGrad, "transferOwnership", [governor.address.toString()]);
  await env.callTx(pkgStoreGrad, "transferOwnership", [governor.address.toString()]);
  await env.callTx(governor, "setGraduationTargets", [valRegGrad.address.toString(), pkgStoreGrad.address.toString()]);
  res = await env.callTx(governor, "graduateToFullSovereignty", []);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(governor, "sovereigntyGraduated"))[0], true);
  assert.equal((await env.viewCall(governor, "bootstrapGuardian"))[0], ZeroAddress);
  assert.equal((await env.viewCall(osTreasury, "governance"))[0].toLowerCase(), governor.address.toString().toLowerCase());
  assert.equal((await env.viewCall(teeVal, "governance"))[0].toLowerCase(), governor.address.toString().toLowerCase());

  // Human bootstrap deployer is permanently locked out of OSTreasuryRouter maintenance withdrawals
  const lockoutRes = await env.callTx(osTreasury, "withdrawMaintenance", [ADDR_OWNER.toString(), ZeroAddress, parseEther("0.1")]);
  assert.ok(lockoutRes.execResult.exceptionError, "Old human deployer must be permanently locked out");
});

test("PrincipalOSToken (POS) exact supply split, 0% transfer tax, and 300 bps bonding curve routing", async () => {
  const env = await setupEnv();
  const usdg = await env.deploy("MockUsdgToken", []);
  const ethFeed = await env.deploy("MockEthUsdFeed", []);
  await env.callTx(ethFeed, "setFeed", [2_000_00000000n, env.getTs()]);

  const osTreasury = await env.deploy("OSTreasuryRouter", [
    ADDR_OWNER.toString(),
    usdg.address.toString(),
    ethFeed.address.toString(),
    10_000_000_000n,
  ]);
  const curve = await env.deploy("PrincipalOSBondingCurve", [
    osTreasury.address.toString(),
    ADDR_P1.toString(),
    DUMMY_PM,
    DUMMY_LOCKER,
    parseEther("1.68"),
    parseEther("4.20"),
  ]);
  const pos = await env.deploy("PrincipalOSToken", [curve.address.toString(), ADDR_P1.toString()]);
  await env.callTx(curve, "initializeToken", [pos.address.toString()]);

  // Exact supply split
  assert.equal((await env.viewCall(pos, "totalSupply"))[0], parseEther("1000000000"));
  assert.equal((await env.viewCall(pos, "balanceOf", [curve.address.toString()]))[0], parseEther("918367347"));
  assert.equal((await env.viewCall(pos, "balanceOf", [ADDR_P1.toString()]))[0], parseEther("81632653"));
  assert.equal((await env.viewCall(curve, "feeBps"))[0], 300n);
  assert.equal((await env.viewCall(curve, "feeRecipient"))[0].toLowerCase(), osTreasury.address.toString().toLowerCase());

  // Advance past 60s anti-snipe decay so exact buy fee is 300 bps (3.00%)
  env.advance(61);
  await env.callTx(ethFeed, "setFeed", [2_000_00000000n, env.getTs()]);

  const buyAmt = parseEther("1");
  const [tokensQuoted, netQuoted, feeQuoted] = await env.viewCall(curve, "quoteBuy", [buyAmt]);
  assert.equal(feeQuoted, parseEther("0.03")); // exact 3%
  assert.equal(netQuoted, parseEther("0.97"));

  let res = await env.callTx(curve, "buy", [tokensQuoted], PK_BUYER, ADDR_BUYER, buyAmt);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(osTreasury, "cumulativeEthRevenue"))[0], parseEther("0.03"));
  assert.equal((await env.viewCall(osTreasury, "curveFeeRevenueUsd6"))[0], 60_000_000n); // 0.03 ETH * $2,000 = $60

  // Verify 0% wallet-to-wallet transfer tax
  const xferAmt = parseEther("1000");
  res = await env.callTx(pos, "transfer", [ADDR_PEER.toString(), xferAmt], PK_BUYER, ADDR_BUYER);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(pos, "balanceOf", [ADDR_PEER.toString()]))[0], xferAmt);

  // Verify 3% sell fee routed immediately to OSTreasuryRouter
  const sellAmt = parseEther("10000");
  const [grossSell, netSell, sellFee] = await env.viewCall(curve, "quoteSell", [sellAmt]);
  assert.equal(sellFee, (grossSell * 300n) / 10_000n);
  await env.callTx(pos, "approve", [curve.address.toString(), sellAmt], PK_BUYER, ADDR_BUYER);
  res = await env.callTx(curve, "sell", [sellAmt, netSell], PK_BUYER, ADDR_BUYER);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(osTreasury, "cumulativeEthRevenue"))[0], parseEther("0.03") + sellFee);
});

test("SoftwareKeystore deterministically derives valid 32-byte EVM and 40-byte Lighter Schnorr keys from PRINCIPAL_SEED_HEX", () => {
  const seed = "0x" + "ab".repeat(32);
  const k1 = derivePrincipalKeys(seed);
  const k2 = derivePrincipalKeys(seed);
  assert.match(k1.evmPrivateKey, /^0x[0-9a-f]{64}$/);
  assert.match(k1.evmAddress, /^0x[0-9a-fA-F]{40}$/);
  assert.match(k1.lighterPrivateKeyHex, /^0x[0-9a-f]{80}$/);
  assert.match(k1.lighterPublicKeyHex, /^0x[0-9a-f]{80}$/);
  assert.equal(k1.evmAddress, k2.evmAddress);
  assert.equal(k1.lighterPrivateKeyHex, k2.lighterPrivateKeyHex);

  const ks = new SoftwareKeystore({ seedHex: seed, appVersion: "principal-os-v2.2.0" });
  assert.equal(ks.hasKeys(), true);
  assert.equal(ks.getEvmAddress(), k1.evmAddress);
  const att = ks.generateAttestationPayload({ reportData: "0xdeadbeef", nowSec: 1_766_500_000 });
  assert.equal(att.hardwareRequirement, "NONE");
  assert.equal(att.mode, "commodity_software_keystore");
  ks.wipe();
  assert.equal(ks.hasKeys(), false);
  assert.throws(() => derivePrincipalKeys("not-a-valid-seed"));
});
