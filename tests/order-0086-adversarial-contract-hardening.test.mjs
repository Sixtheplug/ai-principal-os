import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, AbiCoder, keccak256, getBytes, toUtf8Bytes } from "ethers";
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
    "MockEthUsdFeed",
    "MockStockTokenPriceFeed",
    "MockArbSys",
    "MockArbGasInfo",
    "MockDataStreamsVerifier",
    "MockLighterDomain",
    "MockDcapVerifier",
    "OSTreasuryRouter",
    "ERC8004IdentityRegistry",
    "ERC8004ReputationRegistry",
    "TEEAttestationValidator",
    "NotarizedRegistry",
    "StrategySealRegistry",
    "StateAnchor",
    "AgoraFeed",
    "SubAgentEscrowDriverV2",
    "X402SettlementProofDriver",
    "PrincipalCreditBus",
    "ComputeStream",
    "EscrowArbitrator",
    "TaskOrderbook",
    "AtomicSubcontractEscrow",
    "UnderwritingSlashingVault",
    "ExternalGDPAccountant",
    "ResearchSandboxRegistry",
    "ProofCarryingArtifactRegistry",
    "EvolutionaryArchiveRegistry",
    "CloudLabMilestoneEscrow",
    "ReplicationBountyMarket",
    "SovereignIPRoyaltyVault",
    "PrincipalRiskKernel",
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
const coder = AbiCoder.defaultAbiCoder();

const W1 = new Wallet("0x1111111111111111111111111111111111111111111111111111111111111111");
const W2 = new Wallet("0x2222222222222222222222222222222222222222222222222222222222222222");
const W3 = new Wallet("0x3333333333333333333333333333333333333333333333333333333333333333");
const W4 = new Wallet("0x4444444444444444444444444444444444444444444444444444444444444444");
const GOVERNOR = "0xf5cf34dee6555606d33133859dd21508fcee016b";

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

  const usdg = await deploy("MockUsdgToken", []);
  const ethFeed = await deploy("MockEthUsdFeed", []);
  const treasury = await deploy("OSTreasuryRouter", [W1.address, usdg.addr, ethFeed.addr, 1_000_000_000_000n]);
  const identity = await deploy("ERC8004IdentityRegistry", [W1.address]);
  const tee = await deploy("TEEAttestationValidator", [W1.address, identity.addr, 86400n]);
  const dcap = await deploy("MockDcapVerifier", []);
  await send(tee, "setDcapVerifier", [dcap.addr]);
  const notarized = await deploy("NotarizedRegistry", [W1.address]);
  const anchor = await deploy("StateAnchor", [identity.addr, tee.addr]);
  const agora = await deploy("AgoraFeed", [identity.addr, tee.addr]);
  const rep = await deploy("ERC8004ReputationRegistry", [identity.addr, W1.address, W1.address, W1.address]);

  for (const w of [W1, W2, W3, W4]) {
    await send(usdg, "mint", [w.address, 100_000_000_000n]);
  }
  await send(identity, "registerPrincipal", ["ipfs://p1"], W1.address);
  await send(identity, "registerPrincipal", ["ipfs://p2"], W2.address);
  await send(identity, "registerPrincipal", ["ipfs://p3"], W3.address);
  const mrtd = keccak256(toUtf8Bytes("MRTD_V1"));
  await send(tee, "setApprovedMrtd", [mrtd, true], W1.address);
  await send(tee, "submitVerifiedQuote", [1n, mrtd, keccak256(toUtf8Bytes("q1")), ts], W1.address);
  await send(tee, "submitVerifiedQuote", [2n, mrtd, keccak256(toUtf8Bytes("q2")), ts], W2.address);
  await send(tee, "submitVerifiedQuote", [3n, mrtd, keccak256(toUtf8Bytes("q3")), ts], W3.address);

  return {
    vm,
    deploy,
    send,
    advanceTime: (sec) => { ts += BigInt(sec); },
    usdg,
    treasury,
    identity,
    tee,
    notarized,
    anchor,
    agora,
    rep,
  };
}

