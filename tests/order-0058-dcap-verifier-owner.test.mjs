import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { ROOT_DIR } from "../src/config.mjs";
import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();
const PK_P1 = hexToBytes("0x" + "11".repeat(32));
const PK_GOV = hexToBytes("0x" + "22".repeat(32));
const PK_ATK = hexToBytes("0x" + "33".repeat(32));
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_GOV = createAddressFromPrivateKey(PK_GOV);
const ADDR_ATK = createAddressFromPrivateKey(PK_ATK);
const P256_PRECOMPILE = "0x0000000000000000000000000000000000000100";

async function makeEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_P1, ADDR_GOV, ADDR_ATK]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  const ts = 1_766_500_000n;
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const acct = await vm.stateManager.getAccount(from);
    const tx = createLegacyTx(
      { nonce: acct ? acct.nonce : 0n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    return runTx(vm, { tx, block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }) });
  }
  async function deploy(name, args = [], pk = PK_P1, from = ADDR_P1) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: "0x" + art.bytecode.replace(/^0x/, "") + enc });
    assert.equal(res.execResult.exceptionError, undefined, `${name} deploy failed`);
    return { address: res.createdAddress.toString(), addrObj: res.createdAddress, iface };
  }
  async function call(c, fn, args = [], pk = PK_P1, from = ADDR_P1) {
    return sendTx({ pk, from, to: c.addrObj, data: c.iface.encodeFunctionData(fn, args) });
  }
  async function view(c, fn, args = []) {
    const res = await vm.evm.runCall({
      to: c.addrObj,
      caller: ADDR_P1,
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} view reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }
  return { deploy, call, view };
}

test("ORDER-0058 (#351): deploy-order-0058-dcap-verifier.mjs defaults to dry-run & refuses --execute", () => {
  const out = execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-order-0058-dcap-verifier.mjs")], { encoding: "utf8" });
  const plan = JSON.parse(out);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.issue, 351);
  assert.equal(plan.steps[0].constructorArgs[1], P256_PRECOMPILE);
  assert.throws(() => execFileSync("node", [path.join(ROOT_DIR, "scripts/deploy-order-0058-dcap-verifier.mjs"), "--execute"], { stdio: "pipe" }));
});

test("ORDER-0058 (#351): fresh IntelTDXDCAPVerifier is owned by active Governor & TEEAttestationValidator re-wires cleanly from Principal #1", async () => {
  const env = await makeEnv();
  const identity = await env.deploy("ERC8004IdentityRegistry", [ADDR_GOV.toString()]);
  const tee = await env.deploy("TEEAttestationValidator", [ADDR_P1.toString(), identity.address, 3600n]);
  const newDcap = await env.deploy("IntelTDXDCAPVerifier", [ADDR_GOV.toString(), P256_PRECOMPILE]);

  assert.equal((await env.view(newDcap, "owner"))[0].toLowerCase(), ADDR_GOV.toString().toLowerCase());
  assert.equal((await env.view(newDcap, "p256Verifier"))[0].toLowerCase(), P256_PRECOMPILE.toLowerCase());
  assert.equal((await env.view(newDcap, "pendingOwner"))[0], "0x0000000000000000000000000000000000000000");

  // Non-owner cannot re-wire TEEAttestationValidator
  assert.ok((await env.call(tee, "setDcapVerifier", [newDcap.address], PK_ATK, ADDR_ATK)).execResult.exceptionError);

  // Principal #1 (owner of TEEAttestationValidator) re-wires cleanly
  const r = await env.call(tee, "setDcapVerifier", [newDcap.address], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  assert.equal((await env.view(tee, "dcapVerifier"))[0].toLowerCase(), newDcap.address.toLowerCase());
});
