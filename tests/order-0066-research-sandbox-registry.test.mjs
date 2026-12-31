import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, Wallet, AbiCoder, getBytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_ATTACKER = hexToBytes("0x" + "55".repeat(32));
const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);
const SCORER = "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee";
const SALT = "0x" + "cd".repeat(32);
const FACTORY = "0x00000000000000000000000000000000000000f1";

async function makeEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_ATTACKER]) {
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
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed: ${res.execResult.exceptionError?.error}`);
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

async function boot(env, { feedName = "MockStockTokenPriceFeed" } = {}) {
  const usdg = await env.deploy("MockUsdgToken");
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const tee = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address, 3600]);
  const gk = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const seals = await env.deploy("StrategySealRegistry", [gk.address, 1, 3600, 86400]);
  const anchor = await env.deploy("StateAnchor", [idReg.address, tee.address]);
  const feed = await env.deploy(feedName);
  if (feedName === "MockStockTokenPriceFeed") {
    await env.call(feed, "setFeed", [500_00000000n, false, env.now()]);
  } else {
    await env.call(feed, "setFeed", [2_000_00000000n, env.now()]);
  }
  await env.call(gk, "setFactoryApproved", [FACTORY, true]);
  await env.call(gk, "notarizeAsset", [usdg.address, keccak256(toUtf8Bytes("USDG")), FACTORY, feed.address, 10n ** 18n, 10n ** 18n]);
  const registry = await env.deploy("ResearchSandboxRegistry", [
    idReg.address,
    tee.address,
    seals.address,
    gk.address,
    anchor.address,
    usdg.address,
    ADDR_OWNER.toString(),
    SCORER,
  ]);
  await env.call(tee, "setApprovedMrtd", [SCORER, true]);
  return { usdg, idReg, tee, gk, seals, anchor, feed, registry };
}

async function attest(env, ctx, pk, addr, uri) {
  await env.call(ctx.idReg, "registerPrincipal", [uri], pk, addr);
  const agentId = (await env.view(ctx.idReg, "agentIdOf", [addr.toString()]))[0];
  await env.call(ctx.tee, "submitVerifiedQuote", [agentId, SCORER, keccak256(toUtf8Bytes(`quote-${agentId}-${env.now()}`)), env.now()], pk, addr);
  return agentId;
}

async function fund(env, ctx, pk, addr, agentId, amount = 20_000_000n) {
  await env.call(ctx.usdg, "mint", [addr.toString(), amount]);
  await env.call(ctx.usdg, "approve", [ctx.registry.address, amount], pk, addr);
  const res = await env.call(ctx.registry, "depositSandbox", [agentId, amount], pk, addr);
  assert.equal(res.execResult.exceptionError, undefined, "deposit failed");
}

function reverted(res) {
  return Boolean(res.execResult.exceptionError);
}

test("ORDER-0066: deploy script defaults to dry-run and refuses unapproved --execute", () => {
  const out = execFileSync("node", [path.join(ROOT, "scripts/deploy-order-0066-research-sandbox.mjs")], { encoding: "utf8" });
  const plan = JSON.parse(out);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.execute, false);
  assert.equal(plan.chainId, 4663);
  assert.throws(() => execFileSync("node", [path.join(ROOT, "scripts/deploy-order-0066-research-sandbox.mjs"), "--execute"], { stdio: "pipe" }));
});

test("ORDER-0066: caps, solvency floor, frozen scorer, OOS sessions, oracles, simplicity, promotions, risk, attestation", async () => {
  const env = await makeEnv();
  const ctx = await boot(env);
  const agentId = await attest(env, ctx, PK_P1, ADDR_P1, "ipfs://p1");
  await fund(env, ctx, PK_P1, ADDR_P1, agentId);
  await env.call(ctx.registry, "setBaseline", [agentId, 100n, 8n], PK_P1, ADDR_P1);

  const digest = keccak256(toUtf8Bytes("manifest-1"));
  const commitment = (await env.view(ctx.registry, "computeCommitment", [ADDR_P1.toString(), ctx.usdg.address, digest, SALT]))[0];

  const overCall = await env.call(ctx.registry, "commitManifest", [agentId, ctx.usdg.address, commitment, digest, SCORER, 500_001n], PK_P1, ADDR_P1);
  assert.equal(reverted(overCall), true, "max call budget must revert");

  const badScorer = await env.call(ctx.registry, "commitManifest", [agentId, ctx.usdg.address, commitment, digest, "0x" + "11".repeat(32), 100_000n], PK_P1, ADDR_P1);
  assert.equal(reverted(badScorer), true, "frozen scorer mismatch must revert");

  const unattestedId = await (async () => {
    await env.call(ctx.idReg, "registerPrincipal", ["ipfs://p2"], PK_P2, ADDR_P2);
    return (await env.view(ctx.idReg, "agentIdOf", [ADDR_P2.toString()]))[0];
  })();
  const unattested = await env.call(ctx.registry, "commitManifest", [unattestedId, ctx.usdg.address, commitment, digest, SCORER, 100_000n], PK_P2, ADDR_P2);
  assert.equal(reverted(unattested), true, "non-attested caller must revert");

  const attacker = await env.call(ctx.registry, "commitManifest", [agentId, ctx.usdg.address, commitment, digest, SCORER, 100_000n], PK_ATTACKER, ADDR_ATTACKER);
  assert.equal(reverted(attacker), true, "non-principal caller must revert");

  const okCommit = await env.call(ctx.registry, "commitManifest", [agentId, ctx.usdg.address, commitment, digest, SCORER, 100_000n], PK_P1, ADDR_P1);
  assert.equal(reverted(okCommit), false, "valid commit should succeed");
  const experimentId = 1n;

  const revealed = await env.call(ctx.registry, "revealManifest", [experimentId, digest, SALT], PK_P1, ADDR_P1);
  assert.equal(reverted(revealed), false, "reveal should succeed");

  await attest(env, ctx, PK_P2, ADDR_P2, "ipfs://p2");
  const coder66 = AbiCoder.defaultAbiCoder();
  const signEval66 = async (expId, mDig, score, comp) => {
    const h = keccak256(coder66.encode(
      ["uint256", "address", "uint256", "bytes32", "int256", "uint256"],
      [1n, ctx.registry.address, expId, mDig, score, comp]
    ));
    return new Wallet("0x" + Buffer.from(PK_P2).toString("hex")).signMessage(getBytes(h));
  };

  const shortOos = await env.call(ctx.registry, "submitOosReceipt", [experimentId, 14n, 120n, 3n, false, await signEval66(experimentId, digest, 120n, 3n)], PK_P1, ADDR_P1);
  assert.equal(reverted(shortOos), true, "<15 sessions must revert");

  const decided = await env.call(ctx.registry, "submitOosReceipt", [experimentId, 15n, 125n, 3n, false, await signEval66(experimentId, digest, 125n, 3n)], PK_P1, ADDR_P1);
  assert.equal(reverted(decided), false, "15-session receipt should succeed");
  const exp = await env.view(ctx.registry, "experiments", [experimentId]);
  assert.equal(Number(exp.decision), 1, "a 25 bps gain with lower complexity should KEEP");

  const loosen = await env.call(ctx.registry, "proposePromotion", [experimentId, 301n, 2000n], PK_P1, ADDR_P1);
  assert.equal(reverted(loosen), true, "risk loosening must revert");

  const propose = await env.call(ctx.registry, "proposePromotion", [experimentId, 300n, 2000n], PK_P1, ADDR_P1);
  assert.equal(reverted(propose), false);
  const early = await env.call(ctx.registry, "activatePromotion", [experimentId], PK_P1, ADDR_P1);
  assert.equal(reverted(early), true, "timelock must hold");
  env.advance(86400);
  await env.call(ctx.feed, "setFeed", [500_00000000n, false, env.now()]);
  const act1 = await env.call(ctx.registry, "activatePromotion", [experimentId], PK_P1, ADDR_P1);
  assert.equal(reverted(act1), false, "first promotion should activate");

  async function keepAndPromote(n) {
    const d = keccak256(toUtf8Bytes(`manifest-${n}`));
    const cmt = (await env.view(ctx.registry, "computeCommitment", [ADDR_P1.toString(), ctx.usdg.address, d, SALT]))[0];
    const c = await env.call(ctx.registry, "commitManifest", [agentId, ctx.usdg.address, cmt, d, SCORER, 100_000n], PK_P1, ADDR_P1);
    assert.equal(reverted(c), false, `commit ${n} failed`);
    const id = BigInt(n);
    assert.equal(reverted(await env.call(ctx.registry, "revealManifest", [id, d, SALT], PK_P1, ADDR_P1)), false);
    assert.equal(reverted(await env.call(ctx.registry, "submitOosReceipt", [id, 15n, 130n, 2n, false, await signEval66(id, d, 130n, 2n)], PK_P1, ADDR_P1)), false);
    assert.equal(reverted(await env.call(ctx.registry, "proposePromotion", [id, 250n, 1500n], PK_P1, ADDR_P1)), false);
    env.advance(86400);
    await env.call(ctx.feed, "setFeed", [500_00000000n, false, env.now()]);
    return env.call(ctx.registry, "activatePromotion", [id], PK_P1, ADDR_P1);
  }

  const act2 = await keepAndPromote(2);
  assert.equal(reverted(act2), false, "second weekly promotion should succeed");
  const act3 = await keepAndPromote(3);
  assert.equal(reverted(act3), true, "third weekly promotion must revert");

  const digestAnchor = await env.view(ctx.registry, "anchorResultDigest", [experimentId]);
  assert.equal(digestAnchor.agentId, agentId);
  assert.match(digestAnchor.digest, /^0x[0-9a-f]{64}$/);
});

test("ORDER-0066: solvency floor, daily/experiment caps, paused oracle, and plain Chainlink aggregator", async () => {
  const env = await makeEnv();
  const ctx = await boot(env);
  const agentId = await attest(env, ctx, PK_P1, ADDR_P1, "ipfs://p1-floor");
  await env.call(ctx.usdg, "mint", [ADDR_P1.toString(), 5_100_000n]);
  await env.call(ctx.usdg, "approve", [ctx.registry.address, 5_100_000n], PK_P1, ADDR_P1);
  await env.call(ctx.registry, "depositSandbox", [agentId, 5_100_000n], PK_P1, ADDR_P1);
  const digest = keccak256(toUtf8Bytes("floor"));
  const commitment = (await env.view(ctx.registry, "computeCommitment", [ADDR_P1.toString(), ctx.usdg.address, digest, SALT]))[0];
  const floor = await env.call(ctx.registry, "commitManifest", [agentId, ctx.usdg.address, commitment, digest, SCORER, 200_000n], PK_P1, ADDR_P1);
  assert.equal(reverted(floor), true, "solvency floor breach must revert");

  const env2 = await makeEnv();
  const ctx2 = await boot(env2);
  const id2 = await attest(env2, ctx2, PK_P1, ADDR_P1, "ipfs://p1-caps");
  await fund(env2, ctx2, PK_P1, ADDR_P1, id2, 40_000_000n);
  for (let i = 1; i <= 12; i++) {
    const d = keccak256(toUtf8Bytes(`day-${i}`));
    const cmt = (await env2.view(ctx2.registry, "computeCommitment", [ADDR_P1.toString(), ctx2.usdg.address, d, SALT]))[0];
    const res = await env2.call(ctx2.registry, "commitManifest", [id2, ctx2.usdg.address, cmt, d, SCORER, 100_000n], PK_P1, ADDR_P1);
    assert.equal(reverted(res), false, `experiment ${i} should pass`);
  }
  const d13 = keccak256(toUtf8Bytes("day-13"));
  const c13 = (await env2.view(ctx2.registry, "computeCommitment", [ADDR_P1.toString(), ctx2.usdg.address, d13, SALT]))[0];
  const overDay = await env2.call(ctx2.registry, "commitManifest", [id2, ctx2.usdg.address, c13, d13, SCORER, 100_000n], PK_P1, ADDR_P1);
  assert.equal(reverted(overDay), true, "13th experiment must revert");

  await ctx2.feed && env2.call(ctx2.feed, "setFeed", [500_00000000n, true, env2.now()]);
  const pausedDigest = keccak256(toUtf8Bytes("paused"));
  const pausedC = (await env2.view(ctx2.registry, "computeCommitment", [ADDR_P1.toString(), ctx2.usdg.address, pausedDigest, SALT]))[0];
  env2.advance(86400);
  const paused = await env2.call(ctx2.registry, "commitManifest", [id2, ctx2.usdg.address, pausedC, pausedDigest, SCORER, 100_000n], PK_P1, ADDR_P1);
  assert.equal(reverted(paused), true, "paused oracle must revert");

  const env3 = await makeEnv();
  const ctx3 = await boot(env3, { feedName: "MockEthUsdFeed" });
  const id3 = await attest(env3, ctx3, PK_P1, ADDR_P1, "ipfs://p1-plain");
  await fund(env3, ctx3, PK_P1, ADDR_P1, id3);
  const dPlain = keccak256(toUtf8Bytes("plain"));
  const cPlain = (await env3.view(ctx3.registry, "computeCommitment", [ADDR_P1.toString(), ctx3.usdg.address, dPlain, SALT]))[0];
  const plain = await env3.call(ctx3.registry, "commitManifest", [id3, ctx3.usdg.address, cPlain, dPlain, SCORER, 100_000n], PK_P1, ADDR_P1);
  assert.equal(reverted(plain), false, "plain Chainlink aggregator without oraclePaused must succeed");
});
