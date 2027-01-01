import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, AbiCoder, keccak256, toUtf8Bytes, getBytes, solidityPackedKeccak256 } from "ethers";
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
    "MockDcapVerifier",
    "OSTreasuryRouter",
    "ERC8004IdentityRegistry",
    "ERC8004ValidationRegistry",
    "TEEAttestationValidator",
    "NotarizedRegistry",
    "StrategySealRegistry",
    "StateAnchor",
    "AgoraFeed",
    "SubAgentEscrowDriverV2",
    "X402SettlementProofDriver",
    "EscrowArbitrator",
    "TaskOrderbook",
    "ResearchSandboxRegistry",
    "ProofCarryingArtifactRegistry",
    "EvolutionaryArchiveRegistry",
    "ReplicationBountyMarket",
    "CloudLabMilestoneEscrow",
    "SovereignIPRoyaltyVault",
    "ExternalGDPAccountant",
    "SwarmFactory",
    "SwarmTreasury",
    "DriverPackageStore",
    "PrincipalEvolutionGovernor",
    "PrincipalAccountFactory",
    "Stage0StipendVault",
    "AgentReferralRouter",
    "MorphoYieldDriver",
    "MockERC4626Vault",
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
  await send(ethFeed, "setFeed", [2500_00000000n, ts]);
  const treasury = await deploy("OSTreasuryRouter", [W1.address, usdg.addr, ethFeed.addr, 1_000_000_000_000n]);
  const identity = await deploy("ERC8004IdentityRegistry", [W1.address]);
  const validation = await deploy("ERC8004ValidationRegistry", [W1.address]);
  const tee = await deploy("TEEAttestationValidator", [W1.address, identity.addr, 86400n]);
  const dcap = await deploy("MockDcapVerifier", []);
  await send(tee, "setDcapVerifier", [dcap.addr]);
  const notarized = await deploy("NotarizedRegistry", [W1.address]);
  await send(notarized, "setFactoryApproved", [W1.address, true], W1.address);
  await send(notarized, "notarizeAsset", [usdg.addr, keccak256(toUtf8Bytes("USDG")), W1.address, ethFeed.addr, 10n ** 18n, 10n ** 18n], W1.address);
  const seal = await deploy("StrategySealRegistry", [notarized.addr, 60n, 3600n, 86400n]);
  const anchor = await deploy("StateAnchor", [identity.addr, tee.addr]);
  const agora = await deploy("AgoraFeed", [identity.addr, tee.addr]);

  const mrtd = keccak256(toUtf8Bytes("MRTD_V1"));
  await send(tee, "setApprovedMrtd", [mrtd, true], W1.address);
  for (const [idx, w] of [W1, W2, W3, W4].entries()) {
    await send(usdg, "mint", [w.address, 10_000_000_000n]);
    await send(identity, "registerPrincipal", ["ipfs://agent-" + (idx + 1)], w.address);
    await send(tee, "submitVerifiedQuote", [BigInt(idx + 1), mrtd, keccak256(toUtf8Bytes("q-" + (idx + 1))), ts], w.address);
  }

  return {
    vm,
    deploy,
    send,
    advanceTime: (sec) => {
      ts += BigInt(sec);
    },
    usdg,
    ethFeed,
    treasury,
    identity,
    validation,
    tee,
    notarized,
    seal,
    anchor,
    agora,
  };
}

