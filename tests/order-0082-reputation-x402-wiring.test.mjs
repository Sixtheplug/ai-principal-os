import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AbiCoder, Interface, keccak256, toUtf8Bytes, parseEther, ZeroAddress } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { ROOT_DIR } from "../src/config.mjs";

const PK_GOV = "0x" + "11".repeat(32);
const PK_P1 = "0x" + "22".repeat(32);
const PK_P2 = "0x" + "33".repeat(32);
const PK_UNREG = "0x" + "44".repeat(32);
const ADDR_GOV = createAddressFromPrivateKey(hexToBytes(PK_GOV));
const ADDR_P1 = createAddressFromPrivateKey(hexToBytes(PK_P1));
const ADDR_P2 = createAddressFromPrivateKey(hexToBytes(PK_P2));
const ADDR_UNREG = createAddressFromPrivateKey(hexToBytes(PK_UNREG));

function loadArt(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8"));
}

async function setupVm() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_GOV, ADDR_P1, ADDR_P2, ADDR_UNREG]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  const makeBlock = () => createBlock({ header: { timestamp: 1_760_000_000n, gasLimit: 30_000_000n } }, { common });

  async function send(to, data, pk = PK_GOV, addr = ADDR_GOV) {
    const acct = await vm.stateManager.getAccount(addr);
    const tx = createLegacyTx(
      { nonce: acct ? acct.nonce : 0n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, data, value: 0n },
      { common }
    ).sign(hexToBytes(pk));
    return runTx(vm, { tx, block: makeBlock() });
  }

  async function deploy(name, args = [], pk = PK_GOV, addr = ADDR_GOV) {
    const art = loadArt(name);
    const iface = new Interface(art.abi);
    const ctor = art.abi.find((x) => x.type === "constructor");
    const encoded = ctor && args.length ? AbiCoder.defaultAbiCoder().encode(ctor.inputs, args).slice(2) : "";
    const res = await send(undefined, `${art.bytecode}${encoded}`, pk, addr);
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} reverted`);
    return { address: res.createdAddress.toString(), iface };
  }

  async function callTx(c, fn, args = [], pk = PK_GOV, addr = ADDR_GOV) {
    return send(c.address, c.iface.encodeFunctionData(fn, args), pk, addr);
  }

  async function view(c, fn, args = []) {
    const res = await vm.evm.runCall({
      to: createAddressFromString(c.address),
      caller: ADDR_GOV,
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
    });
    assert.equal(res.execResult.exceptionError, undefined, `View ${fn} reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  return { deploy, callTx, view };
}

