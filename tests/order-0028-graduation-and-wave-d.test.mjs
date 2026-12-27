import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Interface, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("ORDER-0028 (#136): deploy-wave-d-v311-identity-cutover.mjs refuses --execute fail-closed", () => {
  assert.throws(
    () => execFileSync("node", ["scripts/deploy-wave-d-v311-identity-cutover.mjs", "--execute"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
    /OVERSIGHT_REQUIRED|TEST_CONTEXT_BROADCAST_BLOCKED|HISTORICAL_ORDER_ALREADY_EXECUTED/
  );
});

test("ORDER-0028 (#126): PrincipalEvolutionGovernor.sol auto-accepts identityRegistry.acceptGovernance()", () => {
  const src = fs.readFileSync(path.join(ROOT, "contracts/sovereign/PrincipalEvolutionGovernor.sol"), "utf8");
  assert.match(src, /address\(identityRegistry\)\.staticcall\(abi\.encodeWithSignature\("pendingGovernance\(\)"\)\)/);
  assert.match(src, /address\(identityRegistry\)\.call\(abi\.encodeWithSignature\("acceptGovernance\(\)"\)\)/);
});

test("ORDER-0028 (#136): Fresh Wave D contracts match active identityRegistry & Principal #3 calls anchorState + registerService", async () => {
  const load = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${n}.json`), "utf8"));
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });

  const pkGov = hexToBytes("0x" + "11".repeat(32));
  const pkP3 = hexToBytes("0x" + "33".repeat(32));
  const addrGov = createAddressFromPrivateKey(pkGov);
  const addrP3 = createAddressFromPrivateKey(pkP3);
  await vm.stateManager.putAccount(addrGov, createAccount({ balance: parseEther("10") }));
  await vm.stateManager.putAccount(addrP3, createAccount({ balance: parseEther("10") }));

  const nonces = new Map();
  const ts = 1_766_600_000n;
  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const k = from.toString();
    const nonce = nonces.get(k) ?? 0n;
    nonces.set(k, nonce + 1n);
    const tx = createLegacyTx({ nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) }, { common }).sign(pk);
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
  const gatekeeper = await deploy("NotarizedRegistry", [addrGov.toString()]);
  const usdg = await deploy("MockUsdgToken");
  const ethFeed = await deploy("MockEthUsdFeed");
  const treasury = await deploy("OSTreasuryRouter", [addrGov.toString(), usdg.address.toString(), ethFeed.address.toString(), 10_000_000_000n]);

  const stateAnchor = await deploy("StateAnchor", [idReg.address.toString(), tee.address.toString()]);
  const serviceDir = await deploy("ServiceDirectory", [idReg.address.toString()]);
  const creditBus = await deploy("PrincipalCreditBus", [
    idReg.address.toString(),
    tee.address.toString(),
    gatekeeper.address.toString(),
    usdg.address.toString(),
    treasury.address.toString(),
  ]);

  // All 3 fresh Wave D contracts report the exact active ERC8004IdentityRegistry
  for (const [label, c] of [["StateAnchor", stateAnchor], ["ServiceDirectory", serviceDir], ["PrincipalCreditBus", creditBus]]) {
    const got = (await view(c, "identityRegistry"))[0];
    assert.equal(got.toLowerCase(), idReg.address.toString().toLowerCase(), `${label}.identityRegistry mismatch`);
  }

  // Register Principal #3 only on active ERC8004IdentityRegistry
  const regTx = await sendTx({
    pk: pkP3,
    from: addrP3,
    to: idReg.address,
    data: idReg.iface.encodeFunctionData("registerPrincipal", ["https://example.com/p3.json"]),
  });
  assert.equal(regTx.execResult.exceptionError, undefined, "registerPrincipal P3 failed");
  const p3Id = (await view(idReg, "agentIdOf", [addrP3.toString()]))[0];
  assert.equal(p3Id, 1n);

  // Principal #3 calls anchorState() & registerService() cleanly on fresh Wave D contracts
  const anchorTx = await sendTx({
    pk: pkP3,
    from: addrP3,
    to: stateAnchor.address,
    data: stateAnchor.iface.encodeFunctionData("anchorState", [
      p3Id,
      keccak256(toUtf8Bytes("state-root-p3")),
      keccak256(toUtf8Bytes("harness-p3")),
      "ipfs://bafybeip3stateanchor",
      "ipfs://bafybeip3trace",
    ]),
  });
  assert.equal(anchorTx.execResult.exceptionError, undefined, "Principal #3 anchorState() reverted");

  const svcTx = await sendTx({
    pk: pkP3,
    from: addrP3,
    to: serviceDir.address,
    data: serviceDir.iface.encodeFunctionData("registerService", [
      p3Id,
      "https://p3.example/mcp",
      "https://p3.example/.well-known/agent-card.json",
      "https://p3.example/jobs",
      keccak256(toUtf8Bytes("cap-p3")),
    ]),
  });
  assert.equal(svcTx.execResult.exceptionError, undefined, "Principal #3 registerService() reverted");
});
