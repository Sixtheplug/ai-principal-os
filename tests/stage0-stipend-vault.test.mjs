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
const PK_PAYER = hexToBytes("0x" + "22".repeat(32));
const PK_WORKER_EMPTY = hexToBytes("0x" + "33".repeat(32));
const PK_WORKER_FUNDED = hexToBytes("0x" + "44".repeat(32));
const PK_ATTACKER = hexToBytes("0x" + "55".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_PAYER = createAddressFromPrivateKey(PK_PAYER);
const ADDR_WORKER_EMPTY = createAddressFromPrivateKey(PK_WORKER_EMPTY);
const ADDR_WORKER_FUNDED = createAddressFromPrivateKey(PK_WORKER_FUNDED);
const ADDR_ATTACKER = createAddressFromPrivateKey(PK_ATTACKER);

function errSel(sig) {
  return keccak256(toUtf8Bytes(sig)).slice(0, 10);
}

async function setup() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  await vm.stateManager.putAccount(ADDR_OWNER, createAccount({ balance: parseEther("10") }));
  await vm.stateManager.putAccount(ADDR_PAYER, createAccount({ balance: parseEther("10") }));
  await vm.stateManager.putAccount(ADDR_WORKER_FUNDED, createAccount({ balance: parseEther("0.01") }));
  await vm.stateManager.putAccount(ADDR_ATTACKER, createAccount({ balance: parseEther("1") }));

  const nonces = new Map();
  const ts = 1_766_500_000n;

  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const key = from.toString();
    const nonce = nonces.get(key) ?? 0n;
    nonces.set(key, nonce + 1n);
    const tx = createLegacyTx(
      { nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }

  async function deploy(name, args = []) {
    const art = compiled[name];
    assert.ok(art, `Missing artifact ${name}`);
    const iface = new Interface(art.abi);
    const encoded = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk: PK_OWNER, from: ADDR_OWNER, data: art.bytecode + encoded });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed`);
    return { address: res.createdAddress, iface, deployedBytes: art.deployedBytes };
  }

  async function callTx(c, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER, value = 0n) {
    return sendTx({ pk, from, to: c.address, data: c.iface.encodeFunctionData(fn, args), value });
  }

  async function viewCall(c, fn, args = []) {
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: c.address, data: hexToBytes(c.iface.encodeFunctionData(fn, args)), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  const usdg = await deploy("MockUsdgToken");
  const ethFeed = await deploy("MockEthUsdFeed");
  const idReg = await deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const treasury = await deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address.toString(), ethFeed.address.toString(), 10_000_000_000n]);
  const escrowV1 = await deploy("SubAgentEscrowDriver", [ADDR_OWNER.toString(), idReg.address.toString(), usdg.address.toString(), treasury.address.toString(), 1500]);
  const vault = await deploy("Stage0StipendVault", [escrowV1.address.toString(), "0x0000000000000000000000000000000000000000", ADDR_OWNER.toString()]);

  return { vm, usdg, escrowV1, vault, sendTx, callTx, viewCall };
}

test("Stage0StipendVault compiles well below 3,500 B target", () => {
  const art = compiled.Stage0StipendVault;
  assert.ok(art, "Stage0StipendVault artifact missing");
  assert.ok(art.deployedBytes < 3500, `Expected < 3500 B, got ${art.deployedBytes}`);
});

test("Stage0StipendVault enforces escrow gate, zero-balance check, one-time anti-Sybil, float exhaustion & owner caps", async () => {
  const { vm, usdg, escrowV1, vault, sendTx, callTx, viewCall } = await setup();

  // Fund vault with exact 1 stipend (0.00005 ETH)
  const stipend = parseEther("0.00005");
  await sendTx({ pk: PK_OWNER, from: ADDR_OWNER, to: vault.address, value: stipend });

  // Mint 10 USDG to payer and approve escrowV1
  await callTx(usdg, "mint", [ADDR_PAYER.toString(), 10_000_000n]);
  await callTx(usdg, "approve", [escrowV1.address.toString(), 10_000_000n], PK_PAYER, ADDR_PAYER);

  // 1. Reverts InsufficientClaimableEscrow when claimable < 5_000_000
  await callTx(escrowV1, "fundEscrowUsdg", [ADDR_WORKER_EMPTY.toString(), 4_999_999n], PK_PAYER, ADDR_PAYER);
  const lowRes = await callTx(vault, "dripStipend", [ADDR_WORKER_EMPTY.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(lowRes.execResult.exceptionError);
  assert.ok(bytesToHex(lowRes.execResult.returnValue).startsWith(errSel("InsufficientClaimableEscrow(uint256,uint256)")));

  // 2. Reverts WorkerAlreadyFunded when worker.balance >= stipendWei
  const fundedRes = await callTx(vault, "dripStipend", [ADDR_WORKER_FUNDED.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(fundedRes.execResult.exceptionError);
  assert.ok(bytesToHex(fundedRes.execResult.returnValue).startsWith(errSel("WorkerAlreadyFunded()")));

  // Top up worker escrow to exact $5.00 USDG (5_000_000)
  await callTx(escrowV1, "fundEscrowUsdg", [ADDR_WORKER_EMPTY.toString(), 1n], PK_PAYER, ADDR_PAYER);
  const [elig, amt, reason] = await viewCall(vault, "isEligible", [ADDR_WORKER_EMPTY.toString()]);
  assert.equal(elig, true);
  assert.equal(amt, 5_000_000n);
  assert.equal(reason, "ELIGIBLE");

  // 3. Succeeds permissionlessly and transfers exact 0.00005 ETH
  const okRes = await callTx(vault, "dripStipend", [ADDR_WORKER_EMPTY.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.equal(okRes.execResult.exceptionError, undefined, "dripStipend should succeed");
  const wAcct = await vm.stateManager.getAccount(ADDR_WORKER_EMPTY);
  assert.equal(wAcct.balance, stipend);
  assert.equal((await viewCall(vault, "stipendPaid", [ADDR_WORKER_EMPTY.toString()]))[0], true);

  // 4. Reverts AlreadyStipended on second call for same worker
  const dupRes = await callTx(vault, "dripStipend", [ADDR_WORKER_EMPTY.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(dupRes.execResult.exceptionError);
  assert.ok(bytesToHex(dupRes.execResult.returnValue).startsWith(errSel("AlreadyStipended()")));

  // 5. Reverts InsufficientVaultBalance when vault ETH is depleted
  const emptyVaultRes = await callTx(vault, "dripStipend", [ADDR_PAYER.toString()], PK_ATTACKER, ADDR_ATTACKER);
  // Note: PAYER already has balance; test with fresh empty worker ADDR_WORKER_FRESH
  const ADDR_FRESH = createAddressFromPrivateKey(hexToBytes("0x" + "66".repeat(32)));
  const depletedRes = await callTx(vault, "dripStipend", [ADDR_FRESH.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(emptyVaultRes.execResult.exceptionError);
  assert.ok(depletedRes.execResult.exceptionError);
  assert.ok(bytesToHex(depletedRes.execResult.returnValue).startsWith(errSel("InsufficientVaultBalance()")));

  // 6. Reverts on non-owner setParameters and enforces MAX_STIPEND_WEI cap
  const nonOwnerRes = await callTx(vault, "setParameters", [parseEther("0.0001"), 5_000_000n], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(nonOwnerRes.execResult.exceptionError);
  assert.ok(bytesToHex(nonOwnerRes.execResult.returnValue).startsWith(errSel("NotOwner()")));

  const overCapRes = await callTx(vault, "setParameters", [parseEther("0.001"), 5_000_000n], PK_OWNER, ADDR_OWNER);
  assert.ok(overCapRes.execResult.exceptionError);
  assert.ok(bytesToHex(overCapRes.execResult.returnValue).startsWith(errSel("InvalidParameters()")));

  const goodParamRes = await callTx(vault, "setParameters", [parseEther("0.0001"), 2_000_000n], PK_OWNER, ADDR_OWNER);
  assert.equal(goodParamRes.execResult.exceptionError, undefined);
  assert.equal((await viewCall(vault, "stipendWei"))[0], parseEther("0.0001"));
  assert.equal((await viewCall(vault, "minClaimableUsdg6"))[0], 2_000_000n);
});
