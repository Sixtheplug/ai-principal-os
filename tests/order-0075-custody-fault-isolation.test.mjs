import test from "node:test";
import assert from "node:assert/strict";
import solc from "solc";
import { Interface, parseEther, keccak256, toUtf8Bytes, AbiCoder, Wallet, getBytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compileAll } from "../src/compile.mjs";
import { buildPrincipal1ReanchorPlan } from "../scripts/reanchor-order-0075-valid-cid.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadCompiled() {
  const names = [
    "ResearchSandboxRegistry",
    "ERC8004IdentityRegistry",
    "EscrowArbitrator",
    "TaskOrderbook",
    "SubAgentEscrowDriverV2",
    "StateAnchor",
    "MockUsdgToken",
    "OSTreasuryRouter",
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

const MOCK_SOL = `
// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

contract MockTee75 {
    mapping(uint256 => bool) public isAttested;
    function setAttested(uint256 id, bool v) external { isAttested[id] = v; }
}
contract MockNotarized75 {
    struct NotarizedAsset {
        bool notarized; bytes32 symbolHash; address factory; address priceFeed;
        uint256 minMultiplierWad; uint256 maxMultiplierWad; uint64 notarizedAt;
    }
    mapping(address => NotarizedAsset) private _assets;
    function setAsset(address token, address feed) external {
        _assets[token] = NotarizedAsset(true, keccak256("NVDA"), address(1), feed, 1e18, 2e18, 1);
    }
    function getAsset(address token) external view returns (NotarizedAsset memory) { return _assets[token]; }
}
contract MockFeed75 {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 100e8, block.timestamp, block.timestamp, 1);
    }
    function oraclePaused() external pure returns (bool) { return false; }
}
`;
const mockOut = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity",
  sources: { "Mock75.sol": { content: MOCK_SOL } },
  settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
const mocks = {};
for (const [k, v] of Object.entries(mockOut.contracts["Mock75.sol"])) {
  mocks[k] = { abi: v.abi, bytecode: "0x" + v.evm.bytecode.object };
}

async function setupVm() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const keys = [1, 2, 3, 4].map((i) => hexToBytes("0x" + String(i).repeat(64)));
  const accounts = [];
  for (const pk of keys) {
    const addr = createAddressFromPrivateKey(pk);
    await vm.stateManager.putAccount(addr, createAccount({ nonce: 0n, balance: parseEther("100") }));
    accounts.push({ pk, addr, address: addr.toString() });
  }
  const nonces = new Map(accounts.map((a) => [a.address, 0n]));
  let blockTs = 1_800_000_000n;
  const currentBlock = () => createBlock({ header: { timestamp: blockTs, number: 1n, gasLimit: 30_000_000n } }, { common });

  const sendRaw = async (acc, to, data) => {
    const n = nonces.get(acc.address);
    const tx = createLegacyTx({ nonce: n, gasPrice: 1_000_000_000n, gasLimit: 6_000_000n, to, data }, { common }).sign(acc.pk);
    nonces.set(acc.address, n + 1n);
    const res = await runTx(vm, { tx, block: currentBlock() });
    if (res.execResult.exceptionError) {
      throw new Error(`VM_REVERT:${res.execResult.exceptionError.error}:${bytesToHex(res.execResult.returnValue)}`);
    }
    return res;
  };
  const deploy = async (acc, art, args = []) => {
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendRaw(acc, undefined, art.bytecode + enc);
    return { address: res.createdAddress.toString(), iface };
  };
  const call = async (acc, c, fn, args = []) => {
    const res = await sendRaw(acc, c.address, c.iface.encodeFunctionData(fn, args));
    const ret = res.execResult.returnValue;
    try { return c.iface.decodeFunctionResult(fn, ret); } catch { return ret; }
  };
  const view = async (c, fn, args = []) => {
    const res = await vm.evm.runCall({
      to: createAddressFromString(c.address),
      caller: accounts[0].addr,
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      block: currentBlock(),
    });
    if (res.execResult.exceptionError) throw new Error(`VIEW_REVERT:${res.execResult.exceptionError.error}`);
    return c.iface.decodeFunctionResult(fn, res.execResult.returnValue);
  };
  return { accounts, deploy, call, view, advanceTime: (sec) => { blockTs += BigInt(sec); } };
}