test("ORDER-0082 (#482, #460): constructor-wired ERC8004ReputationRegistry + ORDER-0078 X402 + reviewerAgentId enforcement + UnderwritingSlashingVault", async () => {
  const vm = await setupVm();

  // 1. Deploy Identity, USDG, Treasury, X402 (ORDER-0078), EscrowV2
  const idReg = await vm.deploy("ERC8004IdentityRegistry", [ADDR_GOV.toString()]);
  const usdg = await vm.deploy("MockUsdgToken", []);
  const ethFeed = await vm.deploy("MockEthUsdFeed", []);
  const treasury = await vm.deploy("OSTreasuryRouter", [ADDR_GOV.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const x402 = await vm.deploy("X402SettlementProofDriver", [usdg.address, treasury.address]);
  const escrowV2 = await vm.deploy("MockEscrowProofVerifier", []);

  // 2. Deploy patched ERC8004ReputationRegistry atomically wired in constructor (Day-1 Governor-quorum-safe)
  const repReg = await vm.deploy("ERC8004ReputationRegistry", [
    idReg.address,
    ZeroAddress,
    escrowV2.address,
    x402.address,
  ]);

  assert.equal((await vm.view(repReg, "x402ProofDriver", []))[0].toLowerCase(), x402.address.toLowerCase());
  assert.equal((await vm.view(repReg, "escrowDriverV2", []))[0].toLowerCase(), escrowV2.address.toLowerCase());
  assert.equal((await vm.view(repReg, "owner", []))[0].toLowerCase(), ADDR_GOV.toString().toLowerCase());

  // Register Principal #1 and Principal #2
  await vm.callTx(idReg, "registerPrincipal", ["https://www.autonomousprincipal.com/capital/v1/principals/1/registration.json"], PK_P1, ADDR_P1);
  await vm.callTx(idReg, "registerPrincipal", ["https://www.autonomousprincipal.com/capital/v1/principals/2/registration.json"], PK_P2, ADDR_P2);
  const p1Id = (await vm.view(idReg, "agentIdOf", [ADDR_P1.toString()]))[0];
  const p2Id = (await vm.view(idReg, "agentIdOf", [ADDR_P2.toString()]))[0];
  assert.equal(p1Id, 1n);
  assert.equal(p2Id, 2n);

  // Fund P1 with USDG & approve x402
  await vm.callTx(usdg, "mint", [ADDR_P1.toString(), 100_000_000n]);
  await vm.callTx(usdg, "approve", [x402.address, 100_000_000n], PK_P1, ADDR_P1);

  const reqHash = keccak256(toUtf8Bytes("RECURRING_INFERENCE_CALL"));
  const amount = 10_000_000n;

  // 3. First x402 payment (nonce 0) -> postFeedback succeeds
  const [nonce0] = await vm.view(x402, "payerNonces", [ADDR_P1.toString()]);
  assert.equal(nonce0, 0n);
  const [proof0] = await vm.view(x402, "computeProofId", [ADDR_P1.toString(), ADDR_P2.toString(), amount, reqHash]);
  const pay0 = await vm.callTx(x402, "settleX402Payment", [ADDR_P2.toString(), amount, reqHash], PK_P1, ADDR_P1);
  assert.equal(pay0.execResult.exceptionError, undefined);

  // #460: Spoofed reviewerAgentId == 0 MUST revert
  const spoof0 = await vm.callTx(repReg, "postFeedback", [p2Id, 0n, 85n, keccak256(toUtf8Bytes("spoof0")), proof0], PK_P1, ADDR_P1);
  assert.notEqual(spoof0.execResult.exceptionError, undefined, "reviewerAgentId == 0 must revert");

  // #460: Spoofed reviewerAgentId == 99 (mismatch) MUST revert
  const spoofMismatch = await vm.callTx(repReg, "postFeedback", [p2Id, 99n, 85n, keccak256(toUtf8Bytes("mismatch")), proof0], PK_P1, ADDR_P1);
  assert.notEqual(spoofMismatch.execResult.exceptionError, undefined, "mismatched reviewerAgentId must revert");

  // #460: Unregistered caller MUST revert
  const unregCall = await vm.callTx(repReg, "postFeedback", [p2Id, p1Id, 85n, keccak256(toUtf8Bytes("unreg")), proof0], PK_UNREG, ADDR_UNREG);
  assert.notEqual(unregCall.execResult.exceptionError, undefined, "unregistered caller must revert");

  // Valid postFeedback with P1's true agentId (1) succeeds
  const okFb0 = await vm.callTx(repReg, "postFeedback", [p2Id, p1Id, 85n, keccak256(toUtf8Bytes("x402_0")), proof0], PK_P1, ADDR_P1);
  assert.equal(okFb0.execResult.exceptionError, undefined, "valid postFeedback #0 must succeed");

  // Replay of proof0 MUST revert
  const replay0 = await vm.callTx(repReg, "postFeedback", [p2Id, p1Id, 85n, keccak256(toUtf8Bytes("x402_0")), proof0], PK_P1, ADDR_P1);
  assert.notEqual(replay0.execResult.exceptionError, undefined, "replayed proof0 must revert");

  // 4. Recurring identical x402 payment (nonce 1) -> postFeedback succeeds (#459 + #482)
  const [nonce1] = await vm.view(x402, "payerNonces", [ADDR_P1.toString()]);
  assert.equal(nonce1, 1n);
  const [proof1] = await vm.view(x402, "computeProofId", [ADDR_P1.toString(), ADDR_P2.toString(), amount, reqHash]);
  assert.notEqual(proof1, proof0);
  const pay1 = await vm.callTx(x402, "settleX402Payment", [ADDR_P2.toString(), amount, reqHash], PK_P1, ADDR_P1);
  assert.equal(pay1.execResult.exceptionError, undefined);

  const okFb1 = await vm.callTx(repReg, "postFeedback", [p2Id, p1Id, 95n, keccak256(toUtf8Bytes("x402_1")), proof1], PK_P1, ADDR_P1);
  assert.equal(okFb1.execResult.exceptionError, undefined, "valid postFeedback #1 must succeed");
  assert.equal((await vm.view(repReg, "cumulativeScore", [p2Id]))[0], 180n);
  assert.equal((await vm.view(repReg, "feedbackCount", [p2Id]))[0], 2n);

  // 5. Track B compatibility: UnderwritingSlashingVault reads cumulativeScore from new ERC8004ReputationRegistry
  const vault = await vm.deploy("UnderwritingSlashingVault", [
    usdg.address,
    treasury.address,
    idReg.address,
    repReg.address,
    ADDR_GOV.toString(),
    ADDR_GOV.toString(),
    ADDR_GOV.toString(),
    10_000n,
    1_000_000n,
    50_000_000_000n,
    ADDR_GOV.toString(),
  ]);
  assert.equal((await vm.view(vault, "reputationRegistry", []))[0].toLowerCase(), repReg.address.toLowerCase());
});