test("ORDER-0086 Track A (#529): EscrowArbitrator blocks employer and worker from voting on their own dispute", async () => {
  const env = await setupEnv();
  const arb = await env.deploy("EscrowArbitrator", [env.usdg.addr, env.treasury.addr, 10_000_000n, 1000n, 1n, 60n]);
  const book = await env.deploy("TaskOrderbook", [env.usdg.addr, env.treasury.addr, arb.addr]);
  assert.equal((await env.send(arb, "setTaskOrderbook", [book.addr])).ok, true);

  await env.send(env.usdg, "approve", [book.addr, 100_000_000n], W1.address);
  await env.send(book, "createTask", [keccak256(toUtf8Bytes("spec")), 10_000_000n, 3600n], W1.address);
  await env.send(book, "submitWork", [1n, keccak256(toUtf8Bytes("work"))], W2.address);
  await env.send(book, "dispute", [1n], W1.address);

  // Employer (W1), worker (W2), and independent juror (W3) all stake
  for (const w of [W1, W2, W3]) {
    await env.send(env.usdg, "approve", [arb.addr, 10_000_000n], w.address);
    await env.send(arb, "stake", [10_000_000n], w.address);
  }

  assert.equal((await env.send(arb, "castVote", [1n, false], W1.address)).ok, false, "employer cannot vote");
  assert.equal((await env.send(arb, "castVote", [1n, true], W2.address)).ok, false, "worker cannot vote");
  assert.equal((await env.send(arb, "castVote", [1n, true], W3.address)).ok, true, "independent juror can vote");
});

test("ORDER-0086 Track A (#524, #530): AtomicSubcontractEscrow rejects unrelated openJob callers and allows authorized lead", async () => {
  const env = await setupEnv();
  const escrowV2 = await env.deploy("SubAgentEscrowDriverV2", [env.usdg.addr, env.treasury.addr, env.identity.addr, W1.address, 1_000_000n]);
  const sub = await env.deploy("AtomicSubcontractEscrow", [env.usdg.addr, env.treasury.addr, escrowV2.addr, env.identity.addr, GOVERNOR]);

  await env.send(env.identity, "setAccountFactory", [W1.address], W1.address);
  await env.send(env.identity, "registerPrincipalFor", [sub.addr, "ipfs://sub"], W1.address);
  await env.send(env.usdg, "approve", [escrowV2.addr, 100_000_000n], W1.address);
  await env.send(escrowV2, "createEscrow", [4n, 50_000_000n, keccak256(toUtf8Bytes("s")), 3600n, 3n], W1.address);

  // Outsider W4 cannot hijack openJob(1)
  assert.equal((await env.send(sub, "openJob", [1n], W4.address)).ok, false, "unrelated caller blocked");
  // Authorized lead W1 (payer) succeeds
  assert.equal((await env.send(sub, "openJob", [1n], W1.address)).ok, true, "authorized lead opens job");
});