test("ORDER-0075 (#437): ResearchSandboxRegistry withdrawSandbox recovers 100% of USDG (including 5 USDG floor) & blocks active/over-balance withdrawals", async () => {
  const { accounts: [owner, p1, p2], deploy, call, view } = await setupVm();
  const usdg = await deploy(owner, compiled.MockUsdgToken);
  const idReg = await deploy(owner, compiled.ERC8004IdentityRegistry, [owner.address]);
  const tee = await deploy(owner, mocks.MockTee75);
  const notarized = await deploy(owner, mocks.MockNotarized75);
  const feed = await deploy(owner, mocks.MockFeed75);
  const assetAddr = "0x000000000000000000000000000000000000beef";
  await call(owner, notarized, "setAsset", [assetAddr, feed.address]);

  const frozenScorer = keccak256(toUtf8Bytes("frozen-scorer-v1"));
  const sandbox = await deploy(owner, compiled.ResearchSandboxRegistry, [
    idReg.address, tee.address, owner.address, notarized.address, owner.address, usdg.address, owner.address, frozenScorer,
  ]);

  await call(p1, idReg, "registerPrincipal", ["ipfs://p1"]);
  await call(owner, tee, "setAttested", [1n, true]);
  await call(p2, idReg, "registerPrincipal", ["ipfs://p2"]);
  await call(owner, tee, "setAttested", [2n, true]);
  await call(owner, usdg, "mint", [p1.address, 10_000_000n]);
  await call(p1, usdg, "approve", [sandbox.address, 10_000_000n]);
  await call(p1, sandbox, "depositSandbox", [1n, 10_000_000n]);

  // Start experiment -> blocks withdrawal while active
  const manifestDigest = keccak256(toUtf8Bytes("manifest-1"));
  const salt = keccak256(toUtf8Bytes("salt-1"));
  const commitment = keccak256(AbiCoder.defaultAbiCoder().encode(
    ["address", "address", "bytes32", "bytes32", "bytes32"],
    [p1.address, assetAddr, manifestDigest, salt, frozenScorer]
  ));
  await call(p1, sandbox, "commitManifest", [1n, assetAddr, commitment, manifestDigest, frozenScorer, 500_000n]);
  await assert.rejects(() => call(p1, sandbox, "withdrawSandbox", [1_000_000n]), /VM_REVERT/);

  // Unauthorized p2 cannot withdraw
  await assert.rejects(() => call(p2, sandbox, "withdrawSandbox", [1_000_000n]), /VM_REVERT/);

  // Complete experiment -> activeExperimentsOf returns to 0 -> 100% exit (including 5 USDG floor) succeeds
  await call(p1, sandbox, "revealManifest", [1n, manifestDigest, salt]);
  const evalStruct = keccak256(AbiCoder.defaultAbiCoder().encode(
    ["uint256", "address", "uint256", "bytes32", "int256", "uint256"],
    [1n, sandbox.address, 1n, manifestDigest, 200n, 10n]
  ));
  const evaluatorSig = await new Wallet(bytesToHex(p2.pk)).signMessage(getBytes(evalStruct));
  await call(p1, sandbox, "submitOosReceipt", [1n, 15n, 200n, 10n, false, evaluatorSig]);
  await assert.rejects(() => call(p1, sandbox, "withdrawSandbox", [10_000_001n]), /VM_REVERT/);

  await call(p1, sandbox, "withdrawSandbox", [10_000_000n]);
  const [balAfter] = await view(usdg, "balanceOf", [p1.address]);
  assert.equal(balAfter, 10_000_000n);
});

test("ORDER-0075 (#429): ERC8004IdentityRegistry 24h timelocked 2-step sovereign rotation enforces timelock, cancel & accept", async () => {
  const { accounts: [owner, p1, p1New, attacker], deploy, call, view, advanceTime } = await setupVm();
  const idReg = await deploy(owner, compiled.ERC8004IdentityRegistry, [owner.address]);
  await call(p1, idReg, "registerPrincipal", ["ipfs://p1"]);

  // Initiate & cancel
  await call(p1, idReg, "initiateSovereignRotation", [1n, p1New.address]);
  await assert.rejects(() => call(p1New, idReg, "acceptSovereignRotation", [1n]), /VM_REVERT/);
  await call(p1, idReg, "cancelSovereignRotation", [1n]);
  await advanceTime(24 * 3600 + 1);
  await assert.rejects(() => call(p1New, idReg, "acceptSovereignRotation", [1n]), /VM_REVERT/);

  // Re-initiate, wait 24h, reject wrong caller, accept by p1New
  await call(p1, idReg, "initiateSovereignRotation", [1n, p1New.address]);
  await advanceTime(24 * 3600 + 1);
  await assert.rejects(() => call(attacker, idReg, "acceptSovereignRotation", [1n]), /VM_REVERT/);
  await call(p1New, idReg, "acceptSovereignRotation", [1n]);

  const [sov] = await view(idReg, "principals", [1n]);
  const [newId] = await view(idReg, "agentIdOf", [p1New.address]);
  const [oldId] = await view(idReg, "agentIdOf", [p1.address]);
  assert.equal(sov.toLowerCase(), p1New.address.toLowerCase());
  assert.equal(newId, 1n);
  assert.equal(oldId, 0n);
});

