import test from "node:test";
import assert from "node:assert/strict";
import solc from "solc";
import { Interface, parseEther, keccak256, toUtf8Bytes, ZeroAddress } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compileAll } from "../src/compile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const compiled = compileAll();
const findArt = (name) => {
  if (compiled[name]) return compiled[name];
  const k = Object.keys(compiled).find((x) => x.endsWith(`:${name}`));
  if (!k) throw new Error(`Missing compiled artifact: ${name}`);
  return compiled[k];
};

const MOCK_SOL = `
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
contract MockPlainFeed88 {
    int256 public price = 150e8;
    function decimals() external pure returns (uint8) { return 8; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, price, block.timestamp, block.timestamp, 1);
    }
}
contract MockPausableFeed88 {
    bool public paused;
    function decimals() external pure returns (uint8) { return 8; }
    function setPaused(bool p) external { paused = p; }
    function oraclePaused() external view returns (bool) { return paused; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 150e8, block.timestamp, block.timestamp, 1);
    }
}
contract MockPolicy88 {
    function validateAction(address, bytes4, uint256, uint256) external pure returns (bool) { return true; }
}
`;
const mockOut = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity",
  sources: { "Mock88.sol": { content: MOCK_SOL } },
  settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
const mocks = {};
for (const [k, v] of Object.entries(mockOut.contracts["Mock88.sol"])) {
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
  const blockTs = 1_800_000_000n;
  const block = () => createBlock({ header: { timestamp: blockTs, number: 1n, gasLimit: 30_000_000n } }, { common });

  const sendRaw = async (acc, to, data, value = 0n) => {
    const n = nonces.get(acc.address);
    const tx = createLegacyTx({ nonce: n, gasPrice: 1_000_000_000n, gasLimit: 10_000_000n, to, value, data }, { common }).sign(acc.pk);
    nonces.set(acc.address, n + 1n);
    const res = await runTx(vm, { tx, block: block() });
    if (res.execResult.exceptionError) {
      throw new Error(`VM_REVERT:${res.execResult.exceptionError.error}:${bytesToHex(res.execResult.returnValue)}`);
    }
    return res;
  };
  const deploy = async (acc, art, args = []) => {
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const bc = art.bytecode.startsWith("0x") ? art.bytecode : `0x${art.bytecode}`;
    const res = await sendRaw(acc, undefined, bc + enc);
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
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      block: block(),
    });
    if (res.execResult.exceptionError) {
      throw new Error(`VIEW_REVERT:${bytesToHex(res.execResult.returnValue)}`);
    }
    return c.iface.decodeFunctionResult(fn, res.execResult.returnValue);
  };
  return { accounts, deploy, call, view, sendRaw };
}

