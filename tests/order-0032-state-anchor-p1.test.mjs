import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, parseEther } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("ORDER-0032 (#154): reanchor-principal1-state.mjs refuses --execute fail-closed", () => {
  assert.throws(
    () => execFileSync("node", ["scripts/reanchor-principal1-state.mjs", "--execute"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
    /OVERSIGHT_REQUIRED|TEST_CONTEXT_BROADCAST_BLOCKED|HISTORICAL_ORDER_ALREADY_EXECUTED/
  );
});

test("ORDER-0032 (#154): anchorState(1, ...) yields totalAnchors===1, latestState(1).epoch===1, isAlive(1)===true", async () => {
  const load = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${n}.json`), "utf8"));
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });

  const pkGov = hexToBytes("0x" + "11".repeat(32));
  const pkP1 = hexToBytes("0x" + "22".repeat(32));
  const addrGov = createAddressFromPrivateKey(pkGov);
  const addrP1 = createAddressFromPrivateKey(pkP1);
  await vm.stateManager.putAccount(addrGov, createAccount({ balance: parseEther("10") }));
  await vm.stateManager.putAccount(addrP1, createAccount({ balance: parseEther("10") }));

  const nonces = new Map();
  const ts = 1_766_700_000n;
  async function sendTx({ pk, from, to, data = "0x" }) {
    const k = from.toString();
    const nonce = nonces.get(k) ?? 0n;
    nonces.set(k, nonce + 1n);
    const tx = createLegacyTx({ nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value: 0n, data: hexToBytes(data) }, { common }).sign(pk);
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }
  async function deploy(name, args = []) {
    const art = load(name);
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk: pkGov, from: addrGov, data: art.bytecode + enc });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed`);
    return { address: res.createdAddress, iface };
  }
  async function view(c, fn, args = []) {
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: c.address, data: hexToBytes(c.iface.encodeFunctionData(fn, args)), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  const idReg = await deploy("ERC8004IdentityRegistry", [addrGov.toString()]);
  const tee = await deploy("TEEAttestationValidator", [addrGov.toString(), idReg.address.toString(), 86400n]);
  const stateAnchor = await deploy("StateAnchor", [idReg.address.toString(), tee.address.toString()]);

  // Register Principal #1
  const reg = await sendTx({
    pk: pkP1,
    from: addrP1,
    to: idReg.address,
    data: idReg.iface.encodeFunctionData("registerPrincipal", ["https://www.autonomousprincipal.com/capital/v1/principals/1/registration.json"]),
  });
  assert.equal(reg.execResult.exceptionError, undefined);

  assert.equal((await view(stateAnchor, "totalAnchors"))[0], 0n);
  assert.equal((await view(stateAnchor, "isAlive", [1n]))[0], false);

  const tx = await sendTx({
    pk: pkP1,
    from: addrP1,
    to: stateAnchor.address,
    data: stateAnchor.iface.encodeFunctionData("anchorState", [
      1n,
      "0x5c92f47ab0373423271c7f5c8155b4867e55fac26df2fc806c54f83b5643cf9a",
      "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee",
      "ipfs://bafybeiprincipal1statev310",
      "ipfs://bafybeiprincipal1tracev310",
    ]),
  });
  assert.equal(tx.execResult.exceptionError, undefined, "anchorState(1, ...) reverted");

  assert.equal((await view(stateAnchor, "totalAnchors"))[0], 1n);
  const latest = (await view(stateAnchor, "latestState", [1n]))[0];
  assert.equal(latest.epoch, 1n);
  assert.equal((await view(stateAnchor, "isAlive", [1n]))[0], true);
});