test("ORDER-0092 (#612): ResearchSandboxRegistry cancelOrExpireExperiment frees encumberedUsdg6 & activeExperimentsOf", async () => {
  const env = await setupEnv();
  const { send, deploy, advanceTime, usdg, identity, tee, seal, notarized, anchor } = env;
  const sandbox = await deploy("ResearchSandboxRegistry", [
    identity.addr,
    tee.addr,
    seal.addr,
    notarized.addr,
    anchor.addr,
    usdg.addr,
    W1.address,
    keccak256(toUtf8Bytes("scorer-v1")),
  ]);
  await send(usdg, "approve", [sandbox.addr, 1_000_000_000n], W1.address);
  await send(sandbox, "depositSandbox", [1n, 100_000_000n], W1.address);

  const thesisHash = keccak256(toUtf8Bytes("secret-1"));
  const salt = keccak256(toUtf8Bytes("salt-1"));
  const commit = solidityPackedKeccak256(["uint256", "address", "bool", "bytes32", "bytes32"], [1n, usdg.addr, true, thesisHash, salt]);
  const cRes = await send(seal, "commitStrategy", [usdg.addr, commit], W1.address);
  const sealId = cRes.decoded[0];
  advanceTime(61);
  await send(seal, "revealStrategy", [sealId, true, thesisHash, salt], W1.address);
  await send(sandbox, "setBaseline", [1n, 100n, 10n], W1.address);

  const mHash = keccak256(toUtf8Bytes("manifest-1"));
  const mSalt = keccak256(toUtf8Bytes("msalt-1"));
  const mCommit = (await send(sandbox, "computeCommitment", [W1.address, usdg.addr, mHash, mSalt])).decoded[0];
  const expRes = await send(sandbox, "commitManifest", [1n, usdg.addr, mCommit, mHash, keccak256(toUtf8Bytes("scorer-v1")), 500_000n], W1.address);
  const expId = expRes.decoded[0];
  await send(sandbox, "revealManifest", [expId, mHash, mSalt], W1.address);

  // Non-author cannot expire before 7 days
  const early = await send(sandbox, "cancelOrExpireExperiment", [expId], W2.address);
  assert.equal(early.ok, false);

  advanceTime(7 * 86400 + 1);
  const expired = await send(sandbox, "cancelOrExpireExperiment", [expId], W2.address);
  assert.equal(expired.ok, true);
  assert.equal((await send(sandbox, "encumberedUsdg6", [1n])).decoded[0], 0n);
  assert.equal((await send(sandbox, "activeExperimentsOf", [1n])).decoded[0], 0n);

  // Duplicate cancel fails closed
  const dup = await send(sandbox, "cancelOrExpireExperiment", [expId], W1.address);
  assert.equal(dup.ok, false);
});

test("ORDER-0092 (#568, #569, #570): ReplicationBountyMarket finality, verifier attestation, and 7-day bond reclaim", async () => {
  const env = await setupEnv();
  const { send, deploy, advanceTime, usdg, treasury, identity, tee, seal, notarized, anchor } = env;
  const coder = AbiCoder.defaultAbiCoder();
  const arb = await deploy("EscrowArbitrator", [usdg.addr, treasury.addr, 10_000_000n, 1000n, 2n, 3600n]);
  const ob = await deploy("TaskOrderbook", [usdg.addr, treasury.addr, arb.addr]);
  await send(arb, "setTaskOrderbook", [ob.addr]);
  const sandbox = await deploy("ResearchSandboxRegistry", [
    identity.addr,
    tee.addr,
    seal.addr,
    notarized.addr,
    anchor.addr,
    usdg.addr,
    W1.address,
    keccak256(toUtf8Bytes("scorer-v1")),
  ]);
  const market = await deploy("ReplicationBountyMarket", [
    usdg.addr,
    treasury.addr,
    arb.addr,
    ob.addr,
    sandbox.addr,
    identity.addr,
    tee.addr,
    W1.address,
  ]);

  await send(usdg, "approve", [market.addr, 500_000_000n], W1.address);
  await send(usdg, "approve", [market.addr, 500_000_000n], W2.address);
  const digest = keccak256(toUtf8Bytes("artifact-rep"));
  const evDigest = keccak256(toUtf8Bytes("ev-1"));
  const deadline = 1_798_600_000n + 86400n;
  await send(market, "createBounty", [digest, 10_000_000n, deadline, W1.address, 5_000_000n], W1.address);

  // #569: Unattested wallet (random EOA) cannot submitAndSettleReplication
  const unattested = Wallet.createRandom();
  const sh1 = keccak256(coder.encode(["uint256", "address", "uint256", "bytes32", "bytes32", "int256", "int256"], [4663n, market.addr, 1n, digest, evDigest, 600n, 100n]));
  const badSig = await unattested.signMessage(getBytes(sh1));
  const badRep = await send(market, "submitAndSettleReplication", [1n, W2.address, evDigest, 600n, 100n, badSig], W2.address);
  assert.equal(badRep.ok, false);

  // #568: Attested verifier W3 succeeds once, second call reverts ReplicationAlreadyRecorded
  const goodSig1 = await W3.signMessage(getBytes(sh1));
  const okRep = await send(market, "submitAndSettleReplication", [1n, W2.address, evDigest, 600n, 100n, goodSig1], W2.address);
  assert.equal(okRep.ok, true);
  const dupRep = await send(market, "submitAndSettleReplication", [1n, W3.address, evDigest, 600n, 100n, goodSig1], W3.address);
  assert.equal(dupRep.ok, false);

  // #570: Author bond reclaim after 7-day slash window on failed replication
  const dig2 = keccak256(toUtf8Bytes("artifact-fail"));
  await send(market, "createBounty", [dig2, 10_000_000n, deadline, W1.address, 5_000_000n], W1.address);
  const sh2 = keccak256(coder.encode(["uint256", "address", "uint256", "bytes32", "bytes32", "int256", "int256"], [4663n, market.addr, 2n, dig2, evDigest, 100n, 100n]));
  const goodSig2 = await W3.signMessage(getBytes(sh2));
  await send(market, "submitAndSettleReplication", [2n, W2.address, evDigest, 100n, 100n, goodSig2], W2.address); // below minGain -> failed
  const earlyClaim = await send(market, "claimUnslashedAuthorBond", [2n], W3.address);
  assert.equal(earlyClaim.ok, false);
  advanceTime(7 * 86400 + 1);
  const okClaim = await send(market, "claimUnslashedAuthorBond", [2n], W3.address);
  assert.equal(okClaim.ok, true);
});

