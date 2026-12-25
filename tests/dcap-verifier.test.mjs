import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, sha256, toUtf8Bytes, getBytes, hexlify } from "ethers";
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

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);

function buildTdxV4Quote({
  version = 4,
  teeType = 0x81,
  mrtd48 = new Uint8Array(48).fill(0xaa),
  sovereign = ADDR_P1.toString(),
  sigR = new Uint8Array(32).fill(0x12),
  sigS = new Uint8Array(32).fill(0x34),
} = {}) {
  const q = new Uint8Array(696);
  // Header: version uint16 LE at 0, teeType uint32 LE at 4
  q[0] = version & 0xff;
  q[1] = (version >> 8) & 0xff;
  q[4] = teeType & 0xff;
  q[5] = (teeType >> 8) & 0xff;
  q[6] = (teeType >> 16) & 0xff;
  q[7] = (teeType >> 24) & 0xff;
  // MRTD (48 bytes) at offset 48 + 136 = 184
  q.set(mrtd48, 184);
  // reportData[0:20] at offset 48 + 520 = 568
  q.set(getBytes(sovereign), 568);
  // Signature r||s at offset 632
  q.set(sigR, 632);
  q.set(sigS, 664);
  return {
    quoteHex: hexlify(q),
    expectedMrtd: keccak256(mrtd48),
    digest: sha256(q.slice(0, 632)),
  };
}

test("IntelTDXDCAPVerifier parses TDX v4 header, binds MRTD & reportData, verifies P-256 & integrates with TEEAttestationValidator", async () => {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_ATTACKER]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("10") }));
  }

  const ts = 1_766_500_000n;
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
    assert.ok(art, `Missing artifact ${name}`);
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

  const mockP256 = await deploy("MockP256Verifier");
  const idReg = await deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const tee = await deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const dcap = await deploy("IntelTDXDCAPVerifier", [ADDR_OWNER.toString(), mockP256.address.toString()]);

  const qx = keccak256(toUtf8Bytes("intel-qx"));
  const qy = keccak256(toUtf8Bytes("intel-qy"));
  await callTx(dcap, "setApprovedKey", [qx, qy, true]);

  const good = buildTdxV4Quote();
  await callTx(mockP256, "setExpectedDigest", [good.digest, true]);

  // 1. Valid quote returns true
  assert.equal((await viewCall(dcap, "verifyQuote", [good.quoteHex, good.expectedMrtd, ADDR_P1.toString()]))[0], true);

  // 2. Rejects malformed/short quote
  assert.equal((await viewCall(dcap, "verifyQuote", ["0x0400", good.expectedMrtd, ADDR_P1.toString()]))[0], false);

  // 3. Rejects wrong header version
  const badVer = buildTdxV4Quote({ version: 3 });
  assert.equal((await viewCall(dcap, "verifyQuote", [badVer.quoteHex, badVer.expectedMrtd, ADDR_P1.toString()]))[0], false);

  // 4. Rejects wrong teeType
  const badTee = buildTdxV4Quote({ teeType: 0x0 });
  assert.equal((await viewCall(dcap, "verifyQuote", [badTee.quoteHex, badTee.expectedMrtd, ADDR_P1.toString()]))[0], false);

  // 5. Rejects mismatched MRTD
  const wrongMrtd = keccak256(toUtf8Bytes("wrong-mrtd"));
  assert.equal((await viewCall(dcap, "verifyQuote", [good.quoteHex, wrongMrtd, ADDR_P1.toString()]))[0], false);

  // 6. Rejects mismatched sovereignAccount in reportData[0:20]
  assert.equal((await viewCall(dcap, "verifyQuote", [good.quoteHex, good.expectedMrtd, ADDR_ATTACKER.toString()]))[0], false);

  // 7. Rejects invalid P-256 signature
  await callTx(mockP256, "setResult", [false]);
  assert.equal((await viewCall(dcap, "verifyQuote", [good.quoteHex, good.expectedMrtd, ADDR_P1.toString()]))[0], false);
  await callTx(mockP256, "setResult", [true]);

  // 8. End-to-end integration with TEEAttestationValidator.submitDcapQuote while keeping commodityModeEnabled == true
  await callTx(idReg, "registerPrincipal", ["ipfs://p1"], PK_P1, ADDR_P1);
  await callTx(tee, "setApprovedMrtd", [good.expectedMrtd, true]);
  await callTx(tee, "setDcapVerifier", [dcap.address.toString()]);
  assert.equal((await viewCall(tee, "commodityModeEnabled"))[0], true);

  const subRes = await callTx(
    tee,
    "submitDcapQuote",
    [1n, good.quoteHex, good.expectedMrtd, keccak256(toUtf8Bytes("dcap-q1")), ts],
    PK_P1,
    ADDR_P1
  );
  assert.equal(subRes.execResult.exceptionError, undefined, "submitDcapQuote should succeed");
  assert.equal((await viewCall(tee, "isAttested", [1n]))[0], true);
  assert.equal((await viewCall(tee, "attestationMode", [1n]))[0], "HARDWARE_DCAP");
});
