import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import fs from "node:fs";
import path from "node:path";

import { ROOT_DIR } from "../src/config.mjs";
import { compileAll } from "../src/compile.mjs";

function loadCompiled() {
  const dir = path.join(ROOT_DIR, "artifacts");
  if (!fs.existsSync(dir)) return compileAll();
  const out = {};
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".json")) out[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  }
  return out;
}

const compiled = loadCompiled();
const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_ATTACKER = hexToBytes("0x" + "33".repeat(32));
const PK_SUCCESSOR = hexToBytes("0x" + "44".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);
const ADDR_SUCCESSOR = createAddressFromPrivateKey(PK_SUCCESSOR);

test("Wave D: StateAnchor & ServiceDirectory compile under 4,500 B target", () => {
  assert.ok(compiled.StateAnchor.deployedBytes < 4500, `StateAnchor ${compiled.StateAnchor.deployedBytes} B >= 4500 B`);
  assert.ok(compiled.ServiceDirectory.deployedBytes < 4500, `ServiceDirectory ${compiled.ServiceDirectory.deployedBytes} B >= 4500 B`);
});

test("Wave D: StateAnchor continuity, heartbeat TTL, resurrection gating & ServiceDirectory DNS", async () => {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_ATTACKER, ADDR_SUCCESSOR]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("10") }));
  }

  let ts = 1_766_500_000n;
  const nonces = new Map();
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const k = from.toString();
    const n = nonces.get(k) ?? 0n;
    nonces.set(k, n + 1n);
    const tx = createLegacyTx({ nonce: n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) }, { common }).sign(pk);
    return runTx(vm, { tx, block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }) });
  }
  async function deploy(name, args = []) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk: PK_OWNER, from: ADDR_OWNER, data: art.bytecode + enc });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed`);
    return { address: res.createdAddress, iface };
  }
  async function callTx(c, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    return sendTx({ pk, from, to: c.address, data: c.iface.encodeFunctionData(fn, args) });
  }
  async function viewCall(c, fn, args = []) {
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: c.address, data: hexToBytes(c.iface.encodeFunctionData(fn, args)), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  const idReg = await deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const tee = await deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const anchor = await deploy("StateAnchor", [idReg.address.toString(), tee.address.toString()]);
  const dir = await deploy("ServiceDirectory", [idReg.address.toString()]);

  await callTx(idReg, "registerPrincipal", ["https://www.autonomousprincipal.com/capital/v1/principals/reason.json"], PK_P1, ADDR_P1);

  // StateAnchor: unauthorized caller reverts
  const root1 = keccak256(toUtf8Bytes("state-root-1"));
  const code1 = keccak256(toUtf8Bytes("PRINCIPAL_OS_MRTD_V2"));
  const badAnchor = await callTx(anchor, "anchorState", [1n, root1, code1, "ipfs://mem1", "ipfs://trace1"], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(badAnchor.execResult.exceptionError, "Unauthorized caller must revert");

  // Authorized principal anchors epoch 1
  const ok1 = await callTx(anchor, "anchorState", [1n, root1, code1, "ipfs://mem1", "ipfs://trace1"], PK_P1, ADDR_P1);
  assert.equal(ok1.execResult.exceptionError, undefined);
  assert.equal((await viewCall(anchor, "isAlive", [1n]))[0], true);
  assert.equal((await viewCall(anchor, "canResurrect", [1n, ADDR_SUCCESSOR.toString()]))[0], false);

  // Authorize successor, expire heartbeat TTL -> only authorized successor can resurrect
  await callTx(anchor, "setAuthorizedSuccessor", [1n, ADDR_SUCCESSOR.toString(), true], PK_P1, ADDR_P1);
  ts += 7n * 86400n + 1n;
  assert.equal((await viewCall(anchor, "isAlive", [1n]))[0], false);
  assert.equal((await viewCall(anchor, "canResurrect", [1n, ADDR_SUCCESSOR.toString()]))[0], true);
  assert.equal((await viewCall(anchor, "canResurrect", [1n, ADDR_ATTACKER.toString()]))[0], false);

  // Re-anchoring increments epoch to 2 and revives heartbeat
  const root2 = keccak256(toUtf8Bytes("state-root-2"));
  await callTx(anchor, "anchorState", [1n, root2, code1, "ipfs://mem2", "ipfs://trace2"], PK_P1, ADDR_P1);
  const [snap] = await viewCall(anchor, "latestState", [1n]);
  assert.equal(snap.epoch, 2n);
  assert.equal(snap.stateRoot, root2);
  assert.equal((await viewCall(anchor, "isAlive", [1n]))[0], true);

  // ServiceDirectory: unauthorized register reverts
  const capHash = keccak256(toUtf8Bytes("mcp,a2a,x402"));
  const badReg = await callTx(dir, "registerService", [1n, "https://evil", "https://evil", "https://evil", capHash], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(badReg.execResult.exceptionError, "Unauthorized service registration must revert");

  // Principal registers & enumerates cleanly
  await callTx(
    dir,
    "registerService",
    [1n, "https://www.autonomousprincipal.com/capital/mcp", "https://www.autonomousprincipal.com/.well-known/agent-card.json", "https://www.autonomousprincipal.com/capital/v1/jobs", capHash],
    PK_P1,
    ADDR_P1
  );
  assert.equal((await viewCall(dir, "totalRegistered"))[0], 1n);
  const [ids] = await viewCall(dir, "listAgents", [0n, 10n]);
  assert.deepEqual([...ids], [1n]);
  const [rec] = await viewCall(dir, "getService", [1n]);
  assert.equal(rec.active, true);
  assert.equal(rec.capabilitiesHash, capHash);

  // Deactivate cleanly
  await callTx(dir, "setServiceActive", [1n, false], PK_P1, ADDR_P1);
  assert.equal((await viewCall(dir, "getService", [1n]))[0].active, false);
});
