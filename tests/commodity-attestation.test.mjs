import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "../src/compile.mjs";
import { derivePrincipalKeys } from "../src/runtime/software-keystore.mjs";

const compiled = compileAll();

test("Commodity-runtime principal reaches isAttested() == true and evolutionWeight() > 0 with zero TDX hardware", async () => {
  const seedHex = "0x" + "42".repeat(32);
  const ks = derivePrincipalKeys(seedHex);
  const pkPrincipal = hexToBytes(ks.evmPrivateKey);
  const addrPrincipal = createAddressFromPrivateKey(pkPrincipal);

  const pkGuardian = hexToBytes("0x" + "11".repeat(32));
  const addrGuardian = createAddressFromPrivateKey(pkGuardian);

  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  await vm.stateManager.putAccount(addrGuardian, createAccount({ balance: parseEther("100") }));
  await vm.stateManager.putAccount(addrPrincipal, createAccount({ balance: parseEther("100") }));

  const nowTs = 1_766_500_000n;
  const nonces = new Map();

  async function sendTx({ pk, from, to, data }) {
    const k = from.toString();
    const nonce = nonces.get(k) ?? 0n;
    nonces.set(k, nonce + 1n);
    const tx = createLegacyTx(
      { nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: nowTs, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }

  async function deploy(name, args = []) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const data = art.bytecode + (args.length ? iface.encodeDeploy(args).slice(2) : "");
    const res = await sendTx({ pk: pkGuardian, from: addrGuardian, data });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed`);
    return { address: res.createdAddress, iface };
  }

  async function callTx(c, fn, args = [], pk = pkGuardian, from = addrGuardian) {
    const data = c.iface.encodeFunctionData(fn, args);
    const res = await sendTx({ pk, from, to: c.address, data });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} reverted: ${res.execResult.exceptionError?.error}`);
    return res;
  }

  async function viewCall(c, fn, args = []) {
    const data = c.iface.encodeFunctionData(fn, args);
    const block = createBlock({ header: { timestamp: nowTs, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: c.address, data: hexToBytes(data), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  const usdg = await deploy("MockUsdgToken");
  const ethFeed = await deploy("MockEthUsdFeed");
  const gk = await deploy("NotarizedRegistry", [addrGuardian.toString()]);
  const idReg = await deploy("ERC8004IdentityRegistry", [addrGuardian.toString()]);
  const tee = await deploy("TEEAttestationValidator", [addrGuardian.toString(), idReg.address.toString(), 3600]);
  const treasury = await deploy("OSTreasuryRouter", [addrGuardian.toString(), usdg.address.toString(), ethFeed.address.toString(), 10_000_000_000n]);
  const factory = await deploy("PrincipalAccountFactory", [idReg.address.toString(), "0x0000000000000000000000000000000000000000"]);
  const gov = await deploy("PrincipalEvolutionGovernor", [
    addrGuardian.toString(),
    factory.address.toString(),
    gk.address.toString(),
    tee.address.toString(),
    idReg.address.toString(),
    treasury.address.toString(),
    86400,
    100n,
    2n,
    1n,
  ]);
  await callTx(idReg, "setAccountFactory", [factory.address.toString()]);

  const mrtdV2 = keccak256(toUtf8Bytes("PRINCIPAL_OS_MRTD_V2"));
  await callTx(tee, "setApprovedMrtd", [mrtdV2, true]);

  // Spawn commodity principal (registers agentId = 1)
  await callTx(factory, "spawnPrincipal", [addrPrincipal.toString(), 0n, "ipfs://commodity-principal-1"], pkPrincipal, addrPrincipal);
  assert.equal((await viewCall(idReg, "isActive", [1n]))[0], true);

  // Permissionless self-attestation using approved software digest (zero TDX silicon!)
  const quoteHash = keccak256(toUtf8Bytes(`commodity-software-quote-1-${nowTs}`));
  await callTx(tee, "submitVerifiedQuote", [1n, mrtdV2, quoteHash, nowTs], pkPrincipal, addrPrincipal);
  assert.equal((await viewCall(tee, "isAttested", [1n]))[0], true);

  // Notarize USDG at $1.00 and fund principal with 10,000 USDG for trustless on-chain NAV
  const usdgFeed = await deploy("MockStockTokenPriceFeed");
  await callTx(usdgFeed, "setFeed", [1_00000000n, false, nowTs]);
  const dummyFactory = "0x00000000000000000000000000000000000000f1";
  await callTx(gk, "setFactoryApproved", [dummyFactory, true]);
  await callTx(gk, "notarizeAsset", [usdg.address.toString(), keccak256(toUtf8Bytes("USDG")), dummyFactory, usdgFeed.address.toString(), 10n ** 18n, 10n ** 18n]);
  await callTx(usdg, "mint", [addrPrincipal.toString(), 10_000n * 10n ** 6n]);

  // Sync trustless on-chain NAV + 1 time-gated solvency epoch tick
  await callTx(gov, "syncPrincipalTelemetry", [1n], pkPrincipal, addrPrincipal);
  const weight = (await viewCall(gov, "evolutionWeight", [1n]))[0];
  assert.equal(weight, 100n); // floor(sqrt(10000)) * 1 = 100
});