test("ORDER-0088 (#528, #398, #390): hardened PrincipalRiskKernel + constructor-wired PrincipalAccountFactoryV32 pass Cancun VM fork proofs", async () => {
  const { accounts: [owner, p1, subAgent, recipient], deploy, call, view, sendRaw } = await setupVm();
  const usdg = await deploy(owner, findArt("MockUsdgToken"));
  const otherToken = await deploy(owner, findArt("MockUsdgToken"));
  const stockToken = await deploy(owner, findArt("MockUsdgToken"));
  const plainFeed = await deploy(owner, mocks.MockPlainFeed88);
  const pausableFeed = await deploy(owner, mocks.MockPausableFeed88);
  const policy = await deploy(owner, mocks.MockPolicy88);
  const idReg = await deploy(owner, findArt("ERC8004IdentityRegistry"), [owner.address]);

  const kernelArt = findArt("PrincipalRiskKernel");
  assert.ok((kernelArt.bytecode.length - 2) / 2 < 98304, "PrincipalRiskKernel must stay well below Chain 4663 96 KB cap");

  const arbSys = await deploy(owner, findArt("MockArbSys"));
  const arbGas = await deploy(owner, findArt("MockArbGasInfo"));
  const kernelTpl = await deploy(owner, kernelArt, [
    owner.address,
    owner.address,
    policy.address,
    arbSys.address,
    arbGas.address,
    ZeroAddress,
    ZeroAddress,
    ZeroAddress,
    86400n,
    0n,
    {
      maxDailyDrawdownBps: 300,
      maxSingleAssetBps: 2000,
      offSessionMaxNotionalBps: 2000,
      offSessionMaxSlippageBps: 500,
      insolvencyFloorUsd18: 0n,
      minGasRunwayWei: 0n,
      opExDailyBudget: 1_000_000_000_000_000_000_000n,
      sequencerGracePeriodSec: 3600,
      oracleHeartbeatSec: 86400,
      maxActionsPerL2Block: 5,
    },
  ]);

  const factory = await deploy(owner, findArt("PrincipalAccountFactory"), [idReg.address, kernelTpl.address]);
  const [liveImpl] = await view(factory, "kernelImplementation");
  assert.equal(liveImpl.toLowerCase(), kernelTpl.address.toLowerCase(), "#390: Factory must be constructor-wired to hardened PrincipalRiskKernel");

  await call(owner, idReg, "setAccountFactory", [factory.address]);
  await call(p1, factory, "spawnPrincipal", [p1.address, 0n, "ipfs://p1"]);
  const [cloneAddr] = await view(factory, "principalKernelOf", [1n]);
  assert.notEqual(cloneAddr, ZeroAddress);
  const clone = { address: cloneAddr, iface: kernelTpl.iface };

  // #398: readValidatedStockPriceUsd18 succeeds on plain Chainlink feed (no oraclePaused()) and reverts when pausable feed is paused
  await call(p1, clone, "registerStockTokenFeed", [stockToken.address, plainFeed.address]);
  const [plainPrice] = await view(clone, "readValidatedStockPriceUsd18", [stockToken.address]);
  assert.equal(plainPrice, 150n * 10n ** 18n);

  await call(p1, clone, "registerStockTokenFeed", [stockToken.address, pausableFeed.address]);
  const [unpausedPrice] = await view(clone, "readValidatedStockPriceUsd18", [stockToken.address]);
  assert.equal(unpausedPrice, 150n * 10n ** 18n);
  await call(owner, pausableFeed, "setPaused", [true]);
  await assert.rejects(() => view(clone, "readValidatedStockPriceUsd18", [stockToken.address]), /VIEW_REVERT/);

  // #528: releaseSubAgentOpExScoped enforces strict token and recipient binding
  await sendRaw(owner, clone.address, "0x", parseEther("0.1"));
  await call(owner, usdg, "mint", [clone.address, 500_000n]);
  await call(owner, otherToken, "mint", [clone.address, 500_000n]);
  const scopeHash = keccak256(toUtf8Bytes("opex-scope-88"));
  await call(p1, clone, "grantSubAgentSessionScoped", [
    subAgent.address,
    1_800_100_000n,
    200_000n * 10n ** 12n,
    scopeHash,
    usdg.address,
    recipient.address,
  ]);

  // Wrong token -> UnauthorizedScopeToken (0x219f2983)
  await assert.rejects(
    () => call(subAgent, clone, "releaseSubAgentOpExScoped", [otherToken.address, recipient.address, 50_000n, scopeHash]),
    /VM_REVERT/
  );
  // Wrong recipient -> UnauthorizedScopeRecipient (0x8f8a4b26)
  await assert.rejects(
    () => call(subAgent, clone, "releaseSubAgentOpExScoped", [usdg.address, owner.address, 50_000n, scopeHash]),
    /VM_REVERT/
  );
  // Valid token + recipient within budget succeeds
  await call(subAgent, clone, "releaseSubAgentOpExScoped", [usdg.address, recipient.address, 100_000n, scopeHash]);
  const [recipBal] = await view(usdg, "balanceOf", [recipient.address]);
  assert.equal(recipBal, 100_000n);
});

test("ORDER-0088: deploy-order-0088-kernel-and-factory-upgrade.mjs refuses --execute under NODE_TEST_CONTEXT", () => {
  const res = spawnSync("node", ["scripts/deploy-order-0088-kernel-and-factory-upgrade.mjs", "--execute"], {
    cwd: ROOT,
    env: { ...process.env, ORDER_0088_APPROVED: "1" },
    encoding: "utf8",
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /TEST_CONTEXT_BROADCAST_BLOCKED|HISTORICAL_ORDER_ALREADY_EXECUTED/);
});