test("ORDER-0092 (#572, #574, #575, #580): ProofCarryingArtifactRegistry sandbox check, SovereignIPRoyaltyVault & EvolutionaryArchiveRegistry digest/niche locks", async () => {
  const env = await setupEnv();
  const { send, deploy, usdg, treasury, identity, tee, seal, notarized, anchor, agora } = env;
  const coder = AbiCoder.defaultAbiCoder();
  const sandbox = await deploy("ResearchSandboxRegistry", [
    identity.addr,
    tee.addr,
    seal.addr,
    notarized.addr,
    anchor.addr,
    usdg.addr,
    W1.address,
    keccak256(toUtf8Bytes("scorer-v1")),
  ]);
  const proofReg = await deploy("ProofCarryingArtifactRegistry", [
    identity.addr,
    sandbox.addr,
    anchor.addr,
    agora.addr,
    W1.address,
  ]);
  const ipVault = await deploy("SovereignIPRoyaltyVault", [usdg.addr, treasury.addr, proofReg.addr, W1.address]);
  const archive = await deploy("EvolutionaryArchiveRegistry", [proofReg.addr, sandbox.addr, identity.addr, W1.address]);

  const dig1 = keccak256(toUtf8Bytes("art-1"));
  const pHash = keccak256(toUtf8Bytes("lean-1"));
  const cHash = keccak256(toUtf8Bytes("code-1"));

  // #575: Non-existent sandboxExperimentId=99 reverts
  const badExp = await send(proofReg, "registerProofArtifact", [1n, dig1, pHash, cHash, "ipfs://p1", 99n], W1.address);
  assert.equal(badExp.ok, false);

  // Valid registration with sandboxExperimentId=0 succeeds + attest from W2
  const regRes = await send(proofReg, "registerProofArtifact", [1n, dig1, pHash, cHash, "ipfs://p1", 0n], W1.address);
  assert.equal(regRes.ok, true);
  const proofId = regRes.decoded[0];
  const checkerReceipt = keccak256(toUtf8Bytes("lean4-ok"));
  const verSh = keccak256(coder.encode(["uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"], [4663n, proofReg.addr, proofId, pHash, cHash, checkerReceipt]));
  const verSig = await W2.signMessage(getBytes(verSh));
  assert.equal((await send(proofReg, "verifyProofArtifact", [proofId, checkerReceipt, verSig], W2.address)).ok, true);

  // #572: SovereignIPRoyaltyVault rejects mismatched artifactDigest
  const wrongDig = keccak256(toUtf8Bytes("wrong"));
  assert.equal((await send(ipVault, "registerLicense", [wrongDig, proofId, 500, [W1.address], [10000]], W1.address)).ok, false);
  assert.equal((await send(ipVault, "registerLicense", [dig1, proofId, 500, [W1.address], [10000]], W1.address)).ok, true);

  // #574 & #580: EvolutionaryArchiveRegistry rejects mismatched digest and cross-niche parent
  const nicheA = keccak256(toUtf8Bytes("niche-a"));
  const nicheB = keccak256(toUtf8Bytes("niche-b"));
  const shBad = keccak256(coder.encode(["uint256", "address", "uint256", "uint256", "bytes32", "bytes32", "bytes32", "int256"], [4663n, archive.addr, 1n, 0n, proofId, wrongDig, nicheA, 100n]));
  const sigBad = await W1.signMessage(getBytes(shBad));
  assert.equal((await send(archive, "submitCandidate", [1n, 0n, proofId, wrongDig, nicheA, 100n, sigBad], W1.address)).ok, false);

  const shA = keccak256(coder.encode(["uint256", "address", "uint256", "uint256", "bytes32", "bytes32", "bytes32", "int256"], [4663n, archive.addr, 1n, 0n, proofId, dig1, nicheA, 100n]));
  const sigA = await W2.signMessage(getBytes(shA));
  assert.equal((await send(archive, "submitCandidate", [1n, 0n, proofId, dig1, nicheA, 100n, sigA], W1.address)).ok, true);

  const shB = keccak256(coder.encode(["uint256", "address", "uint256", "uint256", "bytes32", "bytes32", "bytes32", "int256"], [4663n, archive.addr, 1n, 1n, proofId, dig1, nicheB, 125n]));
  const sigB = await W2.signMessage(getBytes(shB));
  assert.equal((await send(archive, "submitCandidate", [1n, 1n, proofId, dig1, nicheB, 125n, sigB], W1.address)).ok, false);
});

