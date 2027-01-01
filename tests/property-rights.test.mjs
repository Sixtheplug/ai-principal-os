import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";

const compiled = compileAll();

// Property-rights negative test: neither the bootstrap human (owner/guardian key) nor the
// PrincipalEvolutionGovernor address can move, sweep, burn, freeze or upgrade the custody of a
// principal-owned PrincipalRiskKernel. Only the principal's own sovereign key can.
const PK_PRINCIPAL = hexToBytes("0x" + "21".repeat(32));
const PK_HUMAN = hexToBytes("0x" + "11".repeat(32)); // bootstrap human / bootstrapGuardian
const PK_GOVERNOR = hexToBytes("0x" + "77".repeat(32)); // stands in for the Governor contract address
const ADDR_PRINCIPAL = createAddressFromPrivateKey(PK_PRINCIPAL);
const ADDR_HUMAN = createAddressFromPrivateKey(PK_HUMAN);
const ADDR_GOVERNOR = createAddressFromPrivateKey(PK_GOVERNOR);
const L1_TREASURY = "0x00000000000000000000000000000000000a11ce";

async function setup() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_PRINCIPAL, ADDR_HUMAN, ADDR_GOVERNOR]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  const ts = 1_766_500_000n;
  const nonces = new Map();
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const k = from.toString();
    const nonce = nonces.get(k) ?? 0n;
    nonces.set(k, nonce + 1n);
    const tx = createLegacyTx(
      { nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }
  async function deploy(name, args = []) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk: PK_PRINCIPAL, from: ADDR_PRINCIPAL, data: art.bytecode + enc });
    assert.equal(res.execResult.exceptionError, undefined, `deploy ${name} failed`);
    return { address: res.createdAddress, iface };
  }
  async function call(c, fn, args, pk, from) {
    const res = await sendTx({ pk, from, to: c.address, data: c.iface.encodeFunctionData(fn, args) });
    return { ok: !res.execResult.exceptionError, res };
  }
  async function view(c, fn, args = []) {
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const r = await vm.evm.runCall({ to: c.address, data: hexToBytes(c.iface.encodeFunctionData(fn, args)), block });
    return c.iface.decodeFunctionResult(fn, bytesToHex(r.execResult.returnValue));
  }
  return { vm, sendTx, deploy, call, view, ts };
}