test("ORDER-0086 Track A (#532, #533, #534): UnderwritingSlashingVault provider consent, deliveryProofHash, and buyer cancelComputeStream", async () => {
  const env = await setupEnv();
  const stream = await env.deploy("ComputeStream", [env.usdg.addr]);
  const arb = await env.deploy("EscrowArbitrator", [env.usdg.addr, env.treasury.addr, 10_000_000n, 1000n, 1n, 60n]);
  const bus = await env.deploy("PrincipalCreditBus", [env.identity.addr, env.tee.addr, W1.address, env.usdg.addr, env.treasury.addr]);
  const vault = await env.deploy("UnderwritingSlashingVault", [env.usdg.addr, env.treasury.addr, env.identity.addr, env.rep.addr, arb.addr, bus.addr, stream.addr, 10_000n, 1_000_000n, 50_000_000_000n, GOVERNOR]);

  const start = 1_798_600_100n;
  const stop = 1_798_603_700n;
  await env.send(env.usdg, "approve", [vault.addr, 200_000_000n], W1.address);

  // Without provider consent, reserveCompute fails
  assert.equal((await env.send(vault, "reserveCompute", [W2.address, 10n, 100_000_000n, 500n, start, stop, 0n, "0x" + "00".repeat(65)], W1.address)).ok, false);

  // Provider W2 signs consent
  const offerHash = keccak256(coder.encode(
    ["uint256", "address", "address", "address", "uint256", "uint256", "uint256", "uint64", "uint64", "uint256"],
    [4663n, vault.addr, W1.address, W2.address, 10n, 100_000_000n, 500n, start, stop, 0n]
  ));
  const sig = await W2.signMessage(getBytes(offerHash));
  assert.equal((await env.send(vault, "reserveCompute", [W2.address, 10n, 100_000_000n, 500n, start, stop, 0n, sig], W1.address)).ok, true);

  // Zero deliveryProofHash fails (#534)
  assert.equal((await env.send(vault, "deliverCompute", [1n, "0x" + "00".repeat(32)], W2.address)).ok, false);
  const proofHash = keccak256(toUtf8Bytes("delivery-proof-1"));
  assert.equal((await env.send(vault, "deliverCompute", [1n, proofHash], W2.address)).ok, true);

  // Outsider cannot cancel; buyer W1 cancels and recovers unaccrued USDG (#533)
  assert.equal((await env.send(vault, "cancelComputeStream", [1n], W2.address)).ok, false);
  const before = (await env.send(env.usdg, "balanceOf", [W1.address])).decoded[0];
  assert.equal((await env.send(vault, "cancelComputeStream", [1n], W1.address)).ok, true);
  const after = (await env.send(env.usdg, "balanceOf", [W1.address])).decoded[0];
  assert.ok(after > before, "buyer received unaccrued refund");
});

test("ORDER-0086 Track A (#525, #526, #549, #550): ExternalGDPAccountant affiliate classification & verified cost receipts", async () => {
  const env = await setupEnv();
  const x402 = await env.deploy("X402SettlementProofDriver", [env.usdg.addr, env.treasury.addr]);
  const escrowV2 = await env.deploy("SubAgentEscrowDriverV2", [env.usdg.addr, env.treasury.addr, env.identity.addr, W1.address, 1_000_000n]);
  const gdp = await env.deploy("ExternalGDPAccountant", [x402.addr, escrowV2.addr, env.identity.addr, GOVERNOR]);

  // Settle an x402 payment from affiliate W4 -> provider W2 (W2 registers W4 as affiliate with W4 consent sig #571)
  const affStruct = keccak256(coder.encode(["uint256", "address", "address", "address"], [4663n, gdp.addr, W2.address, W4.address]));
  const affSig = await W4.signMessage(getBytes(affStruct));
  await env.send(gdp, "registerAffiliate", [W4.address, affSig], W2.address);
  await env.send(env.usdg, "approve", [x402.addr, 100_000_000n], W4.address);
  const inv = keccak256(toUtf8Bytes("x402-aff-1"));
  const xRes = await env.send(x402, "settleX402Payment", [W2.address, 10_000_000n, inv], W4.address);
  const pid = xRes.decoded[0];

  const receiptKey = keccak256(Buffer.concat([Buffer.from("X402"), getBytes(pid)]));
  const costHash = keccak256(toUtf8Bytes("cost-1"));
  // Unverified cost (>0 without sig) reverts (#550)
  assert.equal((await env.send(gdp, "recordX402Cycle", [pid, 100_000n, 0n, 0n, costHash, "0x"], W2.address)).ok, false);

  // Independent signer W3 signs cost receipt -> succeeds and classifies affiliate flow as internalVelocity (#549)
  const cStruct = keccak256(coder.encode(
    ["uint256", "address", "bytes32", "bytes32", "uint256", "uint256", "uint256"],
    [4663n, gdp.addr, receiptKey, costHash, 100_000n, 0n, 0n]
  ));
  const cSig = await W3.signMessage(getBytes(cStruct));
  assert.equal((await env.send(gdp, "recordX402Cycle", [pid, 100_000n, 0n, 0n, costHash, cSig], W2.address)).ok, true);
  const internalVel = (await env.send(gdp, "internalVelocityUsdg6", [])).decoded[0];
  const extInflow = (await env.send(gdp, "netExternalInflowUsdg6", [])).decoded[0];
  assert.equal(internalVel, 10_000_000n);
  assert.equal(extInflow, 0n);
});

