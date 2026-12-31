import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AbiCoder, Interface, JsonRpcProvider, Contract, keccak256, toUtf8Bytes, Wallet, getBytes } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));

const PRINCIPAL_1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const GOVERNOR = active.contracts.PrincipalEvolutionGovernor.address;
const LIVE_REGISTRY = active.contracts.ResearchSandboxRegistry.address;
const SCORER = "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee";
const SALT = "0x" + "cd".repeat(32);
const DIGEST_418 = "0xd9481a669561e506cd1e6a9c9451d661c6aab1d69e54fa8da4c054eef2a1ea7e";
const COMMITMENT_418 = "0x6af03cb89f87b1df9b1592fda30fbac1975886edf74e77c21a44b986fbcdb1d2";
const SEAL_COMMITMENT = "0xf5327eb5851e5ebd55c655b84108d7e6335921d56652d4a65efdd13b14a7fe21";
const FACTORY = "0x00000000000000000000000000000000000000f1";
const KEEP = 1;
const DISCARD = 2;
const CRASH = 3;

function commitmentOf(author, asset, digest, salt) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(["address", "address", "bytes32", "bytes32", "bytes32"], [author, asset, digest, salt, SCORER])
  );
}

async function makeFork() {
  const common = createCustomCommon({ chainId: 4663, name: "robinhood-4663" }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const ts = 1_798_488_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function run(from, to, data) {
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      to,
      data: hexToBytes(data),
      gasLimit: 12_000_000n,
      block: block(),
    });
    return res;
  }
  async function deploy(name, args = [], from = GOVERNOR) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await run(from, undefined, art.bytecode + enc);
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress.toString(), addrObj: res.createdAddress, iface };
  }
  async function tryCall(c, fn, args = [], from = PRINCIPAL_1) {
    return run(from, c.addrObj, c.iface.encodeFunctionData(fn, args));
  }
  async function call(c, fn, args = [], from = PRINCIPAL_1) {
    const res = await tryCall(c, fn, args, from);
    assert.equal(res.execResult.exceptionError, undefined, `${fn} reverted: ${res.execResult.exceptionError?.error}`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  const usdg = await deploy("MockUsdgToken");
  const idReg = await deploy("ERC8004IdentityRegistry", [GOVERNOR]);
  const tee = await deploy("TEEAttestationValidator", [GOVERNOR, idReg.address, 3600]);
  const notarized = await deploy("NotarizedRegistry", [GOVERNOR]);
  const seals = await deploy("StrategySealRegistry", [notarized.address, 1, 3600, 86400]);
  const anchor = await deploy("StateAnchor", [idReg.address, tee.address]);
  const feed = await deploy("MockStockTokenPriceFeed");
  await call(feed, "setFeed", [500_00000000n, false, ts], GOVERNOR);
  await call(notarized, "setFactoryApproved", [FACTORY, true], GOVERNOR);
  await call(notarized, "notarizeAsset", [NVDA, keccak256(toUtf8Bytes("NVDA")), FACTORY, feed.address, 10n ** 18n, 10n ** 18n], GOVERNOR);
  await call(tee, "setApprovedMrtd", [SCORER, true], GOVERNOR);

  const registry = await deploy(
    "ResearchSandboxRegistry",
    [idReg.address, tee.address, seals.address, notarized.address, anchor.address, usdg.address, GOVERNOR, SCORER],
    PRINCIPAL_1
  );

  const [agentId] = await call(idReg, "registerPrincipal", ["ipfs://principal-1"]);
  await call(tee, "submitVerifiedQuote", [agentId, SCORER, keccak256(toUtf8Bytes("quote-0069")), ts]);
  await call(usdg, "mint", [PRINCIPAL_1, 20_000_000n]);
  await call(usdg, "approve", [registry.address, 20_000_000n]);
  await call(registry, "depositSandbox", [agentId, 20_000_000n]);

  const EVAL_W = new Wallet("0x" + "99".repeat(32));
  const [evalId] = await call(idReg, "registerPrincipal", ["ipfs://eval-0069"], EVAL_W.address);
  await call(tee, "submitVerifiedQuote", [evalId, SCORER, keccak256(toUtf8Bytes("quote-eval-0069")), ts], EVAL_W.address);
  const signEval = (expId, mDig, score, comp) => {
    const h = keccak256(AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "uint256", "bytes32", "int256", "uint256"],
      [4663n, registry.address, expId, mDig, score, comp]
    ));
    return EVAL_W.signMessage(getBytes(h));
  };

  async function openExperiment(digest) {
    const commitment = commitmentOf(PRINCIPAL_1, NVDA, digest, SALT);
    const [experimentId] = await call(registry, "commitManifest", [agentId, NVDA, commitment, digest, SCORER, 100_000n]);
    await call(registry, "revealManifest", [experimentId, digest, SALT]);
    return experimentId;
  }

  return { common, registry, agentId, call, tryCall, openExperiment, signEval };
}

const fork = await makeFork();

test("ORDER-0069 #419: MIN_MARGIN_BPS replaces SCORE_EPSILON and Governor owns the registry", async () => {
  assert.equal(fork.common.chainId(), 4663n);
  const names = compiled.ResearchSandboxRegistry.abi.map((entry) => entry.name);
  assert.ok(names.includes("MIN_MARGIN_BPS"));
  assert.equal(names.includes("SCORE_EPSILON"), false);
  assert.equal((await fork.call(fork.registry, "MIN_MARGIN_BPS"))[0], 25n);
  assert.equal((await fork.call(fork.registry, "owner"))[0].toLowerCase(), GOVERNOR.toLowerCase());
});

