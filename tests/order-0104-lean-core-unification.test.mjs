import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, keccak256 } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { buildOrder0104Plan } from "../scripts/deploy-order-0104-lean-core-unification.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const loadArtifact = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${name}.json`), "utf8"));

const W1 = new Wallet("0x1111111111111111111111111111111111111111111111111111111111111111");
const W2 = new Wallet("0x2222222222222222222222222222222222222222222222222222222222222222");
const W3 = new Wallet("0x3333333333333333333333333333333333333333333333333333333333333333");
const W4 = new Wallet("0x4444444444444444444444444444444444444444444444444444444444444444");
const W5 = new Wallet("0x5555555555555555555555555555555555555555555555555555555555555555");
const W6 = new Wallet("0x6666666666666666666666666666666666666666666666666666666666666666");
const REVOKED_COMPUTE_STREAM = "0xe5940c7640f6f8ec91367237f60622cb11706861";

async function setupEnv() {
  const common = createCustomCommon({ chainId: 4663, name: "robinhood-4663" }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let ts = 1_800_000_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function deploy(name, args = [], from = W1.address) {
    const art = loadArtifact(name);
    const iface = new Interface(art.abi);
    const data = (art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`) + iface.encodeDeploy(args).slice(2);
    const r = await vm.evm.runCall({ caller: createAddressFromString(from), data: hexToBytes(data), gasLimit: 25_000_000n, block: block() });
    if (r.execResult.exceptionError) {
      throw new Error(`Deploy ${name} failed: ${r.execResult.exceptionError.error}`);
    }
    return { addr: r.createdAddress.toString(), iface };
  }

  async function send(c, fn, args = [], from = W1.address, value = 0n) {
    const r = await vm.evm.runCall({
      caller: createAddressFromString(from),
      to: createAddressFromString(c.addr),
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      value,
      gasLimit: 10_000_000n,
      block: block(),
    });
    const ok = !r.execResult.exceptionError;
    return { ok, decoded: ok && r.execResult.returnValue.length ? c.iface.decodeFunctionResult(fn, r.execResult.returnValue) : null };
  }

  async function call(c, fn, args = []) {
    const r = await send(c, fn, args);
    if (!r.ok) throw new Error(`Call ${fn} failed`);
    return r.decoded?.length === 1 ? r.decoded[0] : r.decoded;
  }

  return { deploy, send, call, advanceTime: (s) => { ts += BigInt(s); }, getTs: () => ts };
}

test("ORDER-0104 (#729, #730): EscrowArbitrator enforces voting deadline in castVote/castCanaryVote and tie-safe u > r in resolveCanaryDispute", async () => {
  const { deploy, send, call, advanceTime } = await setupEnv();
  const [P1, J1, J2, J3, EMP, WRK] = [W1.address, W2.address, W3.address, W4.address, W5.address, W6.address];

  const usdg = await deploy("MockUsdgToken");
  for (const w of [P1, J1, J2, J3, EMP, WRK]) {
    await send(usdg, "mint", [w, 100_000_000n]);
  }

  const ethFeed = await deploy("MockEthUsdFeed");
  const treasury = await deploy("OSTreasuryRouter", [P1, usdg.addr, ethFeed.addr, 100_000_000_000n]);
  const arb = await deploy("EscrowArbitrator", [usdg.addr, treasury.addr, 10_000_000n, 1000n, 20_000_000n, 3600n]);
  const idReg = await deploy("ERC8004IdentityRegistry", [P1]);
  await send(idReg, "registerPrincipal", ["ipfs://emp"], EMP);
  await send(idReg, "registerPrincipal", ["ipfs://wrk"], WRK);
  await send(idReg, "registerPrincipal", ["ipfs://j1"], J1);

  const valReg = await deploy("ERC8004ValidationRegistry", [P1]);
  const tee = await deploy("TEEAttestationValidator", [P1, idReg.addr, 86_400n]);
  const dps = await deploy("DriverPackageStore", [P1, valReg.addr, P1, tee.addr, usdg.addr, treasury.addr, arb.addr, 10_000_000n, 3600n]);
  const ob = await deploy("TaskOrderbook", [usdg.addr, treasury.addr, arb.addr]);

  assert.equal((await send(arb, "setDriverPackageStore", [dps.addr])).ok, true);
  assert.equal((await send(arb, "setTaskOrderbook", [ob.addr])).ok, true);

  for (const j of [J1, J2, J3]) {
    await send(usdg, "approve", [arb.addr, 50_000_000n], j);
    assert.equal((await send(arb, "stake", [10_000_000n], j)).ok, true);
  }

  // #729: castVote reverts after votingDuration
  await send(usdg, "approve", [ob.addr, 20_000_000n], EMP);
  assert.equal((await send(ob, "createTask", [keccak256("0x1234"), 10_000_000n, 3600n], EMP)).ok, true);
  assert.equal((await send(ob, "submitWork", [1n, keccak256("0x5678")], WRK)).ok, true);
  assert.equal((await send(ob, "dispute", [1n], EMP)).ok, true);

  assert.equal((await send(arb, "castVote", [1n, true], J1)).ok, true);
  advanceTime(3601);
  assert.equal((await send(arb, "castVote", [1n, false], J2)).ok, false, "#729 castVote must revert after deadline");

  // #729 + #730: Canary dispute tie-safe resolution + deadline
  await send(usdg, "approve", [dps.addr, 10_000_000n], J1);
  const pkgHash = keccak256("0xaaaa");
  assert.equal((await send(dps, "submitPackage", [J1, pkgHash, "ipfs://pkg", 10_000_000n], J1)).ok, true);
  assert.equal((await send(valReg, "validationRequest", [3n, pkgHash, keccak256("0x1111")], J1)).ok, true);
  assert.equal((await send(valReg, "submitValidation", [1n, true, 10000], P1)).ok, true);
  assert.equal((await send(dps, "applyValidationVerdict", [1n, 1n], P1)).ok, true);
  assert.equal((await send(dps, "slashCanary", [1n, keccak256("0xbbbb")], P1)).ok, true);
  assert.equal((await send(dps, "contestCanarySlash", [1n, keccak256("0xcccc")], J1)).ok, true);

  // J2 votes uphold (10M), J3 votes reject (10M) -> exact 50/50 tie
  assert.equal((await send(arb, "castCanaryVote", [1n, true], J2)).ok, true);
  assert.equal((await send(arb, "castCanaryVote", [1n, false], J3)).ok, true);

  advanceTime(3601);
  assert.equal((await send(arb, "castCanaryVote", [1n, true], J1)).ok, false, "#729 castCanaryVote must revert after deadline");

  const res = await send(arb, "resolveCanaryDispute", [1n], P1);
  assert.equal(res.ok, true);
  assert.equal(res.decoded[0], false, "#730 exact tie must NOT uphold slash");
  assert.equal(res.decoded[1], 0n, "#730 exact tie must slash 0 USDG");
  assert.equal(await call(arb, "jurorStake", [J3]), 10_000_000n, "#730 reject-juror stake preserved");
  assert.equal(await call(arb, "activeVotes", [J3]), 0n, "#730 juror activeVotes unlocked");
});

test("ORDER-0104 (#731, #723, #728, #721/#722-core): UnderwritingSlashingVault ComputeStream flow, ResearchSandboxRegistry scorer guard, and 8-contract DAG dry-run", async () => {
  const plan = buildOrder0104Plan();
  assert.equal(plan.dagOrder.length, 8);
  assert.equal(plan.anchors.computeStream.toLowerCase(), "0xe3133b36ba633306ad91c83dacffa6bc9ca7f3af");
  assert.notEqual(plan.anchors.computeStream.toLowerCase(), REVOKED_COMPUTE_STREAM);
  assert.equal(
    plan.frozenScorerHash,
    keccak256(fs.readFileSync(path.join(ROOT, "specs", "research-scorer-v1.json"))).toLowerCase()
  );

  const { deploy, send, call, getTs } = await setupEnv();
  const [P1, J1] = [W1.address, W2.address];

  const usdg = await deploy("MockUsdgToken");
  await send(usdg, "mint", [P1, 500_000_000n]);
  await send(usdg, "mint", [J1, 500_000_000n]);

  const idReg = await deploy("ERC8004IdentityRegistry", [P1]);
  await send(idReg, "registerPrincipal", ["ipfs://p1"], P1);
  await send(idReg, "registerPrincipal", ["ipfs://j1"], J1);
  const tee = await deploy("TEEAttestationValidator", [P1, idReg.addr, 86_400n]);
  const sa = await deploy("StateAnchor", [idReg.addr, P1]);
  const ethFeed = await deploy("MockEthUsdFeed");
  const treasury = await deploy("OSTreasuryRouter", [P1, usdg.addr, ethFeed.addr, 100_000_000_000n]);

  // #723/#728: ResearchSandboxRegistry rejects zero & placeholder 0x11..11, accepts real scorer keccak256
  await assert.rejects(
    () => deploy("ResearchSandboxRegistry", [idReg.addr, tee.addr, P1, P1, sa.addr, usdg.addr, P1, "0x" + "00".repeat(32)]),
    /failed/
  );
  await assert.rejects(
    () => deploy("ResearchSandboxRegistry", [idReg.addr, tee.addr, P1, P1, sa.addr, usdg.addr, P1, "0x" + "11".repeat(32)]),
    /failed/
  );
  const sandbox = await deploy("ResearchSandboxRegistry", [
    idReg.addr,
    tee.addr,
    P1,
    P1,
    sa.addr,
    usdg.addr,
    P1,
    plan.frozenScorerHash,
  ]);
  assert.equal((await call(sandbox, "frozenScorerHash", [])).toLowerCase(), plan.frozenScorerHash);

  // #731: ComputeStream + UnderwritingSlashingVault end-to-end offerCompute -> reserveCompute -> deliverCompute -> cancelComputeStream
  const cs = await deploy("ComputeStream", [usdg.addr]);
  const vault = await deploy("UnderwritingSlashingVault", [
    usdg.addr,
    treasury.addr,
    idReg.addr,
    P1,
    P1,
    P1,
    cs.addr,
    1000n,
    5_000_000n,
    50_000_000n,
    P1,
  ]);
  assert.equal((await call(vault, "computeStream", [])).toLowerCase(), cs.addr.toLowerCase());

  const start = getTs() + 60n;
  const stop = start + 3600n;
  await send(usdg, "approve", [vault.addr, 100_000_000n], J1);
  assert.equal((await send(vault, "offerCompute", [J1, 100n, 20_000_000n, 200n, start, stop, 0n], P1)).ok, true);
  assert.equal((await send(vault, "reserveCompute", [P1, 100n, 20_000_000n, 200n, start, stop, 0n, "0x"], J1)).ok, true);
  assert.equal((await send(vault, "deliverCompute", [1n, keccak256("0xdead")], P1)).ok, true);
  assert.equal(await call(cs, "streamCount", []), 1n);
  assert.equal((await send(vault, "cancelComputeStream", [1n], J1)).ok, true);

  // Broadcast guard check: --execute refused under NODE_TEST_CONTEXT
  const execRes = spawnSync("node", ["scripts/deploy-order-0104-lean-core-unification.mjs", "--execute"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(execRes.status, 0);
});
