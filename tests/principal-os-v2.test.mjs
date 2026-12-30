import test from "node:test";
import assert from "node:assert/strict";
import { Interface, AbiCoder, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";
import { UnifiedStateGraph } from "../src/runtime/unified-state-graph.mjs";
import { LaunchdReconciler } from "../src/runtime/launchd-reconciler.mjs";
import { LighterWasmSigner, LIGHTER_RH_CHAIN_ID } from "../src/runtime/lighter-wasm-signer.mjs";
import { SoftwareKeystore } from "../src/runtime/software-keystore.mjs";
import { buildX402Headers, bootPrincipal } from "../src/sdk/bootloader.mjs";

const compiled = compileAll();
const abiCoder = AbiCoder.defaultAbiCoder();

const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_KERNEL = hexToBytes("0x" + "22".repeat(32));
const PK_SUBAGENT = hexToBytes("0x" + "33".repeat(32));
const PK_SPOOF = hexToBytes("0x" + "44".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_KERNEL = createAddressFromPrivateKey(PK_KERNEL);
const ADDR_SUBAGENT = createAddressFromPrivateKey(PK_SUBAGENT);
const ADDR_SPOOF = createAddressFromPrivateKey(PK_SPOOF);
const MOCK_FACTORY = "0x000000000000000000000000000000000000fAc7";
const MOCK_FACTORY_LOWER = MOCK_FACTORY.toLowerCase();
const LIGHTER_RH_LOWER = "0x94bab9693ba2f6358507effcbd372b0660afff9d";
const MORPHO_VAULT_LOWER = "0x0000000000000000000000000000000000004626";

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_KERNEL, ADDR_SUBAGENT, ADDR_SPOOF]) {
    await vm.stateManager.putAccount(addr, createAccount({ balance: parseEther("100") }));
  }

  let currentTs = 1_766_400_000n;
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
    return sendTx({ pk, from, to: contract.address, data });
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

test("Gatekeeper NotarizedRegistry blocks spoofed tokens and out-of-bounds uiMultiplier", async () => {
  const env = await setupEnv();
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const nvda = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const spoof = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const feed = await env.deploy("MockStockTokenPriceFeed", []);

  let res = await env.callTx(gatekeeper, "setFactoryApproved", [MOCK_FACTORY_LOWER, true]);
  assert.equal(res.execResult.exceptionError, undefined);

  res = await env.callTx(gatekeeper, "notarizeAsset", [
    nvda.address.toString(),
    keccak256(toUtf8Bytes("NVDA")),
    MOCK_FACTORY_LOWER,
    feed.address.toString(),
    parseEther("0.5"),
    parseEther("20"),
  ]);
  assert.equal(res.execResult.exceptionError, undefined);

  const [isReal] = await env.viewCall(gatekeeper, "isNotarizedAsset", [nvda.address.toString()]);
  const [isSpoof] = await env.viewCall(gatekeeper, "isNotarizedAsset", [spoof.address.toString()]);
  assert.equal(isReal, true);
  assert.equal(isSpoof, false);

  const spoofRes = await env.callTx(gatekeeper, "assertNotarizedAsset", [spoof.address.toString()]);
  assert.ok(spoofRes.execResult.exceptionError, "Expected spoofed token to revert");

  const badMultRes = await env.callTx(gatekeeper, "assertMultiplierInBounds", [
    nvda.address.toString(),
    parseEther("50"),
  ]);
  assert.ok(badMultRes.execResult.exceptionError, "Expected out-of-bounds multiplier to revert");
});

test("MorphoYieldDriver enforces deposit caps and emergencyUnwind", async () => {
  const env = await setupEnv();
  const driver = await env.deploy("MorphoYieldDriver", [
    ADDR_KERNEL.toString(),
    MORPHO_VAULT_LOWER,
    "0x0000000000000000000000000000000000000b01",
    "0x0000000000000000000000000000000000000b02",
    4000,
    parseEther("50000"),
  ]);

  const depPayload = abiCoder.encode(["uint8", "uint256"], [1, parseEther("25000")]);
  let res = await env.callTx(driver, "executeAction", [depPayload], PK_KERNEL, ADDR_KERNEL);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(driver, "trackedValueUsd"))[0], parseEther("25000"));

  const overCap = abiCoder.encode(["uint8", "uint256"], [1, parseEther("60000")]);
  res = await env.callTx(driver, "executeAction", [overCap], PK_KERNEL, ADDR_KERNEL);
  assert.ok(res.execResult.exceptionError, "Expected deposit cap revert");

  res = await env.callTx(driver, "emergencyUnwind", [], PK_KERNEL, ADDR_KERNEL);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(driver, "trackedValueUsd"))[0], 0n);
});