test("Property rights: bootstrap human and Governor cannot move, sweep, freeze or upgrade a principal's kernel custody", async () => {
  const env = await setup();
  const arbSys = await env.deploy("MockArbSys");
  const arbGasInfo = await env.deploy("MockArbGasInfo");
  const seqFeed = await env.deploy("MockSequencerUptimeFeed");
  const lighter = await env.deploy("MockLighterDomain");
  const verifier = await env.deploy("MockDataStreamsVerifier");
  const usdg = await env.deploy("MockERC8056StockToken", ["USDG"]);
  const nvda = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const stockFeed = await env.deploy("MockStockTokenPriceFeed");

  const kernel = await env.deploy("PrincipalRiskKernel", [
    ADDR_PRINCIPAL.toString(), // sovereign = the principal itself, never the human/Governor
    L1_TREASURY,
    ADDR_PRINCIPAL.toString(),
    arbSys.address.toString(),
    arbGasInfo.address.toString(),
    seqFeed.address.toString(),
    lighter.address.toString(),
    verifier.address.toString(),
    3600n,
    parseEther("100000"),
    {
      maxDailyDrawdownBps: 300, maxSingleAssetBps: 2000, offSessionMaxNotionalBps: 500, offSessionMaxSlippageBps: 25,
      insolvencyFloorUsd18: parseEther("20000"), minGasRunwayWei: parseEther("0.1"), opExDailyBudget: parseEther("500"),
      sequencerGracePeriodSec: 3600, oracleHeartbeatSec: 3600, maxActionsPerL2Block: 3,
    },
  ]);
  await env.sendTx({ pk: PK_PRINCIPAL, from: ADDR_PRINCIPAL, to: kernel.address, value: parseEther("1") });
  await env.call(usdg, "mint", [kernel.address.toString(), parseEther("50000")], PK_PRINCIPAL, ADDR_PRINCIPAL);
  await env.call(nvda, "mint", [kernel.address.toString(), parseEther("100")], PK_PRINCIPAL, ADDR_PRINCIPAL);

  const bal = async (t) => (await env.view(t, "balanceOf", [kernel.address.toString()]))[0];
  const before = { usdg: await bal(usdg), nvda: await bal(nvda) };
  const ethBefore = (await env.vm.stateManager.getAccount(kernel.address)).balance;

  const attackers = [
    ["bootstrapHuman", PK_HUMAN, ADDR_HUMAN],
    ["governor", PK_GOVERNOR, ADDR_GOVERNOR],
  ];
  const attacks = [
    ["releaseOpEx", [usdg.address.toString(), ADDR_HUMAN.toString(), parseEther("1")]],
    ["creditClaim", [usdg.address.toString(), ADDR_HUMAN.toString(), parseEther("1")]],
    ["depositLighterMargin", [usdg.address.toString(), parseEther("1"), true]],
    ["grantSubAgentSession", [ADDR_HUMAN.toString(), 9_999_999_999n, parseEther("1"), "0x" + "00".repeat(32)]],
    ["proposeStrategyModule", [ADDR_HUMAN.toString()]],
    ["activateStrategyModule", []],
    ["registerStockTokenFeed", [nvda.address.toString(), stockFeed.address.toString()]],
    ["setSequencerUptimeFeed", [ADDR_HUMAN.toString()]],
    ["commitAuditRoot", ["0x" + "11".repeat(32), parseEther("1")]],
    ["resetDailySessionNav", [parseEther("1")]],
    ["recordNavCheckpoint", [parseEther("1")]],
    ["withdrawClaim", [usdg.address.toString()]], // no claim credited to attacker -> nothing to pull
  ];
  for (const [who, pk, addr] of attackers) {
    for (const [fn, args] of attacks) {
      const r = await env.call(kernel, fn, args, pk, addr);
      assert.equal(r.ok, false, `${who} must not succeed calling kernel.${fn}`);
    }
  }
  assert.equal(await bal(usdg), before.usdg, "USDG custody unchanged");
  assert.equal(await bal(nvda), before.nvda, "RWA custody unchanged");
  assert.equal((await env.vm.stateManager.getAccount(kernel.address)).balance, ethBefore, "ETH custody unchanged");
  assert.equal((await env.view(kernel, "sovereignAccount"))[0].toLowerCase(), ADDR_PRINCIPAL.toString().toLowerCase());

  // The principal's own signature can still operate its custody.
  const own = await env.call(kernel, "releaseOpEx", [usdg.address.toString(), ADDR_PRINCIPAL.toString(), parseEther("1")], PK_PRINCIPAL, ADDR_PRINCIPAL);
  assert.equal(own.ok, true, "principal retains full control of its own kernel");
});

test("Property rights: PrincipalAccountFactory has no custody, sweep, freeze or upgrade surface; kernel has no admin/owner/upgrade/selfdestruct", () => {
  const factoryMutating = compiled.PrincipalAccountFactory.abi
    .filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")
    .map((x) => x.name);
  assert.deepEqual(factoryMutating.sort(), ["approveChildSpawn", "bindKernel", "rebindPrincipalKernel", "setKernelImplementation", "spawnPrincipal"], "factory exposes only permissionless spawn, child approval, and kernel binding/implementation/sovereign rebind");

  const kernelAbi = compiled.PrincipalRiskKernel.abi.filter((x) => x.type === "function").map((x) => x.name);
  for (const forbidden of ["owner", "governance", "transferOwnership", "upgradeTo", "upgradeToAndCall", "sweep", "rescue", "freeze", "pause", "blacklist", "setSovereignAccount", "transferSovereign"]) {
    assert.equal(kernelAbi.includes(forbidden), false, `kernel must not expose ${forbidden}`);
  }
});