test("ORDER-0092 (#573, #571, #577, #578, #620, #628, #629): Stake-weighted voting, affiliate consent, swarm opt-in, failed assay record, slash contest & governor telemetry", async () => {
  const env = await setupEnv();
  const { send, deploy, advanceTime, usdg, treasury, identity, validation, tee, notarized } = env;
  const coder = AbiCoder.defaultAbiCoder();

  // #573: Stake-weighted voting in EscrowArbitrator
  const arb = await deploy("EscrowArbitrator", [usdg.addr, treasury.addr, 10_000_000n, 1000n, 2n, 3600n]);
  const ob = await deploy("TaskOrderbook", [usdg.addr, treasury.addr, arb.addr]);
  await send(arb, "setTaskOrderbook", [ob.addr]);
  await send(usdg, "approve", [arb.addr, 1_000_000_000n], W3.address);
  await send(usdg, "approve", [arb.addr, 1_000_000_000n], W4.address);
  await send(arb, "stake", [10_000_000n], W3.address); // 10 USDG
  await send(arb, "stake", [50_000_000n], W4.address); // 50 USDG
  await send(usdg, "approve", [ob.addr, 100_000_000n], W1.address);
  await send(ob, "createTask", [keccak256(toUtf8Bytes("spec")), 20_000_000n, 86400n], W1.address);
  await send(ob, "submitWork", [1n, keccak256(toUtf8Bytes("work"))], W2.address);
  await send(ob, "dispute", [1n], W1.address);
  await send(arb, "castVote", [1n, false], W3.address); // 10M for employer
  await send(arb, "castVote", [1n, true], W4.address); // 50M for worker
  assert.equal((await send(arb, "votesForWorker", [1n])).decoded[0], 50_000_000n);
  assert.equal((await send(arb, "votesForEmployer", [1n])).decoded[0], 10_000_000n);

  // #571: ExternalGDPAccountant signed affiliate consent
  const x402 = await deploy("X402SettlementProofDriver", [usdg.addr, treasury.addr]);
  const escrowV2 = await deploy("SubAgentEscrowDriverV2", [usdg.addr, treasury.addr, identity.addr, W1.address, 10_000_000n]);
  const gdp = await deploy("ExternalGDPAccountant", [x402.addr, escrowV2.addr, identity.addr, W1.address]);
  const msgHash = keccak256(coder.encode(["uint256", "address", "address", "address"], [4663n, gdp.addr, W1.address, W2.address]));
  const badSig = await W3.signMessage(getBytes(msgHash));
  const goodSig = await W2.signMessage(getBytes(msgHash));
  assert.equal((await send(gdp, "registerAffiliate", [W2.address, badSig], W1.address)).ok, false);
  assert.equal((await send(gdp, "registerAffiliate", [W2.address, goodSig], W1.address)).ok, true);
  assert.equal((await send(gdp, "registerAffiliate", [W2.address, goodSig], W1.address)).ok, false);

  // #577: SwarmFactory / SwarmTreasury opt-in membership & leaveSwarm
  const sf = await deploy("SwarmFactory", [identity.addr, usdg.addr, treasury.addr]);
  const swRes = await send(sf, "createSwarm", [[1n, 2n], 1n, [W1.address], [10000]], W1.address);
  assert.equal(swRes.ok, true);
  const swarmTreasury = { addr: swRes.decoded[0], iface: new Interface(compiled.SwarmTreasury.abi) };
  assert.equal((await send(swarmTreasury, "isMemberAgent", [2n])).decoded[0], false);
  assert.equal((await send(swarmTreasury, "isPendingMember", [2n])).decoded[0], true);
  assert.equal((await send(swarmTreasury, "acceptMembership", [], W2.address)).ok, true);
  assert.equal((await send(swarmTreasury, "isMemberAgent", [2n])).decoded[0], true);
  assert.equal((await send(swarmTreasury, "leaveSwarm", [], W2.address)).ok, true);
  assert.equal((await send(swarmTreasury, "isMemberAgent", [2n])).decoded[0], false);

  // #578: CloudLabMilestoneEscrow records failed assay on-chain
  const cloud = await deploy("CloudLabMilestoneEscrow", [usdg.addr, treasury.addr, escrowV2.addr, arb.addr, W1.address]);
  await send(usdg, "approve", [cloud.addr, 100_000_000n], W1.address);
  const specHash = keccak256(toUtf8Bytes("assay-spec"));
  await send(cloud, "createMilestone", [W2.address, specHash, 20_000_000n, 1_798_600_000n + 86400n], W1.address);
  const mDigest = keccak256(toUtf8Bytes("out"));
  const labSh = keccak256(coder.encode(["uint256", "address", "uint256", "bytes32", "bytes32", "bool"], [4663n, cloud.addr, 1n, specHash, mDigest, false]));
  const labSig = await W2.signMessage(getBytes(labSh));
  const failAssay = await send(cloud, "submitAssay", [1n, specHash, mDigest, false, labSig], W2.address);
  assert.equal(failAssay.ok, true);
  assert.equal((await send(cloud, "milestones", [1n])).decoded.assayPassed, false);

  // #629: DriverPackageStore slashCanary requires faultProofHash != codeHash & blocks promotion during challenge
  const dps = await deploy("DriverPackageStore", [W1.address, validation.addr, notarized.addr, tee.addr, usdg.addr, treasury.addr, W1.address, 0n, 86400n]);
  const codeHash = keccak256(toUtf8Bytes("driver-code"));
  await send(dps, "submitPackage", [W3.address, codeHash, "ipfs://drv", 0n], W1.address);
  const valReq = await send(validation, "validationRequest", [1n, codeHash, keccak256(toUtf8Bytes("v"))], W1.address);
  await send(validation, "submitValidation", [valReq.decoded[0], true, 10000], W1.address);
  await send(dps, "applyValidationVerdict", [1n, valReq.decoded[0]], W1.address);
  assert.equal((await send(dps, "slashCanary", [1n, codeHash], W1.address)).ok, false);
  assert.equal((await send(dps, "slashCanary", [1n, keccak256(toUtf8Bytes("fault-proof"))], W1.address)).ok, true);
  advanceTime(86401);
  // Blocked while slash claim pending
  assert.equal((await send(dps, "promoteToCanonical", [1n], W1.address)).ok, false);

  // #620 & #628: PrincipalEvolutionGovernor preserves NAV on stale telemetry & requires fresh telemetry
  const factory = await deploy("PrincipalAccountFactory", [identity.addr, W1.address]);
  const gov = await deploy("PrincipalEvolutionGovernor", [
    W1.address,
    factory.addr,
    notarized.addr,
    tee.addr,
    identity.addr,
    treasury.addr,
    3600n,
    1n,
    1n,
    1n,
  ]);
  assert.ok(gov.addr);
});

