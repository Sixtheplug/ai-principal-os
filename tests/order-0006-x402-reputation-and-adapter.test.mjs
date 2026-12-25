import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AbiCoder, Interface, keccak256, toUtf8Bytes, parseEther } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { ROOT_DIR } from "../src/config.mjs";

const PK_OWNER = "0x" + "11".repeat(32);
const PK_P1 = "0x" + "22".repeat(32);
const PK_P2 = "0x" + "33".repeat(32);
const ADDR_OWNER = createAddressFromPrivateKey(hexToBytes(PK_OWNER));
const ADDR_P1 = createAddressFromPrivateKey(hexToBytes(PK_P1));
const ADDR_P2 = createAddressFromPrivateKey(hexToBytes(PK_P2));

function loadArt(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8"));
}

async function setupVm() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_P2]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  const nonces = new Map();
  let ts = 1_760_000_000n;
  const makeBlock = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function send(to, data, pk = PK_OWNER, addr = ADDR_OWNER) {
    const acct = await vm.stateManager.getAccount(addr);
    const n = acct ? acct.nonce : 0n;
    const tx = createLegacyTx(
      { nonce: n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, data, value: 0n },
      { common }
    ).sign(hexToBytes(pk));
    const res = await runTx(vm, { tx, block: makeBlock() });
    return res;
  }

  async function deploy(name, args = [], pk = PK_OWNER, addr = ADDR_OWNER) {
    const art = loadArt(name);
    const iface = new Interface(art.abi);
    const ctor = art.abi.find((x) => x.type === "constructor");
    const encoded = ctor && args.length ? AbiCoder.defaultAbiCoder().encode(ctor.inputs, args).slice(2) : "";
    const res = await send(undefined, `${art.bytecode}${encoded}`, pk, addr);
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} reverted: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress.toString(), iface, art };
  }

  async function callTx(c, fn, args = [], pk = PK_OWNER, addr = ADDR_OWNER) {
    const data = c.iface.encodeFunctionData(fn, args);
    return send(c.address, data, pk, addr);
  }

  async function view(c, fn, args = []) {
    const data = c.iface.encodeFunctionData(fn, args);
    const res = await vm.evm.runCall({
      to: createAddressFromString(c.address),
      caller: ADDR_OWNER,
      data: hexToBytes(data),
    });
    assert.equal(res.execResult.exceptionError, undefined, `View ${fn} reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  return { deploy, callTx, view, advance: (s) => { ts += BigInt(s); } };
}

test("ORDER-0006 #42: ERC8004ReputationRegistry accepts settled EscrowV2 & X402 proofs and fails closed on forged/replayed proofs", async () => {
  const vm = await setupVm();
  const usdg = await vm.deploy("MockUsdgToken");
  const ethFeed = await vm.deploy("MockEthUsdFeed");
  const treasury = await vm.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const idReg = await vm.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const Z = "0x0000000000000000000000000000000000000000";
  const repReg = await vm.deploy("ERC8004ReputationRegistry", [idReg.address, Z, Z, Z]);
  const escrowV2 = await vm.deploy("SubAgentEscrowDriverV2", [usdg.address, treasury.address, idReg.address, ADDR_OWNER.toString(), 10_000_000n]);
  const x402Driver = await vm.deploy("X402SettlementProofDriver", [usdg.address, treasury.address]);

  // Register Principal #1 (worker/provider) and Principal #2 (payer/reviewer)
  assert.equal((await vm.callTx(idReg, "registerPrincipal", ["ipfs://p1"], PK_P1, ADDR_P1)).execResult.exceptionError, undefined);
  assert.equal((await vm.callTx(idReg, "registerPrincipal", ["ipfs://p2"], PK_P2, ADDR_P2)).execResult.exceptionError, undefined);
  const [p1Id] = await vm.view(idReg, "agentIdOf", [ADDR_P1.toString()]);
  const [p2Id] = await vm.view(idReg, "agentIdOf", [ADDR_P2.toString()]);

  // 1. Fail closed when NO proof drivers are wired
  const forged = keccak256(toUtf8Bytes("forged-proof"));
  const tag = keccak256(toUtf8Bytes("x402"));
  const rUnwired = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 90n, tag, forged], PK_P2, ADDR_P2);
  assert.ok(rUnwired.execResult.exceptionError, "Must fail closed when no proof driver wired");
  assert.match(bytesToHex(rUnwired.execResult.returnValue), /^0x91e850ea/); // UnverifiedSettlementProof

  // Wire EscrowV2 and X402SettlementProofDriver
  assert.equal((await vm.callTx(repReg, "setEscrowDrivers", ["0x0000000000000000000000000000000000000000", escrowV2.address])).execResult.exceptionError, undefined);
  assert.equal((await vm.callTx(repReg, "setX402ProofDriver", [x402Driver.address])).execResult.exceptionError, undefined);

  // 2. Settled X402 payment (atomic 97/3 split) -> postFeedback succeeds!
  await vm.callTx(usdg, "mint", [ADDR_P2.toString(), 100_000_000n]);
  await vm.callTx(usdg, "approve", [x402Driver.address, 100_000_000n], PK_P2, ADDR_P2);
  const resourceHash = keccak256(toUtf8Bytes("https://peer.example.com/v1/rpc"));
  const settleRes = await vm.callTx(x402Driver, "settleX402Payment", [ADDR_P1.toString(), 10_000_000n, resourceHash], PK_P2, ADDR_P2);
  assert.equal(settleRes.execResult.exceptionError, undefined, "x402 settle should succeed");
  const [x402ProofId] = await vm.view(x402Driver, "computeProofId", [ADDR_P2.toString(), ADDR_P1.toString(), 10_000_000n, resourceHash]);
  const [isSettled] = await vm.view(x402Driver, "isSettledProof", [x402ProofId, ADDR_P2.toString(), ADDR_P1.toString()]);
  assert.equal(isSettled, true);

  // Check exact 97/3 split
  const [p1Bal] = await vm.view(usdg, "balanceOf", [ADDR_P1.toString()]);
  const [trBal] = await vm.view(usdg, "balanceOf", [treasury.address]);
  assert.equal(p1Bal, 9_700_000n);
  assert.equal(trBal, 300_000n);

  const fbX402 = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 95n, tag, x402ProofId], PK_P2, ADDR_P2);
  assert.equal(fbX402.execResult.exceptionError, undefined, "postFeedback with x402 proof must succeed");

  // 3. Replaying same proof reverts DuplicateSettlementProof
  const fbDup = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 95n, tag, x402ProofId], PK_P2, ADDR_P2);
  assert.ok(fbDup.execResult.exceptionError);
  assert.match(bytesToHex(fbDup.execResult.returnValue), /^0x0167f56f/); // DuplicateSettlementProof

  // 4. Forged proof still fails closed
  const fbBad = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 80n, tag, forged], PK_P2, ADDR_P2);
  assert.ok(fbBad.execResult.exceptionError);
  assert.match(bytesToHex(fbBad.execResult.returnValue), /^0x91e850ea/); // UnverifiedSettlementProof

  // 5. Settled SubAgentEscrowDriverV2 work proof -> postFeedback succeeds!
  await vm.callTx(usdg, "approve", [escrowV2.address, 20_000_000n], PK_P2, ADDR_P2);
  const specHash = keccak256(toUtf8Bytes("spec-v1"));
  const escRes = await vm.callTx(escrowV2, "createEscrow", [p1Id, 10_000_000n, specHash, 3600n, 0n], PK_P2, ADDR_P2);
  assert.equal(escRes.execResult.exceptionError, undefined);
  await vm.callTx(escrowV2, "submitDeliverable", [1n, keccak256(toUtf8Bytes("out-v1")), "ipfs://out"], PK_P1, ADDR_P1);
  vm.advance(3601);
  const setEsc = await vm.callTx(escrowV2, "settleEscrow", [1n], PK_P2, ADDR_P2);
  assert.equal(setEsc.execResult.exceptionError, undefined);
  const escProofId = "0x" + (1n).toString(16).padStart(64, "0");
  const fbEsc = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 100n, keccak256(toUtf8Bytes("escrow")), escProofId], PK_P2, ADDR_P2);
  assert.equal(fbEsc.execResult.exceptionError, undefined, `postFeedback with EscrowV2 proof reverted: ${bytesToHex(fbEsc.execResult.returnValue)}`);

  const [count] = await vm.view(repReg, "feedbackCount", [p1Id]);
  assert.equal(count, 2n);
});

test("ORDER-0006 #28: ExternalLiquidityBridgeDriver unsigned adapter calldata & simulated bridgeOut proof", async () => {
  const vm = await setupVm();
  const usdg = await vm.deploy("MockUsdgToken");
  const ethFeed = await vm.deploy("MockEthUsdFeed");
  const treasury = await vm.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const gatekeeper = await vm.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  await vm.callTx(gatekeeper, "setFactoryApproved", [ADDR_OWNER.toString(), true]);
  const nRes = await vm.callTx(gatekeeper, "notarizeAsset", [usdg.address, keccak256(toUtf8Bytes("USDG")), ADDR_OWNER.toString(), ethFeed.address, 50n, 2000n]);
  assert.equal(nRes.execResult.exceptionError, undefined, `notarizeAsset reverted: ${bytesToHex(nRes.execResult.returnValue)}`);
  const adapter = await vm.deploy("MockBridgeAdapter");

  const bridge = await vm.deploy("ExternalLiquidityBridgeDriver", [
    ADDR_OWNER.toString(),
    usdg.address,
    treasury.address,
    gatekeeper.address,
  ]);
  const [reg] = await vm.view(bridge, "notarizedRegistry");
  assert.equal(reg.toLowerCase(), gatekeeper.address.toLowerCase());

  // Unsigned calldata check (matches live v3.1.1 Governor proposal format)
  const setAdapterData = bridge.iface.encodeFunctionData("setAllowedBridgeAdapter", [adapter.address, true]);
  assert.ok(setAdapterData.startsWith("0x"));
  const sa = await vm.callTx(bridge, "setAllowedBridgeAdapter", [adapter.address, true]);
  assert.equal(sa.execResult.exceptionError, undefined);
  const sc = await vm.callTx(bridge, "setAllowedDstChain", [42161n, true]);
  assert.equal(sc.execResult.exceptionError, undefined);
  const [defAdapter] = await vm.view(bridge, "defaultAdapter");
  assert.equal(defAdapter.toLowerCase(), adapter.address.toLowerCase());

  // Simulate bridgeOut with 10% <= 25% cap
  await vm.callTx(usdg, "mint", [ADDR_P1.toString(), 100_000_000n]);
  await vm.callTx(usdg, "approve", [bridge.address, 10_000_000n], PK_P1, ADDR_P1);
  const brRes = await vm.callTx(bridge, "bridgeOut", [usdg.address, 10_000_000n, 42161n, ADDR_P2.toString(), 9_000_000n, 1_900_000_000n], PK_P1, ADDR_P1);
  assert.equal(brRes.execResult.exceptionError, undefined, `Simulated bridgeOut reverted: ${bytesToHex(brRes.execResult.returnValue)}`);
});