test("UniswapStockSwapDriver enforces Gatekeeper, oraclePaused, uiMultiplier, and slippage bounds", async () => {
  const env = await setupEnv();
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const nvda = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const spoof = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const feed = await env.deploy("MockStockTokenPriceFeed", []);
  const driver = await env.deploy("UniswapStockSwapDriver", [
    ADDR_KERNEL.toString(),
    gatekeeper.address.toString(),
    "0x0000000000000000000000000000000000000b01",
    "0x0000000000000000000000000000000000000b02",
    2500,
    50, // 0.50% max slippage
    3600,
  ]);

  await env.callTx(gatekeeper, "setFactoryApproved", [MOCK_FACTORY_LOWER, true]);
  await env.callTx(gatekeeper, "notarizeAsset", [
    nvda.address.toString(),
    keccak256(toUtf8Bytes("NVDA")),
    MOCK_FACTORY_LOWER,
    feed.address.toString(),
    parseEther("0.5"),
    parseEther("20"),
  ]);
  // Feed price $500, uiMultiplier 1.02 => normalized $510
  await env.callTx(nvda, "setUiMultiplier", [parseEther("1.02")]);

  const goodPayload = abiCoder.encode(["address", "uint256", "uint256"], [
    nvda.address.toString(),
    parseEther("510.5"), // ~9.8 bps slippage
    parseEther("10000"),
  ]);
  let res = await env.callTx(driver, "executeAction", [goodPayload], PK_KERNEL, ADDR_KERNEL);
  assert.equal(res.execResult.exceptionError, undefined);

  const badSlipPayload = abiCoder.encode(["address", "uint256", "uint256"], [
    nvda.address.toString(),
    parseEther("520"), // ~196 bps slippage
    parseEther("10000"),
  ]);
  res = await env.callTx(driver, "executeAction", [badSlipPayload], PK_KERNEL, ADDR_KERNEL);
  assert.ok(res.execResult.exceptionError, "Expected slippage revert");

  const spoofPayload = abiCoder.encode(["address", "uint256", "uint256"], [
    spoof.address.toString(),
    parseEther("510"),
    parseEther("1000"),
  ]);
  res = await env.callTx(driver, "executeAction", [spoofPayload], PK_KERNEL, ADDR_KERNEL);
  assert.ok(res.execResult.exceptionError, "Expected spoofed token revert");

  await env.callTx(feed, "setFeed", [500_00000000n, true, env.getTs()]);
  res = await env.callTx(driver, "executeAction", [goodPayload], PK_KERNEL, ADDR_KERNEL);
  assert.ok(res.execResult.exceptionError, "Expected oraclePaused revert");
});

test("LighterHedgeDriver enforces USDG assetIndex=3 and applies staleness haircut", async () => {
  const env = await setupEnv();
  const driver = await env.deploy("LighterHedgeDriver", [
    ADDR_KERNEL.toString(),
    LIGHTER_RH_LOWER,
    "0x0000000000000000000000000000000000000b01",
    "0x0000000000000000000000000000000000000b02",
    3000,
    500, // 5% haircut
    60,  // 60s max age
  ]);

  const goodCalldata = (
    await env.viewCall(driver, "encodeDepositCalldata", [ADDR_KERNEL.toString(), 3, 0, 1_000_000n])
  )[0];
  assert.ok(goodCalldata.startsWith("0x8a857083"));

  const badAssetRes = await env.callTx(driver, "encodeDepositCalldata", [
    ADDR_KERNEL.toString(),
    2,
    0,
    1_000_000n,
  ]);
  assert.ok(badAssetRes.execResult.exceptionError, "Expected non-USDG assetIndex revert");

  const syncPayload = abiCoder.encode(["uint8", "uint256", "uint64"], [2, parseEther("10000"), env.getTs()]);
  await env.callTx(driver, "executeAction", [syncPayload], PK_KERNEL, ADDR_KERNEL);
  assert.equal((await env.viewCall(driver, "trackedValueUsd"))[0], parseEther("10000"));

  env.advance(120);
  // Stale -> 5% haircut -> 9500
  assert.equal((await env.viewCall(driver, "trackedValueUsd"))[0], parseEther("9500"));
});

