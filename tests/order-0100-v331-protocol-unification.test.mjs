import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, Wallet, keccak256, toUtf8Bytes } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { createCustomCommon, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "../src/compile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadCompiled() {
  const names = [
    "MockUsdgToken",
    "MockStockTokenPriceFeed",
    "OSTreasuryRouter",
    "NotarizedRegistry",
    "ERC8004IdentityRegistry",
    "ERC8004ValidationRegistry",
    "TEEAttestationValidator",
    "DriverPackageStore",
    "EscrowArbitrator",
    "TaskOrderbook",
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
const W5 = new Wallet("0x5555555555555555555555555555555555555555555555555555555555555555");

async function setupEnv() {
  const common = createCustomCommon({ chainId: 4663, name: "robinhood-4663" }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  let ts = 1_798_900_000n;
  const block = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function deploy(name, args = [], from = W1.address) {
    const art = compiled[name];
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

test("ORDER-0100 Wave 1 (#714): ERC8004IdentityRegistry one-shot ID-preserving importLegacyPrincipals (#1-#10) + seal", async () => {
  const { deploy, send, call } = await setupEnv();
  const bootstrap = W1.address;
  const governor = W2.address;
  const factory = W3.address;

  const idReg = await deploy("ERC8004IdentityRegistry", [bootstrap]);

  const ids = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n];
  const sovereigns = [
    "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
    "0xE253C76116fdc48DC49c7D84aA9B9dD3dE5B06ba", // #2 Think preserved
    "0x0000000000000000000000000000000000000003",
    "0x287410000000000000000000000000000000fac5",
    "0x0000000000000000000000000000000000000005",
    "0x0000000000000000000000000000000000000006",
    "0x0000000000000000000000000000000000000007",
    "0x0000000000000000000000000000000000000008",
    "0x0000000000000000000000000000000000000009",
    "0x000000000000000000000000000000000000000a",
  ];
  const names = ["Principal-1", "Think", "Reason", "Wonder", "Sense", "Logic", "Brain", "Spark", "Pulse", "Core"];
  const uris = names.map((n, i) => `data:application/json,{"name":"${n}","agentId":${i + 1}}`);

  // Non-owner cannot import
  assert.equal((await send(idReg, "importLegacyPrincipals", [ids, sovereigns, uris], W2.address)).ok, false);

  // Owner imports #1-#10 preserving exact IDs and sovereigns
  assert.equal((await send(idReg, "importLegacyPrincipals", [ids, sovereigns, uris], bootstrap)).ok, true);
  assert.equal(await call(idReg, "nextAgentId", []), 11n);
  assert.equal(await call(idReg, "agentIdOf", [sovereigns[1]]), 2n);
  const p2 = await call(idReg, "principals", [2n]);
  assert.equal(p2[0].toLowerCase(), sovereigns[1].toLowerCase());
  assert.ok(p2[1].includes('"Think"'));
  assert.equal(p2[3], true);

  // Duplicate ID or sovereign reverts
  assert.equal((await send(idReg, "importLegacyPrincipals", [[2n], ["0x0000000000000000000000000000000000000099"], ["ipfs://dup"]], bootstrap)).ok, false);

  // Seal permanently blocks future imports, even by owner
  assert.equal((await send(idReg, "sealLegacyImport", [], bootstrap)).ok, true);
  assert.equal(await call(idReg, "legacyImportSealed", []), true);
  assert.equal((await send(idReg, "importLegacyPrincipals", [[11n], ["0x0000000000000000000000000000000000000011"], ["ipfs://11"]], bootstrap)).ok, false);

  // Wire factory & transfer ownership to Governor; factory registers agentId 11
  assert.equal((await send(idReg, "setAccountFactory", [factory], bootstrap)).ok, true);
  assert.equal((await send(idReg, "transferOwnership", [governor], bootstrap)).ok, true);
  assert.equal((await call(idReg, "owner", [])).toLowerCase(), governor.toLowerCase());
  assert.equal((await send(idReg, "registerPrincipalFor", [W4.address, "ipfs://11"], factory)).ok, true);
  assert.equal(await call(idReg, "agentIdOf", [W4.address]), 11n);
  assert.equal(await call(idReg, "nextAgentId", []), 12n);
});

test("ORDER-0100 Wave 2 (#715): EscrowArbitrator staked-jury arbitration resolves DriverPackageStore contested canary slash", async () => {
  const { deploy, send, call, advanceTime, getTs } = await setupEnv();
  const owner = W1.address;
  const author = W2.address;
  const juror1 = W3.address;
  const juror2 = W4.address;
  const juror3 = W5.address;

  const usdg = await deploy("MockUsdgToken", []);
  const feed = await deploy("MockStockTokenPriceFeed", []);
  await send(feed, "setFeed", [100_000_000n, false, getTs()], owner);
  const treasury = await deploy("OSTreasuryRouter", [owner, usdg.addr, feed.addr, 10_000_000_000n]);
  const gatekeeper = await deploy("NotarizedRegistry", [owner]);
  const valReg = await deploy("ERC8004ValidationRegistry", [owner]);
  const idReg = await deploy("ERC8004IdentityRegistry", [owner]);
  const tee = await deploy("TEEAttestationValidator", [owner, idReg.addr, 86400n]);

  const arb = await deploy("EscrowArbitrator", [usdg.addr, treasury.addr, 10_000_000n, 1000n, 20_000_000n, 3600n]);
  const ob = await deploy("TaskOrderbook", [usdg.addr, treasury.addr, arb.addr]);
  const dps = await deploy("DriverPackageStore", [owner, valReg.addr, gatekeeper.addr, tee.addr, usdg.addr, treasury.addr, arb.addr, 10_000_000n, 3600n]);

  // Constructor/bootstrap wiring before setTaskOrderbook renounces owner
  assert.equal((await send(arb, "setDriverPackageStore", [dps.addr], owner)).ok, true);
  assert.equal((await send(arb, "setTaskOrderbook", [ob.addr], owner)).ok, true);
  assert.equal((await call(arb, "driverPackageStore", [])).toLowerCase(), dps.addr.toLowerCase());

  // Fund & stake jurors + submit package 1 (to be rejected by jury) & package 2 (unquorumed finalize)
  await send(usdg, "mint", [author, 50_000_000n], owner);
  await send(usdg, "mint", [juror1, 20_000_000n], owner);
  await send(usdg, "mint", [juror2, 20_000_000n], owner);
  await send(usdg, "mint", [juror3, 20_000_000n], owner);
  await send(usdg, "approve", [dps.addr, 50_000_000n], author);
  await send(usdg, "approve", [arb.addr, 20_000_000n], juror1);
  await send(usdg, "approve", [arb.addr, 20_000_000n], juror2);
  await send(usdg, "approve", [arb.addr, 20_000_000n], juror3);
  await send(arb, "stake", [10_000_000n], juror1);
  await send(arb, "stake", [10_000_000n], juror2);
  await send(arb, "stake", [10_000_000n], juror3);

  const drvHash1 = keccak256(toUtf8Bytes("drv-v331-1"));
  assert.equal((await send(dps, "submitPackage", [author, drvHash1, "ipfs://drv1", 10_000_000n], author)).ok, true);
  await send(valReg, "validationRequest", [1n, drvHash1, keccak256(toUtf8Bytes("m1"))], owner);
  await send(valReg, "submitValidation", [1n, true, 10000], owner);
  assert.equal((await send(dps, "applyValidationVerdict", [1n, 1n], owner)).ok, true);

  // Slash & contest
  assert.equal((await send(dps, "slashCanary", [1n, keccak256(toUtf8Bytes("fault1"))], owner)).ok, true);
  assert.equal((await send(dps, "contestCanarySlash", [1n, keccak256(toUtf8Bytes("rebuttal1"))], author)).ok, true);

  // Open canary slash dispute on EscrowArbitrator
  assert.equal((await send(arb, "openCanarySlashDispute", [1n], juror1)).ok, true);

  // Author and owner/claimant cannot vote (PartyCannotVote)
  await send(usdg, "mint", [author, 10_000_000n], owner);
  await send(usdg, "approve", [arb.addr, 10_000_000n], author);
  await send(arb, "stake", [10_000_000n], author);
  assert.equal((await send(arb, "castCanaryVote", [1n, false], author)).ok, false);
  assert.equal((await send(arb, "castCanaryVote", [1n, true], owner)).ok, false);

  // Independent jurors vote: 2 reject vs 1 uphold
  assert.equal((await send(arb, "castCanaryVote", [1n, false], juror1)).ok, true);
  assert.equal((await send(arb, "castCanaryVote", [1n, false], juror2)).ok, true);
  assert.equal((await send(arb, "castCanaryVote", [1n, true], juror3)).ok, true);

  // Locked stake cannot unstake during active canary vote
  assert.equal((await send(arb, "unstake", [10_000_000n], juror1)).ok, false);

  // Cannot resolve before votingDuration
  assert.equal((await send(arb, "resolveCanaryDispute", [1n], owner)).ok, false);

  // Advance past votingDuration -> resolveCanaryDispute rejects slash, slashes minority juror3, unlocks juror1/2, updates DriverPackageStore
  advanceTime(3601n);
  assert.equal((await send(arb, "resolveCanaryDispute", [1n], owner)).ok, true);
  assert.equal(await call(arb, "canaryDisputeResolved", [1n]), true);
  assert.equal(await call(arb, "canaryDisputeUpheld", [1n]), false);
  assert.equal(await call(arb, "jurorStake", [juror3]), 9_000_000n); // 10% minority slash
  assert.equal((await send(arb, "unstake", [10_000_000n], juror1)).ok, true);

  // Package 1 can now be promoted after canary window
  advanceTime(3601n);
  assert.equal((await send(dps, "promoteToCanonical", [1n], author)).ok, true);

  // Package 2: unquorumed contested slash -> finalizeUnresolvedCanaryDispute unlocks single juror and rejects slash
  const drvHash2 = keccak256(toUtf8Bytes("drv-v331-2"));
  assert.equal((await send(dps, "submitPackage", [juror2, drvHash2, "ipfs://drv2", 10_000_000n], author)).ok, true);
  await send(valReg, "validationRequest", [2n, drvHash2, keccak256(toUtf8Bytes("m2"))], owner);
  await send(valReg, "submitValidation", [2n, true, 10000], owner);
  assert.equal((await send(dps, "applyValidationVerdict", [2n, 2n], owner)).ok, true);
  assert.equal((await send(dps, "slashCanary", [2n, keccak256(toUtf8Bytes("fault2"))], owner)).ok, true);
  assert.equal((await send(dps, "contestCanarySlash", [2n, keccak256(toUtf8Bytes("rebuttal2"))], author)).ok, true);
  assert.equal((await send(arb, "castCanaryVote", [2n, true], juror2)).ok, true);
  advanceTime(3601n);
  assert.equal((await send(arb, "finalizeUnresolvedCanaryDispute", [2n], owner)).ok, true);
  assert.equal(await call(arb, "canaryDisputeResolved", [2n]), true);
  assert.equal(await call(arb, "canaryDisputeUpheld", [2n]), false);
  assert.equal((await send(arb, "unstake", [10_000_000n], juror2)).ok, true);
});

test("ORDER-0100 (#709, #710): deploy-order-0100 script enforces _broadcast-guard in NODE_TEST_CONTEXT", () => {
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "deploy-order-0100-v331-protocol-unification.mjs"), "--execute"],
    { encoding: "utf8", env: { ...process.env, ORDER_0100_APPROVED: "1" } }
  );
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED/);
});