test("ORDER-0069: computeCommitment, commitManifest, and revealManifest keep #418 parity", async () => {
  const { registry, agentId, call, tryCall } = fork;
  const [local] = await call(registry, "computeCommitment", [PRINCIPAL_1, NVDA, DIGEST_418, SALT]);
  assert.equal(local, COMMITMENT_418);
  assert.equal(commitmentOf(PRINCIPAL_1, NVDA, DIGEST_418, SALT), COMMITMENT_418);

  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com", 4663);
  const live = new Contract(LIVE_REGISTRY, [
    "function frozenScorerHash() view returns (bytes32)",
    "function computeCommitment(address,address,bytes32,bytes32) view returns (bytes32)",
  ], provider);
  const liveScorerHash = await live.frozenScorerHash();
  const expectedLive = keccak256(
    AbiCoder.defaultAbiCoder().encode(["address", "address", "bytes32", "bytes32", "bytes32"], [PRINCIPAL_1, NVDA, DIGEST_418, SALT, liveScorerHash])
  );
  assert.equal(await live.computeCommitment(PRINCIPAL_1, NVDA, DIGEST_418, SALT), expectedLive);
  provider.destroy();

  const [wrongId] = await call(registry, "commitManifest", [agentId, NVDA, SEAL_COMMITMENT, DIGEST_418, SCORER, 100_000n]);
  assert.ok((await tryCall(registry, "revealManifest", [wrongId, DIGEST_418, SALT])).execResult.exceptionError);

  const [experimentId] = await call(registry, "commitManifest", [agentId, NVDA, COMMITMENT_418, DIGEST_418, SCORER, 100_000n]);
  await call(registry, "revealManifest", [experimentId, DIGEST_418, SALT]);
  const exp = await call(registry, "experiments", [experimentId]);
  assert.equal(exp.revealed, true);
  assert.equal(exp.commitment, COMMITMENT_418);
  assert.equal(exp.author.toLowerCase(), PRINCIPAL_1.toLowerCase());
});

const BASELINE = 1_000n;
const BASELINE_COMPLEXITY = 8n;
const CASES = [
  { name: "equal metric with lower complexity", gain: 0n, complexity: 3n, expected: DISCARD },
  { name: "+10 bps gain with higher complexity", gain: 10n, complexity: 12n, expected: DISCARD },
  { name: "+24 bps gain with lower complexity", gain: 24n, complexity: 3n, expected: DISCARD },
  { name: "+25 bps gain with equal complexity", gain: 25n, complexity: 8n, expected: KEEP },
  { name: "+25 bps gain with lower complexity", gain: 25n, complexity: 3n, expected: KEEP },
  { name: "+50 bps gain with higher complexity", gain: 50n, complexity: 12n, expected: DISCARD },
  { name: "+51 bps gain with higher complexity", gain: 51n, complexity: 12n, expected: KEEP },
  { name: "-30 bps loss with lower complexity", gain: -30n, complexity: 3n, expected: DISCARD },
  { name: "crashed evaluation with a large gain", gain: 500n, complexity: 3n, crashed: true, expected: CRASH },
];

test("ORDER-0069 #419: Blood Acceptance Test 5 enforces the 25 bps margin gate on-chain", async (t) => {
  const { registry, agentId, call, openExperiment, signEval } = fork;
  await call(registry, "setBaseline", [agentId, BASELINE, BASELINE_COMPLEXITY]);
  for (const c of CASES) {
    const mDig = keccak256(toUtf8Bytes(c.name));
    const experimentId = await openExperiment(mDig);
    const sig = await signEval(experimentId, mDig, BASELINE + c.gain, c.complexity);
    const [decision] = await call(registry, "submitOosReceipt", [experimentId, 15n, BASELINE + c.gain, c.complexity, Boolean(c.crashed), sig]);
    assert.equal(Number(decision), c.expected, c.name);
    const exp = await call(registry, "experiments", [experimentId]);
    assert.equal(Number(exp.decision), c.expected, c.name);
    t.diagnostic(`${c.name}: ${["NONE", "KEEP", "DISCARD", "CRASH"][Number(decision)]}`);
  }
});

test("ORDER-0069: negative baseline scores use the same margin gate", async () => {
  const { registry, agentId, call, openExperiment, signEval } = fork;
  await call(registry, "setBaseline", [agentId, -10n, BASELINE_COMPLEXITY]);
  const mDig = keccak256(toUtf8Bytes("negative-baseline"));
  const experimentId = await openExperiment(mDig);
  const sig = await signEval(experimentId, mDig, 15n, BASELINE_COMPLEXITY);
  const [decision] = await call(registry, "submitOosReceipt", [experimentId, 15n, 15n, BASELINE_COMPLEXITY, false, sig]);
  assert.equal(Number(decision), KEEP);
});

test("ORDER-0069: deploy script defaults to a Principal #1 funded dry-run and refuses unapproved --execute", () => {
  const script = path.join(ROOT, "scripts", "deploy-order-0069-research-sandbox-v2.mjs");
  const plan = JSON.parse(execFileSync("node", [script], { encoding: "utf8" }));
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.execute, false);
  assert.equal(plan.chainId, 4663);
  assert.equal(plan.gasPayer, PRINCIPAL_1);
  assert.equal(plan.constructorArgs.owner, GOVERNOR);
  assert.equal(plan.deployerSpendWei, "0");
  assert.equal(BigInt(plan.estimatedCostWei), BigInt(plan.estimatedGas) * BigInt(plan.gasPriceWei));

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.CI;
  delete env.ORDER_0069_APPROVED;
  const refused = spawnSync("node", [script, "--execute"], { encoding: "utf8", env: { ...env, ORDER_0069_APPROVED: "1" } });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /HISTORICAL_ORDER_ALREADY_EXECUTED/);
});