test("ERC-8004 registries, TEEAttestationValidator, and SubAgentEscrowDriver pull-over-push", async () => {
  const env = await setupEnv();
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const zero = "0x0000000000000000000000000000000000000000";
  const repReg = await env.deploy("ERC8004ReputationRegistry", [idReg.address.toString(), zero, zero, zero]);
  const teeVal = await env.deploy("TEEAttestationValidator", [
    ADDR_OWNER.toString(),
    idReg.address.toString(),
    3600,
  ]);
  const escrow = await env.deploy("SubAgentEscrowDriver", [
    ADDR_KERNEL.toString(),
    idReg.address.toString(),
    "0x0000000000000000000000000000000000000b01",
    "0x0000000000000000000000000000000000000b02",
    1500,
  ]);

  // Register sub-agent
  let res = await env.callTx(
    idReg,
    "registerPrincipal",
    ["https://www.autonomousprincipal.com/capital/v1/principals/1/registration.json"],
    PK_SUBAGENT,
    ADDR_SUBAGENT
  );
  assert.equal(res.execResult.exceptionError, undefined);
  const [agentId] = await env.viewCall(idReg, "agentIdOf", [ADDR_SUBAGENT.toString()]);
  assert.equal(agentId, 1n);

  // Reputation (v3.1: bounded score, anti-self-review, unique verified settlement proof; #460: registered reviewerAgentId)
  const regReviewer = await env.callTx(
    idReg,
    "registerPrincipal",
    ["https://www.autonomousprincipal.com/capital/v1/principals/2/registration.json"]
  );
  assert.equal(regReviewer.execResult.exceptionError, undefined);
  const [reviewerId] = await env.viewCall(idReg, "agentIdOf", [ADDR_OWNER.toString()]);
  assert.equal(reviewerId, 2n);
  const escrowVerifier = await env.deploy("MockEscrowProofVerifier");
  await env.callTx(repReg, "setEscrowDrivers", [escrowVerifier.address.toString(), "0x0000000000000000000000000000000000000000"]);
  const repProof = keccak256(toUtf8Bytes("ESCROW_RECEIPT_1"));
  await env.callTx(escrowVerifier, "setSettled", [repProof, true]);
  res = await env.callTx(repReg, "postFeedback", [1n, 2n, 95n, keccak256(toUtf8Bytes("SETTLED_ON_TIME")), repProof]);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(repReg, "cumulativeScore", [1n]))[0], 95n);

  // TEE MRTD + caller-bound + replay protection
  const mrtd = keccak256(toUtf8Bytes("PRINCIPAL_OS_MRTD_V2"));
  const quoteHash = keccak256(toUtf8Bytes("QUOTE_001"));
  await env.callTx(teeVal, "setApprovedMrtd", [mrtd, true]);
  res = await env.callTx(teeVal, "verifyAttestation", [1n, mrtd, quoteHash, env.getTs()], PK_SUBAGENT, ADDR_SUBAGENT);
  assert.equal(res.execResult.exceptionError, undefined);

  const replayRes = await env.callTx(teeVal, "verifyAttestation", [1n, mrtd, quoteHash, env.getTs()], PK_SUBAGENT, ADDR_SUBAGENT);
  assert.ok(replayRes.execResult.exceptionError, "Expected replayed quote revert");

  // Sub-agent escrow: registered works, unregistered fails
  const badOpen = abiCoder.encode(["uint8", "address", "uint256", "uint64"], [
    1,
    ADDR_SPOOF.toString(),
    parseEther("1000"),
    env.getTs() + 3600n,
  ]);
  res = await env.callTx(escrow, "executeAction", [badOpen], PK_KERNEL, ADDR_KERNEL);
  assert.ok(res.execResult.exceptionError, "Expected unregistered sub-agent revert");

  const goodOpen = abiCoder.encode(["uint8", "address", "uint256", "uint64"], [
    1,
    ADDR_SUBAGENT.toString(),
    parseEther("1000"),
    env.getTs() + 3600n,
  ]);
  res = await env.callTx(escrow, "executeAction", [goodOpen], PK_KERNEL, ADDR_KERNEL);
  assert.equal(res.execResult.exceptionError, undefined);

  const credit = abiCoder.encode(["uint8", "address", "uint256"], [2, ADDR_SUBAGENT.toString(), parseEther("400")]);
  res = await env.callTx(escrow, "executeAction", [credit], PK_KERNEL, ADDR_KERNEL);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(escrow, "claimable", [ADDR_SUBAGENT.toString()]))[0], parseEther("400"));

  res = await env.callTx(escrow, "claim", [], PK_SUBAGENT, ADDR_SUBAGENT);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(escrow, "claimable", [ADDR_SUBAGENT.toString()]))[0], 0n);
});

