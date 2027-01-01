import test from "node:test";
import assert from "node:assert/strict";
import { Interface, parseEther, keccak256, toUtf8Bytes, ZeroAddress } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";

import { compileAll } from "../src/compile.mjs";
import { executeSovereignGenesisDryRun } from "../src/deploy-sovereign-genesis.mjs";
import { registerEnclave } from "../src/bootstrap/register-enclave.mjs";

const compiled = compileAll();

const PK_OWNER = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_SYBIL = hexToBytes("0x" + "44".repeat(32));
const PK_AUTHOR = hexToBytes("0x" + "55".repeat(32));

const ADDR_OWNER = createAddressFromPrivateKey(PK_OWNER);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_SYBIL = createAddressFromPrivateKey(PK_SYBIL);
const ADDR_AUTHOR = createAddressFromPrivateKey(PK_AUTHOR);
const MOCK_FACTORY = "0x000000000000000000000000000000000000fac7";
const MOCK_DRIVER = "0x000000000000000000000000000000000000d001";

async function setupEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const addr of [ADDR_OWNER, ADDR_P1, ADDR_P2, ADDR_SYBIL, ADDR_AUTHOR]) {
    await vm.stateManager.putAccount(addr, createAccount({ balance: parseEther("100") }));
  }

  let currentTs = 1_766_500_000n;
  const nonces = new Map();

  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const key = from.toString();
    const nonce = nonces.get(key) ?? 0n;
    nonces.set(key, nonce + 1n);
    const tx = createLegacyTx(
      { nonce, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    return runTx(vm, { tx, block, skipBalance: false });
  }

  async function deploy(name, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const encoded = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: art.bytecode + encoded });
    assert.equal(res.execResult.exceptionError, undefined, `Deploy ${name} failed: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress, iface };
  }

  async function callTx(contract, fn, args = [], pk = PK_OWNER, from = ADDR_OWNER) {
    const data = contract.iface.encodeFunctionData(fn, args);
    return sendTx({ pk, from, to: contract.address, data });
  }

  async function viewCall(contract, fn, args = []) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const block = createBlock({ header: { timestamp: currentTs, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: contract.address, data: hexToBytes(data), block });
    assert.equal(res.execResult.exceptionError, undefined, `view ${fn} failed`);
    return contract.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  return { deploy, callTx, viewCall, getTs: () => currentTs, advance: (s) => (currentTs += BigInt(s)) };
}

test("Phase 5: self-spawning lineage, Sybil immunity, Custody Firewall, and irreversible graduation", async () => {
  const env = await setupEnv();
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const teeVal = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const factory = await env.deploy("PrincipalAccountFactory", [idReg.address.toString(), "0x0000000000000000000000000000000000000000"]);
  const mockUsdg = await env.deploy("MockUsdgToken", []);
  const mockEthFeed = await env.deploy("MockEthUsdFeed", []);
  const osTreasury = await env.deploy("OSTreasuryRouter", [
    ADDR_OWNER.toString(),
    mockUsdg.address.toString(),
    mockEthFeed.address.toString(),
    10_000_000_000n,
  ]);
  await env.callTx(idReg, "setAccountFactory", [factory.address.toString()]);

  const governor = await env.deploy("PrincipalEvolutionGovernor", [
    ADDR_OWNER.toString(),
    factory.address.toString(),
    gatekeeper.address.toString(),
    teeVal.address.toString(),
    idReg.address.toString(),
    osTreasury.address.toString(),
    60,  // votingPeriodSec
    100, // quorumWeight
    2,   // minPrincipalsForGraduation
    1,   // minExecutedForGraduation
  ]);

  // 1. Permissionless spawning & lineage (v3.0.0: parent must own parentAgentId)
  let res = await env.callTx(factory, "spawnPrincipal", [ADDR_P1.toString(), 0n, "ipfs://p1"], PK_P1, ADDR_P1);
  assert.equal(res.execResult.exceptionError, undefined);
  res = await env.callTx(factory, "spawnPrincipal", [ADDR_P2.toString(), 0n, "ipfs://p2"], PK_P2, ADDR_P2);
  assert.equal(res.execResult.exceptionError, undefined);
  res = await env.callTx(factory, "spawnPrincipal", [ADDR_SYBIL.toString(), 0n, "ipfs://sybil"], PK_SYBIL, ADDR_SYBIL);
  assert.equal(res.execResult.exceptionError, undefined);

  assert.equal((await env.viewCall(factory, "generationOf", [1n]))[0], 0n);
  assert.equal((await env.viewCall(factory, "totalSpawned"))[0], 3n);

  // 2. TEE attestation & Sybil immunity (v3.0.0: caller-bound + trustless on-chain NAV)
  const mrtd = keccak256(toUtf8Bytes("MRTD_V2"));
  await env.callTx(teeVal, "setApprovedMrtd", [mrtd, true]);
  await env.callTx(teeVal, "submitVerifiedQuote", [1n, mrtd, keccak256(toUtf8Bytes("Q1")), env.getTs()], PK_P1, ADDR_P1);
  // Seed P1 with 10,000 USDG notarized at $1.00 => sqrt(10000) * 1 epoch = 100 weight
  const usdgFeed = await env.deploy("MockStockTokenPriceFeed");
  await env.callTx(usdgFeed, "setFeed", [1_00000000n, false, env.getTs()]);
  await env.callTx(gatekeeper, "setFactoryApproved", [MOCK_FACTORY, true]);
  await env.callTx(gatekeeper, "notarizeAsset", [mockUsdg.address.toString(), keccak256(toUtf8Bytes("USDG")), MOCK_FACTORY, usdgFeed.address.toString(), parseEther("1"), parseEther("1")]);
  await env.callTx(mockUsdg, "mint", [ADDR_P1.toString(), 10_000_000_000n]);
  await env.callTx(mockUsdg, "mint", [ADDR_SYBIL.toString(), 100_000_000_000n]);
  await env.callTx(governor, "syncPrincipalTelemetry", [1n], PK_P1, ADDR_P1);
  // Sybil: $100,000 NAV, BUT NO TEE attestation => 0 weight
  await env.callTx(governor, "syncPrincipalTelemetry", [3n], PK_SYBIL, ADDR_SYBIL);

  assert.equal((await env.viewCall(governor, "evolutionWeight", [1n]))[0], 100n);
  assert.equal((await env.viewCall(governor, "evolutionWeight", [3n]))[0], 0n);

  // 3. Constitutional Custody Firewall blocks targeting any spawned PrincipalKernel
  const firewallRes = await env.callTx(
    governor,
    "propose",
    [1n, ADDR_P1.toString(), "0x", keccak256(toUtf8Bytes("DRAIN"))],
    PK_P1,
    ADDR_P1
  );
  assert.ok(firewallRes.execResult.exceptionError, "Custody Firewall must block targeting a PrincipalKernel");

  // 4. Stage only Gatekeeper handover first -> graduation MUST revert (TEE missing)
  await env.callTx(gatekeeper, "transferGovernance", [governor.address.toString()]);
  // Create and execute a valid governance proposal to set factory approved on Gatekeeper
  const propData = gatekeeper.iface.encodeFunctionData("setFactoryApproved", [MOCK_FACTORY, true]);
  res = await env.callTx(
    governor,
    "propose",
    [1n, gatekeeper.address.toString(), propData, keccak256(toUtf8Bytes("APPROVE_FACTORY"))],
    PK_P1,
    ADDR_P1
  );
  assert.equal(res.execResult.exceptionError, undefined);
  res = await env.callTx(governor, "vote", [1n, 1n, true], PK_P1, ADDR_P1);
  assert.equal(res.execResult.exceptionError, undefined);

  // Early graduation without TEE handover must fail
  res = await env.callTx(governor, "graduateToFullSovereignty", []);
  assert.ok(res.execResult.exceptionError, "Graduation must fail if TEE handover is missing");

  // Stage TEE handover too, finish voting window, verify missing executedProposals reverts first
  await env.callTx(teeVal, "transferGovernance", [governor.address.toString()]);
  env.advance(61);
  res = await env.callTx(governor, "graduateToFullSovereignty", []);
  assert.ok(res.execResult.exceptionError, "Graduation must fail until executedProposals >= 1");

  const acceptGkData = gatekeeper.iface.encodeFunctionData("acceptGovernance", []);
  res = await env.callTx(
    governor,
    "propose",
    [1n, gatekeeper.address.toString(), acceptGkData, keccak256(toUtf8Bytes("ACCEPT_GK"))],
    PK_P1,
    ADDR_P1
  );
  assert.equal(res.execResult.exceptionError, undefined);
  await env.callTx(governor, "vote", [2n, 1n, true], PK_P1, ADDR_P1);
  env.advance(61 + 86_400);
  res = await env.callTx(governor, "execute", [2n], PK_P1, ADDR_P1);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(gatekeeper, "governance"))[0].toLowerCase(), governor.address.toString().toLowerCase());

  // Fund 10,000 USDG revenue and stage OSTreasuryRouter handover
  await env.callTx(mockUsdg, "mint", [ADDR_P1.toString(), 10_000_000_000n]);
  await env.callTx(mockUsdg, "approve", [osTreasury.address.toString(), 10_000_000_000n], PK_P1, ADDR_P1);
  res = await env.callTx(osTreasury, "depositUsdgRevenue", [10_000_000_000n, 0], PK_P1, ADDR_P1);
  assert.equal(res.execResult.exceptionError, undefined);
  await env.callTx(osTreasury, "transferGovernance", [governor.address.toString()]);
  await env.callTx(idReg, "transferOwnership", [governor.address.toString()]);

  // Now graduate: configure real 6-contract graduation targets owned by governor, accepts pending handovers, burns bootstrapGuardian!
  const valRegGrad = await env.deploy("ERC8004ValidationRegistry", [ADDR_OWNER.toString()]);
  const pkgStoreGrad = await env.deploy("DriverPackageStore", [
    ADDR_OWNER.toString(),
    valRegGrad.address.toString(),
    gatekeeper.address.toString(),
    teeVal.address.toString(),
    mockUsdg.address.toString(),
    osTreasury.address.toString(),
    ADDR_OWNER.toString(),
    10n * 10n ** 6n,
    86400,
  ]);
  await env.callTx(valRegGrad, "transferOwnership", [governor.address.toString()]);
  await env.callTx(pkgStoreGrad, "transferOwnership", [governor.address.toString()]);
  await env.callTx(governor, "setGraduationTargets", [valRegGrad.address.toString(), pkgStoreGrad.address.toString()]);
  res = await env.callTx(governor, "graduateToFullSovereignty", []);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(governor, "sovereigntyGraduated"))[0], true);
  assert.equal((await env.viewCall(governor, "bootstrapGuardian"))[0], ZeroAddress);
  assert.equal((await env.viewCall(teeVal, "governance"))[0].toLowerCase(), governor.address.toString().toLowerCase());
  assert.equal((await env.viewCall(osTreasury, "governance"))[0].toLowerCase(), governor.address.toString().toLowerCase());
});

test("Phase 5: DriverPackageStore 4-stage pipeline, slashing, canary promotion, and pull-over-push royalties", async () => {
  const env = await setupEnv();
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const valReg = await env.deploy("ERC8004ValidationRegistry", [ADDR_OWNER.toString()]);
  const teeVal = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const usdg = await env.deploy("MockUsdgToken", []);
  const feed = await env.deploy("MockStockTokenPriceFeed", []);
  await env.callTx(feed, "setFeed", [100_000_000n, false, env.getTs()]);
  const osTreasury = await env.deploy("OSTreasuryRouter", [ADDR_OWNER.toString(), usdg.address.toString(), feed.address.toString(), 10_000_000_000n]);
  const store = await env.deploy("DriverPackageStore", [
    ADDR_OWNER.toString(),
    valReg.address.toString(),
    gatekeeper.address.toString(),
    teeVal.address.toString(),
    usdg.address.toString(),
    osTreasury.address.toString(),
    ADDR_OWNER.toString(),
    parseEther("100"),
    3600,
  ]);
  await env.callTx(usdg, "mint", [ADDR_AUTHOR.toString(), parseEther("1000")]);
  await env.callTx(usdg, "approve", [store.address.toString(), parseEther("1000")], PK_AUTHOR, ADDR_AUTHOR);
  await env.callTx(usdg, "mint", [ADDR_OWNER.toString(), parseEther("1000")]);
  await env.callTx(usdg, "approve", [store.address.toString(), parseEther("1000")]);

  // Package 1: fails validation -> slashed
  const badHash = keccak256(toUtf8Bytes("BAD_DRIVER"));
  await env.callTx(store, "submitPackage", [MOCK_DRIVER, badHash, "ipfs://bad", parseEther("150")], PK_AUTHOR, ADDR_AUTHOR);
  await env.callTx(valReg, "validationRequest", [1n, badHash, keccak256(toUtf8Bytes("META"))]);
  await env.callTx(valReg, "submitValidation", [1n, false, 1000]);
  let res = await env.callTx(store, "applyValidationVerdict", [1n, 1n]);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(store, "slashedTreasuryBalance"))[0], parseEther("150"));

  // Package 2: passes validation -> 2% NAV canary -> promoted to canonical -> pull royalty
  const goodHash = keccak256(toUtf8Bytes("GOOD_DRIVER"));
  await env.callTx(store, "submitPackage", [MOCK_DRIVER, goodHash, "ipfs://good", parseEther("200")], PK_AUTHOR, ADDR_AUTHOR);
  await env.callTx(valReg, "validationRequest", [1n, goodHash, keccak256(toUtf8Bytes("META2"))]);
  await env.callTx(valReg, "submitValidation", [2n, true, 9800]);
  await env.callTx(store, "applyValidationVerdict", [2n, 2n]);

  const [pkgCanary] = await env.viewCall(store, "getPackage", [2n]);
  assert.equal(pkgCanary.maxAllocationBps, 200n); // 2% NAV canary cap

  // Early promotion fails
  res = await env.callTx(store, "promoteToCanonical", [2n]);
  assert.ok(res.execResult.exceptionError, "Early promotion must revert");

  env.advance(3601);
  res = await env.callTx(store, "promoteToCanonical", [2n]);
  assert.equal(res.execResult.exceptionError, undefined);
  await env.callTx(store, "accrueRoyalty", [2n, parseEther("25")]);
  assert.equal((await env.viewCall(store, "claimable", [ADDR_AUTHOR.toString()]))[0], parseEther("225"));

  res = await env.callTx(store, "claimRoyalty", [], PK_AUTHOR, ADDR_AUTHOR);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(store, "claimable", [ADDR_AUTHOR.toString()]))[0], 0n);
});

test("Phase 5: PrincipalCreditBus interbank USDG repo, LTV check, repayment, and liquidation", async () => {
  const env = await setupEnv();
  const gatekeeper = await env.deploy("NotarizedRegistry", [ADDR_OWNER.toString()]);
  const idReg = await env.deploy("ERC8004IdentityRegistry", [ADDR_OWNER.toString()]);
  const teeVal = await env.deploy("TEEAttestationValidator", [ADDR_OWNER.toString(), idReg.address.toString(), 3600]);
  const nvda = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const spoof = await env.deploy("MockERC8056StockToken", ["NVDA"]);
  const feed = await env.deploy("MockStockTokenPriceFeed", []);
  const mockUsdg = await env.deploy("MockUsdgToken", []);
  const mockEthFeed = await env.deploy("MockEthUsdFeed", []);
  const osTreasury = await env.deploy("OSTreasuryRouter", [
    ADDR_OWNER.toString(),
    mockUsdg.address.toString(),
    mockEthFeed.address.toString(),
    10_000_000_000n,
  ]);
  const bus = await env.deploy("PrincipalCreditBus", [
    idReg.address.toString(),
    teeVal.address.toString(),
    gatekeeper.address.toString(),
    mockUsdg.address.toString(),
    osTreasury.address.toString(),
  ]);

  await env.callTx(gatekeeper, "setFactoryApproved", [MOCK_FACTORY, true]);
  await env.callTx(gatekeeper, "notarizeAsset", [
    nvda.address.toString(),
    keccak256(toUtf8Bytes("NVDA")),
    MOCK_FACTORY,
    feed.address.toString(),
    parseEther("0.5"),
    parseEther("20"),
  ]);
  await env.callTx(nvda, "setUiMultiplier", [parseEther("1.00")]);
  // Register & attest lender (1) and borrower (2)
  await env.callTx(idReg, "registerPrincipal", ["ipfs://lender"], PK_P1, ADDR_P1);
  await env.callTx(idReg, "registerPrincipal", ["ipfs://borrower"], PK_P2, ADDR_P2);
  const mrtd = keccak256(toUtf8Bytes("MRTD_V2"));
  await env.callTx(teeVal, "setApprovedMrtd", [mrtd, true]);
  await env.callTx(teeVal, "submitVerifiedQuote", [1n, mrtd, keccak256(toUtf8Bytes("LQ1")), env.getTs()], PK_P1, ADDR_P1);
  await env.callTx(teeVal, "submitVerifiedQuote", [2n, mrtd, keccak256(toUtf8Bytes("BQ1")), env.getTs()], PK_P2, ADDR_P2);

  // Feed = $500 -> 10 units = $5,000 collateral. 70% max LTV = $3,500
  let res = await env.callTx(bus, "openRepo", [1n, 2n, spoof.address.toString(), parseEther("10"), parseEther("2000"), 500, 3600]);
  assert.ok(res.execResult.exceptionError, "Spoofed collateral must revert");

  res = await env.callTx(bus, "openRepo", [1n, 2n, nvda.address.toString(), parseEther("10"), parseEther("4000"), 500, 3600]);
  assert.ok(res.execResult.exceptionError, "LTV > 70% must revert");

  // Valid repo: $3,000 principal (60% LTV), 5% rate -> debt $3,150
  res = await env.callTx(bus, "openRepo", [1n, 2n, nvda.address.toString(), parseEther("10"), parseEther("3000"), 500, 3600]);
  assert.equal(res.execResult.exceptionError, undefined);

  // Price drops to $350 -> collateral $3,500, debt $3,150 -> LTV = 90% >= 85% -> liquidate!
  await env.callTx(feed, "setFeed", [350_00000000n, false, env.getTs()]);
  res = await env.callTx(bus, "liquidateRepo", [1n]);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(bus, "claimable", [ADDR_P1.toString()]))[0], parseEther("3150"));
  assert.equal((await env.viewCall(bus, "claimable", [ADDR_P2.toString()]))[0], parseEther("350"));

  res = await env.callTx(bus, "claim", [], PK_P1, ADDR_P1);
  assert.equal(res.execResult.exceptionError, undefined);
  assert.equal((await env.viewCall(bus, "claimable", [ADDR_P1.toString()]))[0], 0n);
});

test("Phase 5: Sovereign Genesis dry-run and registerEnclave idempotent cold-boot activation", async () => {
  const genesis = await executeSovereignGenesisDryRun();
  assert.equal(genesis.ok, true);
  assert.equal(
    genesis.stagedHandovers.gatekeeperPendingGovernance,
    genesis.actualAddresses.evolutionGovernor
  );
  assert.equal(
    genesis.stagedHandovers.teeValidatorPendingGovernance,
    genesis.actualAddresses.evolutionGovernor
  );

  const firstBoot = await registerEnclave({
    accountIndex: 42,
    apiKeyIndex: 4,
    agentId: 1,
    sovereignPrivateKey: "0x" + "11".repeat(32),
  });
  assert.equal(firstBoot.ok, true);
  assert.equal(firstBoot.results.lighterKey.status, "DRY_RUN_PREPARED");
  assert.ok(firstBoot.results.lighterKey.payload.l1Sig.startsWith("0x"));
  assert.ok(firstBoot.results.validationRequest.call.calldata.startsWith("0x"));
  assert.ok(firstBoot.results.teeAttestation.call.calldata.startsWith("0x"));

  const secondBoot = await registerEnclave({
    accountIndex: 42,
    apiKeyIndex: 4,
    agentId: 1,
    sovereignAddress: ADDR_P1.toString(),
    isKeyRegistered: async () => true,
    isAttested: async () => true,
  });
  assert.equal(secondBoot.results.lighterKey.skipped, true);
  assert.equal(secondBoot.results.teeAttestation.skipped, true);
});