test("ORDER-0086 Track A (#531, #537): ResearchSandboxRegistry final decisions and independent evaluator attestation", async () => {
  const env = await setupEnv();
  const seal = await env.deploy("StrategySealRegistry", [env.notarized.addr, 60n, 3600n, 86400]);
  const stock = await env.deploy("MockUsdgToken", []);
  const stockFeed = await env.deploy("MockStockTokenPriceFeed", []);
  assert.equal((await env.send(env.notarized, "setFactoryApproved", [W1.address, true], W1.address)).ok, true);
  assert.equal((await env.send(env.notarized, "notarizeAsset", [stock.addr, keccak256(toUtf8Bytes("NVDA")), W1.address, stockFeed.addr, 10n ** 18n, 10n ** 18n])).ok, true);
  const scorerHash = keccak256(toUtf8Bytes("FROZEN_SCORER_V1"));
  const sandbox = await env.deploy("ResearchSandboxRegistry", [env.identity.addr, env.tee.addr, seal.addr, env.notarized.addr, env.anchor.addr, env.usdg.addr, GOVERNOR, scorerHash]);

  await env.send(env.usdg, "approve", [sandbox.addr, 20_000_000n], W1.address);
  assert.equal((await env.send(sandbox, "depositSandbox", [1n, 20_000_000n], W1.address)).ok, true);
  assert.equal((await env.send(sandbox, "setBaseline", [1n, 100n, 10n], W1.address)).ok, true);

  const mDigest = keccak256(toUtf8Bytes("manifest-1"));
  const salt = keccak256(toUtf8Bytes("salt-1"));
  const commit = (await env.send(sandbox, "computeCommitment", [W1.address, stock.addr, mDigest, salt])).decoded[0];
  assert.equal((await env.send(sandbox, "commitManifest", [1n, stock.addr, commit, mDigest, scorerHash, 100_000n], W1.address)).ok, true);
  assert.equal((await env.send(sandbox, "revealManifest", [1n, mDigest, salt], W1.address)).ok, true);

  const evalHash = keccak256(coder.encode(["uint256", "address", "uint256", "bytes32", "int256", "uint256"], [4663n, sandbox.addr, 1n, mDigest, 150n, 10n]));
  // Self-attestation by author W1 rejected (#537)
  const selfSig = await W1.signMessage(getBytes(evalHash));
  assert.equal((await env.send(sandbox, "submitOosReceipt", [1n, 15n, 150n, 10n, false, selfSig], W1.address)).ok, false);

  // Independent attested evaluator W2 succeeds
  const evalSig = await W2.signMessage(getBytes(evalHash));
  assert.equal((await env.send(sandbox, "submitOosReceipt", [1n, 15n, 150n, 10n, false, evalSig], W1.address)).ok, true);
  // Second submission reverts DecisionAlreadyRecorded (#531)
  assert.equal((await env.send(sandbox, "submitOosReceipt", [1n, 15n, 200n, 10n, false, evalSig], W1.address)).ok, false);
});