test("Runtime modules: UnifiedStateGraph, LaunchdReconciler, LighterWasmSigner, SoftwareKeystore, Bootloader", async () => {
  const nowMs = 1_766_400_000_000;
  const graph = new UnifiedStateGraph({ maxFeedAgeMs: 10_000, lighterHaircutBps: 500 });
  graph.ingestChainState({ arbBlockNumber: 144_452_165, nowMs });
  graph.applyMultiplierEvent({ token: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec", uiMultiplier: 1.01 });
  graph.upsertSpotPosition({
    token: "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec",
    symbol: "NVDA",
    rawUnits: 100,
    rawPriceUsd: 135,
    updatedAtMs: nowMs,
  });
  graph.ingestLighterState({ equityUsd: 5000, deltaUsd: -12000, usedMarginUsd: 1000, updatedAtMs: nowMs });
  graph.ingestMorphoState({ sharesUsd: 10000, updatedAtMs: nowMs });
  graph.ingestOpexState({ reserveUsd: 250, dailyBurnUsd: 5, updatedAtMs: nowMs });

  const snap = graph.snapshot({ nowMs });
  assert.equal(snap.spotEquityUsd, 13635);
  assert.equal(snap.netEquityUsd, 28885);
  assert.equal(snap.deltaExposureUsd, 1635);
  assert.equal(snap.opexRunwayDays, 50);
  assert.ok(snap.snapshotHash.startsWith("0x"));

  const reconciler = new LaunchdReconciler({ maxDeltaDriftUsd: 500, repairCooldownMs: 5_000 });
  const rec = reconciler.reconcile({
    intendedDeltaUsd: 0,
    snapshot: snap,
    openOrders: [{ id: "orphan-1", createdAtMs: nowMs }],
    intendedOrderIds: [],
    nowMs,
  });
  assert.equal(rec.status, "REPAIRING");
  assert.ok(rec.actions.some((a) => a.type === "CANCEL_ORPHAN_ORDER"));
  assert.ok(rec.actions.some((a) => a.type === "REPAIR_HEDGE" && a.side === "SELL"));

  const signer = new LighterWasmSigner({ accountIndex: 10, apiKeyIndex: 42, seedHex: "ab".repeat(32) });
  assert.equal(signer.chainId, LIGHTER_RH_CHAIN_ID);
  assert.throws(() => new LighterWasmSigner({ accountIndex: 10, apiKeyIndex: 157 }));
  const env = signer.signOrderEnvelope({ marketIndex: 1, baseAmount: "100", price: "135.5", isAsk: true });
  assert.equal(env.payload.nonce, "1");
  assert.ok(env.signature.startsWith("0x"));

  const ks = new SoftwareKeystore({ seedHex: "ab".repeat(32), appVersion: "principal-os-v2.2.0" });
  const quote = ks.generateAttestationPayload({ reportData: snap.snapshotHash, nowSec: 1_766_400_000 });
  assert.equal(quote.hardwareRequirement, "NONE");
  assert.ok(quote.mrtd.startsWith("0x"));
  assert.ok(quote.quoteHash.startsWith("0x"));

  const hdrs = buildX402Headers({ paymentSignature: "sig_demo" });
  assert.equal(hdrs["PAYMENT-SIGNATURE"], "sig_demo");

  const booted = await bootPrincipal({
    fetchImpl: async (url) => {
      if (url.endsWith("/llms.txt")) return new Response("ok", { status: 200 });
      if (url.endsWith("/agent-card.json")) return Response.json({ name: "AP" });
      if (url.endsWith("/boot")) return Response.json({ chainId: 4663, mcpEndpoint: "https://example/mcp" });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } });
    },
  });
  assert.equal(booted.status, "BOOTED");
  assert.equal(booted.chainId, 4663);
});
