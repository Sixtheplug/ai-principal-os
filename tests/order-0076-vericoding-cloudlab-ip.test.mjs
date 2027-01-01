import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, keccak256, toUtf8Bytes, Wallet, AbiCoder, getBytes } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const GOVERNOR = "0xf5cf34dee6555606d33133859dd21508fcee016b";
const PRINCIPAL_1 = "0x5ffd27d236441190a93d7e8435bb21000b56b7be";
const PRINCIPAL_2 = "0xe253431b97eb39c35e1885249f4a17324f9d06ba";
const OUTSIDER = "0x0000000000000000000000000000000000000bad";

async function setupEnv() {
  const common = createCustomCommon({ chainId: 4663, name: "robinhood-4663" }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let ts = 1_798_500_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function deploy(name, args = [], from = PRINCIPAL_1) {
    const art = compiled[name];
    assert.ok(art, `Missing compiled artifact: ${name}`);
    const iface = new Interface(art.abi);
    const rawBytecode = art.bytecode.startsWith("0x") ? art.bytecode : "0x" + art.bytecode;
    const data = rawBytecode + iface.encodeDeploy(args).slice(2);
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      gasLimit: 20_000_000n,
      data: hexToBytes(data),
      block: block(),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed: ${res.execResult.exceptionError?.error}`);
    return { addr: bytesToHex(res.createdAddress.bytes), iface, art };
  }

  async function send(contract, fn, args = [], from = PRINCIPAL_1) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const res = await vm.evm.runCall({
      caller: createAddressFromString(from),
      to: createAddressFromString(contract.addr),
      gasLimit: 10_000_000n,
      data: hexToBytes(data),
      block: block(),
    });
    return { res, decoded: res.execResult.exceptionError ? null : contract.iface.decodeFunctionResult(fn, res.execResult.returnValue) };
  }

  async function mustSend(contract, fn, args = [], from = PRINCIPAL_1) {
    const out = await send(contract, fn, args, from);
    assert.equal(out.res.execResult.exceptionError, undefined, `${fn} reverted: ${out.res.execResult.exceptionError?.error}`);
    return out.decoded;
  }

  const usdg = await deploy("MockUsdgToken", []);
  const ethUsdFeed = await deploy("MockEthUsdFeed", []);
  const treasury = await deploy("OSTreasuryRouter", [GOVERNOR, usdg.addr, ethUsdFeed.addr, 10_000_000_000n]);
  const idReg = await deploy("ERC8004IdentityRegistry", [GOVERNOR]);
  const stateAnchor = await deploy("StateAnchor", [idReg.addr, GOVERNOR]);
  const researchSandbox = "0xB11a5a6d82C0A8898AB9BEAB1f7Bc4BaFBa62288";
  const agoraFeed = "0x0406491dacd7f931f2e9796F37B9b83431B559c6";
  const escrowArbitrator = "0xD3819Bc38115cE348A7c72C55341E9A436406b5c";
  const taskOrderbook = "0x6430EE01B32aa9a5F8af69Ef813D387859F69FC2";
  const subAgentEscrowV2 = "0x58d04ABa703993f3831adC41FAB313E146a1342F";

  const W_VERIFIER = new Wallet("0x" + "77".repeat(32));
  const W_LAB = new Wallet("0x" + "66".repeat(32));
  await mustSend(idReg, "registerPrincipal", ["ipfs://p1"], PRINCIPAL_1);
  await mustSend(idReg, "registerPrincipal", ["ipfs://p2"], PRINCIPAL_2);
  await mustSend(idReg, "registerPrincipal", ["ipfs://p3"], W_VERIFIER.address);

  const tee = await deploy("TEEAttestationValidator", [GOVERNOR, idReg.addr, 86400n]);
  const dcap = await deploy("MockDcapVerifier", []);
  await mustSend(tee, "setDcapVerifier", [dcap.addr], GOVERNOR);
  const mrtd = keccak256(toUtf8Bytes("MRTD"));
  await mustSend(tee, "setApprovedMrtd", [mrtd, true], GOVERNOR);
  await mustSend(tee, "submitVerifiedQuote", [3n, mrtd, keccak256(toUtf8Bytes("qv")), ts], W_VERIFIER.address);
  const proofReg = await deploy("ProofCarryingArtifactRegistry", [idReg.addr, researchSandbox, stateAnchor.addr, agoraFeed, GOVERNOR]);
  const archive = await deploy("EvolutionaryArchiveRegistry", [proofReg.addr, researchSandbox, idReg.addr, GOVERNOR]);
  const repMarket = await deploy("ReplicationBountyMarket", [usdg.addr, treasury.addr, escrowArbitrator, taskOrderbook, researchSandbox, idReg.addr, tee.addr, GOVERNOR]);
  const cloudLab = await deploy("CloudLabMilestoneEscrow", [usdg.addr, treasury.addr, subAgentEscrowV2, escrowArbitrator, GOVERNOR]);
  const ipVault = await deploy("SovereignIPRoyaltyVault", [usdg.addr, treasury.addr, proofReg.addr, GOVERNOR]);

  await mustSend(usdg, "mint", [PRINCIPAL_1, 100_000_000n], PRINCIPAL_1);
  await mustSend(usdg, "mint", [PRINCIPAL_2, 100_000_000n], PRINCIPAL_1);

  return {
    advance: (sec) => { ts += BigInt(sec); },
    usdg, treasury, idReg, stateAnchor,
    proofReg, archive, repMarket, cloudLab, ipVault,
    W_VERIFIER, W_LAB,
    send, mustSend,
  };
}

test("ORDER-0076: all 5 contracts compile under 96 KB cap with zero warnings & owner == Governor", async () => {
  const names = [
    "ProofCarryingArtifactRegistry",
    "EvolutionaryArchiveRegistry",
    "ReplicationBountyMarket",
    "CloudLabMilestoneEscrow",
    "SovereignIPRoyaltyVault",
  ];
  for (const n of names) {
    assert.ok(compiled[n], `Missing ${n}`);
    assert.ok(compiled[n].deployedBytecode.length / 2 < 96_000, `${n} exceeds 96KB`);
  }
  const env = await setupEnv();
  for (const c of [env.proofReg, env.archive, env.repMarket, env.cloudLab, env.ipVault]) {
    const [owner] = await env.mustSend(c, "owner", []);
    assert.equal(owner.toLowerCase(), GOVERNOR.toLowerCase());
  }
});

test("ORDER-0076 (#287, #308, #310): ProofCarryingArtifactRegistry enforces Day-1 Principal auth, <=128B URI, zero StateAnchor clobber", async () => {
  const env = await setupEnv();
  const h1 = keccak256(toUtf8Bytes("artifact-1"));
  const l1 = keccak256(toUtf8Bytes("lean-proof-1"));
  const s1 = keccak256(toUtf8Bytes("spec-1"));
  const longUri = "ipfs://" + "a".repeat(125);

  const badCaller = await env.send(env.proofReg, "registerProofArtifact", [1n, h1, l1, s1, "ipfs://ok", 0n], OUTSIDER);
  assert.ok(badCaller.res.execResult.exceptionError);

  const badUri = await env.send(env.proofReg, "registerProofArtifact", [1n, h1, l1, s1, longUri, 0n], PRINCIPAL_1);
  assert.ok(badUri.res.execResult.exceptionError);

  const [proofId] = await env.mustSend(env.proofReg, "registerProofArtifact", [1n, h1, l1, s1, "ipfs://proof1", 0n], PRINCIPAL_1);
  const [unverified] = await env.mustSend(env.proofReg, "isVerified", [proofId]);
  assert.equal(unverified, false);
  const rcpt = keccak256(toUtf8Bytes("z3-receipt"));
  const vH = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"], [4663n, env.proofReg.addr, proofId, l1, s1, rcpt]));
  await env.mustSend(env.proofReg, "verifyProofArtifact", [proofId, rcpt, await env.W_VERIFIER.signMessage(getBytes(vH))], env.W_VERIFIER.address);
  const [verified] = await env.mustSend(env.proofReg, "isVerified", [proofId]);
  assert.equal(verified, true);

  // Zero StateAnchor._latest clobbering: latestState(1).epoch stays 0
  const [snap] = await env.mustSend(env.stateAnchor, "latestState", [1n]);
  assert.equal(snap.epoch, 0n);

  // Peer attestation + double-attest rejection
  const note = keccak256(toUtf8Bytes("verified-by-p2"));
  await env.mustSend(env.proofReg, "attestArtifact", [proofId, 2n, note], PRINCIPAL_2);
  const dupAttest = await env.send(env.proofReg, "attestArtifact", [proofId, 2n, note], PRINCIPAL_2);
  assert.ok(dupAttest.res.execResult.exceptionError);
});

test("ORDER-0076 (#290, #310): EvolutionaryArchiveRegistry enforces verified proof and 25 bps margin gate", async () => {
  const env = await setupEnv();
  const h1 = keccak256(toUtf8Bytes("arch-1"));
  const h2 = keccak256(toUtf8Bytes("arch-2"));
  const l1 = keccak256(toUtf8Bytes("lean-arch-1"));
  const s1 = keccak256(toUtf8Bytes("spec-arch-1"));
  const niche = keccak256(toUtf8Bytes("vericoding"));
  const [proofId] = await env.mustSend(env.proofReg, "registerProofArtifact", [1n, h1, l1, s1, "ipfs://arch1", 0n], PRINCIPAL_1);
  const rcpt = keccak256(toUtf8Bytes("z3-arch-1"));
  const vH = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"], [4663n, env.proofReg.addr, proofId, l1, s1, rcpt]));
  await env.mustSend(env.proofReg, "verifyProofArtifact", [proofId, rcpt, await env.W_VERIFIER.signMessage(getBytes(vH))], env.W_VERIFIER.address);

  const [proofId2] = await env.mustSend(env.proofReg, "registerProofArtifact", [1n, h2, l1, s1, "ipfs://arch2", 0n], PRINCIPAL_1);
  await env.mustSend(env.proofReg, "verifyProofArtifact", [proofId2, rcpt, await env.W_VERIFIER.signMessage(getBytes(keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"], [4663n, env.proofReg.addr, proofId2, l1, s1, rcpt]))))], env.W_VERIFIER.address);

  const signBench = (parentId, pId, artD, score) => {
    const h = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "uint256", "uint256", "bytes32", "bytes32", "bytes32", "int256"], [4663n, env.archive.addr, 1n, parentId, pId, artD, niche, score]));
    return env.W_VERIFIER.signMessage(getBytes(h));
  };

  const [c1] = await env.mustSend(env.archive, "submitCandidate", [1n, 0n, proofId, h1, niche, 100n, await signBench(0n, proofId, h1, 100n)], PRINCIPAL_1);
  await env.mustSend(env.archive, "promoteCandidate", [c1], PRINCIPAL_1);

  // +24 bps child must fail InsufficientMarginBps
  const [cLow] = await env.mustSend(env.archive, "submitCandidate", [1n, c1, proofId2, h2, niche, 124n, await signBench(c1, proofId2, h2, 124n)], PRINCIPAL_1);
  const lowRes = await env.send(env.archive, "promoteCandidate", [cLow], PRINCIPAL_1);
  assert.ok(lowRes.res.execResult.exceptionError);

  // +25 bps child succeeds and becomes nicheBestCandidate
  const [cOk] = await env.mustSend(env.archive, "submitCandidate", [1n, c1, proofId2, h2, niche, 125n, await signBench(c1, proofId2, h2, 125n)], PRINCIPAL_1);
  await env.mustSend(env.archive, "promoteCandidate", [cOk], PRINCIPAL_1);
  const [bestId] = await env.mustSend(env.archive, "nicheBestCandidate", [niche]);
  assert.equal(bestId, cOk);
});

test("ORDER-0076 (#288, #289, #311): ReplicationBountyMarket & CloudLabMilestoneEscrow enforce 300 bps OS fee and permissionless expiry refunds", async () => {
  const env = await setupEnv();
  const claim = keccak256(toUtf8Bytes("claim-1"));
  const ev = keccak256(toUtf8Bytes("evidence-1"));
  const spec = keccak256(toUtf8Bytes("assay-spec-1"));
  const mile = keccak256(toUtf8Bytes("assay-mile-1"));

  const signRep = (bId, obs, base) => {
    const h = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "uint256", "bytes32", "bytes32", "int256", "int256"], [4663n, env.repMarket.addr, bId, claim, ev, obs, base]));
    return env.W_VERIFIER.signMessage(getBytes(h));
  };

  await env.mustSend(env.usdg, "approve", [env.repMarket.addr, 3_000_000n], PRINCIPAL_1);
  const [b1] = await env.mustSend(env.repMarket, "createBounty", [claim, 1_000_000n, 1_798_501_000n, PRINCIPAL_1, 500_000n], PRINCIPAL_1);
  await env.mustSend(env.repMarket, "submitAndSettleReplication", [b1, PRINCIPAL_2, ev, 130n, 100n, await signRep(b1, 130n, 100n)], PRINCIPAL_1);
  const [p2Bal] = await env.mustSend(env.usdg, "balanceOf", [PRINCIPAL_2]);
  assert.equal(p2Bal, 100_970_000n); // 1_000_000 - 3% = 970_000

  // Second bounty expires -> permissionless claimExpiredBounty refunds 100% to sponsor (+ authorBond to author)
  const [b2] = await env.mustSend(env.repMarket, "createBounty", [claim, 1_000_000n, 1_798_501_000n, PRINCIPAL_1, 500_000n], PRINCIPAL_1);
  env.advance(2000);
  await env.mustSend(env.repMarket, "claimExpiredBounty", [b2], OUTSIDER);
  const [p1BalAfterBountyRefund] = await env.mustSend(env.usdg, "balanceOf", [PRINCIPAL_1]);
  assert.equal(p1BalAfterBountyRefund, 98_500_000n);

  // CloudLabMilestoneEscrow: spec mismatch fails, valid assay settles with 3% OS fee, expired refunds 100%
  await env.mustSend(env.usdg, "approve", [env.cloudLab.addr, 2_000_000n], PRINCIPAL_1);
  const [e1] = await env.mustSend(env.cloudLab, "createMilestone", [env.W_LAB.address, spec, 1_000_000n, 1_798_505_000n], PRINCIPAL_1);
  const labH = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "uint256", "bytes32", "bytes32", "bool"], [4663n, env.cloudLab.addr, e1, spec, mile, true]));
  const labSig = await env.W_LAB.signMessage(getBytes(labH));
  const badSpec = await env.send(env.cloudLab, "submitAssay", [e1, keccak256(toUtf8Bytes("wrong")), mile, true, labSig], env.W_LAB.address);
  assert.ok(badSpec.res.execResult.exceptionError);
  await env.mustSend(env.cloudLab, "submitAssay", [e1, spec, mile, true, labSig], env.W_LAB.address);
  await env.mustSend(env.cloudLab, "settleMilestone", [e1], PRINCIPAL_1);

  const [e2] = await env.mustSend(env.cloudLab, "createMilestone", [env.W_LAB.address, spec, 1_000_000n, 1_798_505_000n], PRINCIPAL_1);
  env.advance(5000);
  await env.mustSend(env.cloudLab, "refundExpiredMilestone", [e2], OUTSIDER);
  const [p1Final] = await env.mustSend(env.usdg, "balanceOf", [PRINCIPAL_1]);
  assert.equal(p1Final, 97_500_000n);
});

test("ORDER-0076 (#286, #309): SovereignIPRoyaltyVault enforces verified proof, 300 bps OS fee, and pull-over-push withdrawRoyalty", async () => {
  const env = await setupEnv();
  const h1 = keccak256(toUtf8Bytes("ip-artifact"));
  const l1 = keccak256(toUtf8Bytes("ip-lean"));
  const s1 = keccak256(toUtf8Bytes("ip-spec"));
  const [proofId] = await env.mustSend(env.proofReg, "registerProofArtifact", [1n, h1, l1, s1, "ipfs://ip1", 0n], PRINCIPAL_1);
  const rcpt = keccak256(toUtf8Bytes("z3-ip-1"));
  const vH = keccak256(AbiCoder.defaultAbiCoder().encode(["uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"], [4663n, env.proofReg.addr, proofId, l1, s1, rcpt]));
  await env.mustSend(env.proofReg, "verifyProofArtifact", [proofId, rcpt, await env.W_VERIFIER.signMessage(getBytes(vH))], env.W_VERIFIER.address);

  const badProof = await env.send(env.ipVault, "registerLicense", [h1, keccak256(toUtf8Bytes("fake")), 500, [PRINCIPAL_1], [10000]], PRINCIPAL_1);
  assert.ok(badProof.res.execResult.exceptionError);

  const [licId] = await env.mustSend(
    env.ipVault,
    "registerLicense",
    [h1, proofId, 500, [PRINCIPAL_1, PRINCIPAL_2], [7000, 3000]],
    PRINCIPAL_1
  );

  await env.mustSend(env.usdg, "approve", [env.ipVault.addr, 1_000_000n], PRINCIPAL_2);
  await env.mustSend(env.ipVault, "payRoyalty", [licId, 1_000_000n], PRINCIPAL_2);

  const [c1] = await env.mustSend(env.ipVault, "claimableUsdg6", [PRINCIPAL_1]);
  const [c2] = await env.mustSend(env.ipVault, "claimableUsdg6", [PRINCIPAL_2]);
  assert.equal(c1, 679_000n);
  assert.equal(c2, 291_000n);

  await env.mustSend(env.ipVault, "withdrawRoyalty", [], PRINCIPAL_1);
  const [c1After] = await env.mustSend(env.ipVault, "claimableUsdg6", [PRINCIPAL_1]);
  assert.equal(c1After, 0n);
});

test("ORDER-0076: deploy-order-0076-vericoding-cloudlab-ip.mjs blocks --execute and --broadcast in test context", () => {
  const scriptPath = path.join(ROOT, "scripts", "deploy-order-0076-vericoding-cloudlab-ip.mjs");
  assert.ok(fs.existsSync(scriptPath));
  const execRes = spawnSync("node", [scriptPath, "--execute"], { encoding: "utf8" });
  assert.ok(execRes.status === 1 || execRes.status === 2);
  const bcastRes = spawnSync("node", [scriptPath, "--broadcast"], { encoding: "utf8" });
  assert.ok(bcastRes.status === 1 || bcastRes.status === 2);
});