test("ORDER-0075 (#431): TaskOrderbook & EscrowArbitrator finalizeUnresolvedDispute refunds escrow & unlocks juror stakes after timeout with < 2 votes", async () => {
  const { accounts: [owner, employer, worker, juror], deploy, call, view, advanceTime } = await setupVm();
  const usdg = await deploy(owner, compiled.MockUsdgToken);
  const treasury = { address: owner.address };
  const arb = await deploy(owner, compiled.EscrowArbitrator, [usdg.address, treasury.address, 1_000_000n, 1000n, 2_000_000n, 3600n]);
  const book = await deploy(owner, compiled.TaskOrderbook, [usdg.address, treasury.address, arb.address]);
  await call(owner, arb, "setTaskOrderbook", [book.address]);

  // Juror stakes 1 USDG
  await call(owner, usdg, "mint", [juror.address, 1_000_000n]);
  await call(juror, usdg, "approve", [arb.address, 1_000_000n]);
  await call(juror, arb, "stake", [1_000_000n]);

  // Employer posts 5 USDG task, worker submits, employer disputes, only 1 juror votes (< minQuorum 2)
  await call(owner, usdg, "mint", [employer.address, 5_000_000n]);
  await call(employer, usdg, "approve", [book.address, 5_000_000n]);
  await call(employer, book, "createTask", [keccak256(toUtf8Bytes("spec")), 5_000_000n, 3600n]);
  await call(worker, book, "submitWork", [1n, keccak256(toUtf8Bytes("out"))]);
  await call(employer, book, "dispute", [1n]);
  await call(juror, arb, "castVote", [1n, true]);

  // Reverts before votingDuration
  await assert.rejects(() => call(worker, book, "finalizeUnresolvedDispute", [1n]), /VM_REVERT/);

  // Succeeds permissionlessly after votingDuration, refunds employer, unlocks juror stake with 0 slash
  await advanceTime(3601);
  await call(worker, book, "finalizeUnresolvedDispute", [1n]);
  const [empBal] = await view(usdg, "balanceOf", [employer.address]);
  const [activeVotes] = await view(arb, "activeVotes", [juror.address]);
  assert.equal(empBal, 5_000_000n);
  assert.equal(activeVotes, 0n);
  await call(juror, arb, "unstake", [1_000_000n]);
  const [jurorBal] = await view(usdg, "balanceOf", [juror.address]);
  assert.equal(jurorBal, 1_000_000n);
});

test("ORDER-0075 (#432): SubAgentEscrowDriverV2 cancelExpiredDelivery is permissionless post-deadline and always refunds strictly to e.payer", async () => {
  const { accounts: [owner, payer, worker, thirdParty], deploy, call, view, advanceTime } = await setupVm();
  const usdg = await deploy(owner, compiled.MockUsdgToken);
  const idReg = await deploy(owner, compiled.ERC8004IdentityRegistry, [owner.address]);
  const treasury = { address: owner.address };
  const escrow = await deploy(owner, compiled.SubAgentEscrowDriverV2, [usdg.address, treasury.address, idReg.address, owner.address, 0n]);

  await call(owner, usdg, "mint", [payer.address, 4_000_000n]);
  await call(payer, usdg, "approve", [escrow.address, 4_000_000n]);
  const deadline = 1_800_000_000n + 3600n;
  await call(payer, escrow, "createEscrowStage0", [
    worker.address, 0n, 4_000_000n, keccak256(toUtf8Bytes("spec")), 3600n, 0n, deadline, 3600n,
  ]);

  await assert.rejects(() => call(thirdParty, escrow, "cancelExpiredDelivery", [1n]), /VM_REVERT/);
  await advanceTime(3601);
  await call(thirdParty, escrow, "cancelExpiredDelivery", [1n]);

  const [payerBal] = await view(usdg, "balanceOf", [payer.address]);
  const [tpBal] = await view(usdg, "balanceOf", [thirdParty.address]);
  assert.equal(payerBal, 4_000_000n);
  assert.equal(tpBal, 0n);
});

test("ORDER-0075 (#443) & Broadcast Guard: Principal #1 valid RFC4648 CIDv1 re-anchor increments StateAnchor epoch & scripts block test execution", async () => {
  const { accounts: [owner, p1], deploy, call, view } = await setupVm();
  const idReg = await deploy(owner, compiled.ERC8004IdentityRegistry, [owner.address]);
  await call(p1, idReg, "registerPrincipal", ["ipfs://p1"]);
  const anchor = await deploy(owner, compiled.StateAnchor, [idReg.address, owner.address]);

  const plan = buildPrincipal1ReanchorPlan();
  assert.equal(plan.cidValidRfc4648, true);
  assert.ok(!/[0189]/.test(plan.memoryCid.replace("ipfs://bafybei", "")));

  await call(p1, anchor, "anchorState", [1n, plan.stateRoot, plan.codeHash, plan.memoryCid, plan.traceCid]);
  await call(p1, anchor, "anchorState", [1n, plan.stateRoot, plan.codeHash, plan.memoryCid, plan.traceCid]);
  const [latest] = await view(anchor, "latestState", [1n]);
  assert.equal(latest.epoch, 2n);
  assert.equal(latest.memoryCid, plan.memoryCid);

  for (const script of [
    "scripts/reanchor-order-0075-valid-cid.mjs",
    "scripts/deploy-order-0075-custody-and-fault-isolation.mjs",
  ]) {
    const r = spawnSync("node", [script, "--execute"], {
      cwd: ROOT,
      env: { ...process.env, ORDER_0075_APPROVED: "1" },
      encoding: "utf8",
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr + r.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED/);
  }
});