test("ORDER-0086 Track B (#527, #535, #538, #539, #540, #542, #544): Vericoding, Archive, CloudLab, Replication & SovereignIP", async () => {
  const env = await setupEnv();
  const arb = await env.deploy("EscrowArbitrator", [env.usdg.addr, env.treasury.addr, 10_000_000n, 1000n, 1n, 60n]);
  const book = await env.deploy("TaskOrderbook", [env.usdg.addr, env.treasury.addr, arb.addr]);
  await env.send(arb, "setTaskOrderbook", [book.addr]);

  const proofReg = await env.deploy("ProofCarryingArtifactRegistry", [env.identity.addr, W1.address, env.anchor.addr, env.agora.addr, GOVERNOR]);
  const archive = await env.deploy("EvolutionaryArchiveRegistry", [proofReg.addr, W1.address, env.identity.addr, GOVERNOR]);
  const cloudLab = await env.deploy("CloudLabMilestoneEscrow", [env.usdg.addr, env.treasury.addr, W1.address, arb.addr, GOVERNOR]);
  const bounty = await env.deploy("ReplicationBountyMarket", [env.usdg.addr, env.treasury.addr, arb.addr, book.addr, W1.address, env.identity.addr, env.tee.addr, GOVERNOR]);
  const royalty = await env.deploy("SovereignIPRoyaltyVault", [env.usdg.addr, env.treasury.addr, proofReg.addr, GOVERNOR]);

  // #535: registerProofArtifact starts unverified
  const artD = keccak256(toUtf8Bytes("art"));
  const leanD = keccak256(toUtf8Bytes("lean"));
  const specH = keccak256(toUtf8Bytes("spec"));
  const pRes = await env.send(proofReg, "registerProofArtifact", [1n, artD, leanD, specH, "ipfs://proof", 0n], W1.address);
  const proofId = pRes.decoded[0];
  assert.equal((await env.send(proofReg, "isVerified", [proofId])).decoded[0], false);

  // #538: promoteCandidate blocked while unverified, and submitCandidate requires independent benchmarkSig
  const niche = keccak256(toUtf8Bytes("niche-1"));
  const bHash = keccak256(coder.encode(["uint256", "address", "uint256", "uint256", "bytes32", "bytes32", "bytes32", "int256"], [4663n, archive.addr, 1n, 0n, proofId, artD, niche, 100n]));
  assert.equal((await env.send(archive, "submitCandidate", [1n, 0n, proofId, artD, niche, 100n, await W1.signMessage(getBytes(bHash))], W1.address)).ok, false);
  assert.equal((await env.send(archive, "submitCandidate", [1n, 0n, proofId, artD, niche, 100n, await W2.signMessage(getBytes(bHash))], W1.address)).ok, true);
  assert.equal((await env.send(archive, "promoteCandidate", [1n], W1.address)).ok, false);

  // Verify proof via independent verifier W2
  const receiptH = keccak256(toUtf8Bytes("z3-ok"));
  const vHash = keccak256(coder.encode(["uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"], [4663n, proofReg.addr, proofId, leanD, specH, receiptH]));
  assert.equal((await env.send(proofReg, "verifyProofArtifact", [proofId, receiptH, await W2.signMessage(getBytes(vHash))], W2.address)).ok, true);
  assert.equal((await env.send(proofReg, "isVerified", [proofId])).decoded[0], true);
  assert.equal((await env.send(archive, "promoteCandidate", [1n], W1.address)).ok, true);

  // #544: SovereignIPRoyaltyVault blocks unrelated registrar W3, allows author W1
  assert.equal((await env.send(royalty, "registerLicense", [artD, proofId, 500, [W1.address], [10000]], W3.address)).ok, false);
  assert.equal((await env.send(royalty, "registerLicense", [artD, proofId, 500, [W1.address], [10000]], W1.address)).ok, true);

  // #527 & #542: CloudLabMilestoneEscrow requires labSig from provider W2
  await env.send(env.usdg, "approve", [cloudLab.addr, 10_000_000n], W1.address);
  await env.send(cloudLab, "createMilestone", [W2.address, specH, 10_000_000n, 1_800_000_000n], W1.address);
  const mDig = keccak256(toUtf8Bytes("assay-ok"));
  const labHash = keccak256(coder.encode(["uint256", "address", "uint256", "bytes32", "bytes32", "bool"], [4663n, cloudLab.addr, 1n, specH, mDig, true]));
  assert.equal((await env.send(cloudLab, "submitAssay", [1n, specH, mDig, true, await W1.signMessage(getBytes(labHash))], W1.address)).ok, false);
  assert.equal((await env.send(cloudLab, "submitAssay", [1n, specH, mDig, true, await W2.signMessage(getBytes(labHash))], W1.address)).ok, true);

  // #539 & #540: ReplicationBountyMarket authorBond + independent verifierSig + slashAuthorBond
  await env.send(env.usdg, "approve", [bounty.addr, 20_000_000n], W1.address);
  const cDig = keccak256(toUtf8Bytes("claim-1"));
  assert.equal((await env.send(bounty, "createBounty", [cDig, 10_000_000n, 1_800_000_000n, W1.address, 5_000_000n], W1.address)).ok, true);
  const evDig = keccak256(toUtf8Bytes("failed-replay"));
  const repHash = keccak256(coder.encode(["uint256", "address", "uint256", "bytes32", "bytes32", "int256", "int256"], [4663n, bounty.addr, 1n, cDig, evDig, 100n, 100n]));
  // Independent replicator W2 submits falsified replay signed by independent verifier W3
  assert.equal((await env.send(bounty, "submitAndSettleReplication", [1n, W2.address, evDig, 100n, 100n, await W3.signMessage(getBytes(repHash))], W2.address)).ok, true);
  // Author bond slashed to challenger W2
  assert.equal((await env.send(bounty, "slashAuthorBond", [1n, W2.address], W2.address)).ok, true);
});