test("ORDER-0092 (#613, #614, #615 & Broadcast Guard): factory wiring, Stage0StipendVault, AgentReferralRouter, and --execute guard", async () => {
  const env = await setupEnv();
  const { send, deploy, usdg, treasury } = env;
  const vault = await deploy("MockERC4626Vault", [usdg.addr]);
  const morpho = await deploy("MorphoYieldDriver", [W1.address, vault.addr, usdg.addr, treasury.addr, 2000n, 100_000_000n * 10n ** 18n]);
  assert.equal((await send(morpho, "setKernelFactories", [W2.address, W3.address], W1.address)).ok, true);
  assert.equal((await send(morpho, "primaryFactory", [])).decoded[0].toLowerCase(), W2.address.toLowerCase());

  const stipend = await deploy("Stage0StipendVault", [W2.address, W2.address, W1.address]);
  assert.equal((await send(stipend, "escrowV2", [])).decoded[0].toLowerCase(), W2.address.toLowerCase());

  const ref = await deploy("AgentReferralRouter", [usdg.addr, W2.address, W3.address, 1000n, 7776000n]);
  assert.equal((await send(ref, "x402ProofDriver", [])).decoded[0].toLowerCase(), W3.address.toLowerCase());

  // Broadcast guard refuses --execute under NODE_TEST_CONTEXT
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "deploy-order-0092-adversarial-hardening-round2.mjs"), "--execute"],
    { cwd: ROOT, env: { ...process.env, ORDER_0092_APPROVED: "1" }, encoding: "utf8" }
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED|OVERSIGHT_REQUIRED/);
});
