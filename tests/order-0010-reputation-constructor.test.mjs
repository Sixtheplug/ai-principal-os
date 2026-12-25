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
const PK_ATTACKER = "0x" + "44".repeat(32);
const ADDR_OWNER = createAddressFromPrivateKey(hexToBytes(PK_OWNER));
const ADDR_P1 = createAddressFromPrivateKey(hexToBytes(PK_P1));
const ADDR_P2 = createAddressFromPrivateKey(hexToBytes(PK_P2));
const ADDR_ATTACKER = createAddressFromPrivateKey(hexToBytes(PK_ATTACKER));

function loadArt(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8"));
}

async function setupVm() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_ATTACKER]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  let ts = 1_760_000_000n;
  const makeBlock = () => createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });

  async function send(to, data, pk = PK_OWNER, addr = ADDR_OWNER) {
    const acct = await vm.stateManager.getAccount(addr);
    const tx = createLegacyTx(
      { nonce: acct ? acct.nonce : 0n, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, data, value: 0n },
      { common }
    ).sign(hexToBytes(pk));
    return runTx(vm, { tx, block: makeBlock() });
  }

  async function deploy(name, args = [], pk = PK_OWNER, addr = ADDR_OWNER) {
    const art = loadArt(name);
    const iface = new Interface(art.abi);
    const ctor = art.abi.find((x) => x.type === "constructor");
    const encoded = ctor && args.length ? AbiCoder.defaultAbiCoder().encode(ctor.inputs, args).slice(2) : "";
    const res = await send(undefined, `${art.bytecode}${encoded}`, pk, addr);
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} reverted`);
    return { address: res.createdAddress.toString(), iface };
  }

  async function callTx(c, fn, args = [], pk = PK_OWNER, addr = ADDR_OWNER) {
    return send(c.address, c.iface.encodeFunctionData(fn, args), pk, addr);
  }

  async function view(c, fn, args = []) {
    const res = await vm.evm.runCall({
      to: createAddressFromString(c.address),
      caller: ADDR_OWNER,
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
    });
    assert.equal(res.execResult.exceptionError, undefined, `View ${fn} reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  return { deploy, callTx, view, advance: (s) => { ts += BigInt(s); } };
}

test("ORDER-0010: constructor-wired ERC8004ReputationRegistry works with zero post-deploy setter calls & enforces governance", async () => {
  const vm = await setupVm();
  const usdg = await vm.deploy("MockUsdgToken");
  const ethFeed = await vm.deploy("MockEthUsdFeed");
  const treasury = await vm.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address, ethFeed.address, 10_000_000_000n]);
  const idReg = await vm.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const escrowV2 = await vm.deploy("SubAgentEscrowDriverV2", [usdg.address, treasury.address, idReg.address, ADDR_OWNER.toString(), 10_000_000n]);
  const x402Driver = await vm.deploy("X402SettlementProofDriver", [usdg.address, treasury.address]);

  // Deploy ERC8004ReputationRegistry with ALL drivers wired atomically in constructor
  const repReg = await vm.deploy("ERC8004ReputationRegistry", [
    idReg.address,
    "0x0000000000000000000000000000000000000000",
    escrowV2.address,
    x402Driver.address,
  ]);

  assert.equal((await vm.view(repReg, "identityRegistry"))[0].toLowerCase(), idReg.address.toLowerCase());
  assert.equal((await vm.view(repReg, "escrowDriverV2"))[0].toLowerCase(), escrowV2.address.toLowerCase());
  assert.equal((await vm.view(repReg, "x402ProofDriver"))[0].toLowerCase(), x402Driver.address.toLowerCase());

  // Register Principals #1 & #2
  await vm.callTx(idReg, "registerPrincipal", ["ipfs://p1"], PK_P1, ADDR_P1);
  await vm.callTx(idReg, "registerPrincipal", ["ipfs://p2"], PK_P2, ADDR_P2);
  const [p1Id] = await vm.view(idReg, "agentIdOf", [ADDR_P1.toString()]);
  const [p2Id] = await vm.view(idReg, "agentIdOf", [ADDR_P2.toString()]);

  // Forged proof reverts UnverifiedSettlementProof (0x91e850ea)
  const forged = keccak256(toUtf8Bytes("forged"));
  const badFb = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 50n, keccak256(toUtf8Bytes("bad")), forged], PK_P2, ADDR_P2);
  assert.ok(badFb.execResult.exceptionError);
  assert.match(bytesToHex(badFb.execResult.returnValue), /^0x91e850ea/);

  // Settled X402 payment proof succeeds immediately (zero setter tx needed!)
  await vm.callTx(usdg, "mint", [ADDR_P2.toString(), 50_000_000n]);
  await vm.callTx(usdg, "approve", [x402Driver.address, 50_000_000n], PK_P2, ADDR_P2);
  const rHash = keccak256(toUtf8Bytes("https://peer.example.com/v1/rpc"));
  await vm.callTx(x402Driver, "settleX402Payment", [ADDR_P1.toString(), 10_000_000n, rHash], PK_P2, ADDR_P2);
  const [xProof] = await vm.view(x402Driver, "computeProofId", [ADDR_P2.toString(), ADDR_P1.toString(), 10_000_000n, rHash]);
  const fbX = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 95n, keccak256(toUtf8Bytes("x402")), xProof], PK_P2, ADDR_P2);
  assert.equal(fbX.execResult.exceptionError, undefined);

  // Settled EscrowV2 proof succeeds immediately
  await vm.callTx(usdg, "approve", [escrowV2.address, 10_000_000n], PK_P2, ADDR_P2);
  await vm.callTx(escrowV2, "createEscrow", [p1Id, 10_000_000n, keccak256(toUtf8Bytes("spec")), 3600n, 0n], PK_P2, ADDR_P2);
  await vm.callTx(escrowV2, "submitDeliverable", [1n, keccak256(toUtf8Bytes("out")), "ipfs://out"], PK_P1, ADDR_P1);
  vm.advance(3601);
  await vm.callTx(escrowV2, "settleEscrow", [1n], PK_P2, ADDR_P2);
  const eProof = "0x" + (1n).toString(16).padStart(64, "0");
  const fbE = await vm.callTx(repReg, "postFeedback", [p1Id, p2Id, 100n, keccak256(toUtf8Bytes("escrow")), eProof], PK_P2, ADDR_P2);
  assert.equal(fbE.execResult.exceptionError, undefined);

  // Unauthorized attacker calling setEscrowDrivers / setX402ProofDriver reverts NotGovernor (0xb56f932c)
  const atk1 = await vm.callTx(repReg, "setEscrowDrivers", [ADDR_ATTACKER.toString(), ADDR_ATTACKER.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(atk1.execResult.exceptionError);
  assert.match(bytesToHex(atk1.execResult.returnValue), /^0xb56f932c/);
  const atk2 = await vm.callTx(repReg, "setX402ProofDriver", [ADDR_ATTACKER.toString()], PK_ATTACKER, ADDR_ATTACKER);
  assert.ok(atk2.execResult.exceptionError);
  assert.match(bytesToHex(atk2.execResult.returnValue), /^0xb56f932c/);
});