test("ORDER-0086 Track C (#528): PrincipalRiskKernel releaseSubAgentOpExScoped enforces token and recipient bounds", async () => {
  const env = await setupEnv();
  const arbSys = await env.deploy("MockArbSys", []);
  const arbGas = await env.deploy("MockArbGasInfo", []);
  const ds = await env.deploy("MockDataStreamsVerifier", []);
  const ld = await env.deploy("MockLighterDomain", []);
  const kernel = await env.deploy("PrincipalRiskKernel", [
    W1.address, env.treasury.addr, W1.address, arbSys.addr, arbGas.addr,
    "0x0000000000000000000000000000000000000000", ld.addr, ds.addr,
    86400n, 0n,
    [300, 2000, 2000, 500, 0n, 0n, 1000n * 10n ** 18n, 3600, 86400, 5],
  ]);

  const tokenB = await env.deploy("MockUsdgToken", []);
  await env.send(env.usdg, "mint", [kernel.addr, 100_000_000n]);
  await env.send(tokenB, "mint", [kernel.addr, 100_000_000n]);

  const scope = keccak256(toUtf8Bytes("OPEX_SCOPE_1"));
  await env.send(kernel, "grantSubAgentSessionScoped", [W2.address, 1_800_000_000n, 100n * 10n ** 18n, scope, env.usdg.addr, W3.address], W1.address);

  // Wrong token or wrong recipient reverts
  assert.equal((await env.send(kernel, "releaseSubAgentOpExScoped", [tokenB.addr, W3.address, 1_000_000n, scope], W2.address)).ok, false);
  assert.equal((await env.send(kernel, "releaseSubAgentOpExScoped", [env.usdg.addr, W4.address, 1_000_000n, scope], W2.address)).ok, false);
  // Exact allowed token & recipient succeeds
  assert.equal((await env.send(kernel, "releaseSubAgentOpExScoped", [env.usdg.addr, W3.address, 1_000_000n, scope], W2.address)).ok, true);
});

test("ORDER-0086: deploy-order-0086-adversarial-hardening.mjs refuses --execute under NODE_TEST_CONTEXT", () => {
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "deploy-order-0086-adversarial-hardening.mjs"), "--execute"],
    { env: { ...process.env, ORDER_0086_APPROVED: "1" }, encoding: "utf8" }
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED/);
});
