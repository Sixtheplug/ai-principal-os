import { Interface, getCreateAddress, parseEther } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { compileAll } from "./compile.mjs";

/**
 * Computes the deterministic CREATE deployment sequence for the Principal OS Phase 5
 * Sovereign Genesis on Robinhood Chain (4663) and pre-stages two-step governance handover
 * to PrincipalEvolutionGovernor at block 0.
 */
export function buildSovereignGenesisPlan(deployerAddress, startNonce = 0) {
  const n = Number(startNonce);
  const addresses = {
    gatekeeper: getCreateAddress({ from: deployerAddress, nonce: n }),
    identityRegistry: getCreateAddress({ from: deployerAddress, nonce: n + 1 }),
    reputationRegistry: getCreateAddress({ from: deployerAddress, nonce: n + 2 }),
    validationRegistry: getCreateAddress({ from: deployerAddress, nonce: n + 3 }),
    teeValidator: getCreateAddress({ from: deployerAddress, nonce: n + 4 }),
    accountFactory: getCreateAddress({ from: deployerAddress, nonce: n + 5 }),
    osTreasury: getCreateAddress({ from: deployerAddress, nonce: n + 6 }),
    evolutionGovernor: getCreateAddress({ from: deployerAddress, nonce: n + 7 }),
    driverPackageStore: getCreateAddress({ from: deployerAddress, nonce: n + 8 }),
    creditBus: getCreateAddress({ from: deployerAddress, nonce: n + 9 }),
  };

  return {
    chainId: 4663,
    mode: "atomic_genesis_plan_dry_run_only",
    deployer: deployerAddress,
    startNonce: n,
    predictedAddresses: addresses,
    steps: [
      { nonce: n, action: "DEPLOY", contract: "NotarizedRegistry", address: addresses.gatekeeper },
      { nonce: n + 1, action: "DEPLOY", contract: "ERC8004IdentityRegistry", address: addresses.identityRegistry },
      { nonce: n + 2, action: "DEPLOY", contract: "ERC8004ReputationRegistry", address: addresses.reputationRegistry },
      { nonce: n + 3, action: "DEPLOY", contract: "ERC8004ValidationRegistry", address: addresses.validationRegistry },
      { nonce: n + 4, action: "DEPLOY", contract: "TEEAttestationValidator", address: addresses.teeValidator },
      { nonce: n + 5, action: "DEPLOY", contract: "PrincipalAccountFactory", address: addresses.accountFactory },
      { nonce: n + 6, action: "DEPLOY", contract: "OSTreasuryRouter", address: addresses.osTreasury },
      { nonce: n + 7, action: "DEPLOY", contract: "PrincipalEvolutionGovernor", address: addresses.evolutionGovernor },
      { nonce: n + 8, action: "DEPLOY", contract: "DriverPackageStore", address: addresses.driverPackageStore },
      { nonce: n + 9, action: "DEPLOY", contract: "PrincipalCreditBus", address: addresses.creditBus },
      { nonce: n + 10, action: "CALL", contract: "ERC8004IdentityRegistry", method: "setAccountFactory", args: [addresses.accountFactory] },
      { nonce: n + 11, action: "CALL", contract: "NotarizedRegistry", method: "transferGovernance", args: [addresses.evolutionGovernor] },
      { nonce: n + 12, action: "CALL", contract: "TEEAttestationValidator", method: "transferGovernance", args: [addresses.evolutionGovernor] },
      { nonce: n + 13, action: "CALL", contract: "OSTreasuryRouter", method: "transferGovernance", args: [addresses.evolutionGovernor] },
    ],
  };
}

/**
 * Executes the complete Sovereign Genesis sequence inside an isolated local @ethereumjs/vm
 * instance to verify predicted CREATE addresses and staged block-0 governance handovers.
 * Never broadcasts to mainnet.
 */
export async function executeSovereignGenesisDryRun({
  votingPeriodSec = 60,
  quorumWeight = 100,
  minPrincipalsForGraduation = 2,
  minExecutedForGraduation = 1,
  minBondUsdg = parseEther("100"),
  canaryDurationSec = 3600,
  maxQuoteAgeSec = 3600,
} = {}) {
  const compiled = compileAll();
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });

  const pk = hexToBytes("0x" + "99".repeat(32));
  const deployer = createAddressFromPrivateKey(pk);
  await vm.stateManager.putAccount(deployer, createAccount({ balance: parseEther("100") }));

  const deployerStr = deployer.toString();
  const ts = 1_766_500_000n;
  let nonce = 0n;

  async function send({ to, data }) {
    const tx = createLegacyTx(
      { nonce: nonce++, gasPrice: 1_000_000_000n, gasLimit: 12_000_000n, to, value: 0n, data: hexToBytes(data) },
      { common }
    ).sign(pk);
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const res = await runTx(vm, { tx, block, skipBalance: false });
    if (res.execResult.exceptionError) {
      throw new Error(`GENESIS_STEP_FAILED: ${res.execResult.exceptionError.error}`);
    }
    return res;
  }

  async function deploy(name, args) {
    const art = compiled[name];
    const iface = new Interface(art.abi);
    const encoded = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await send({ data: art.bytecode + encoded });
    return { address: res.createdAddress, iface };
  }

  async function view(contract, fn, args = []) {
    const data = contract.iface.encodeFunctionData(fn, args);
    const block = createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common });
    const res = await vm.evm.runCall({ to: contract.address, data: hexToBytes(data), block });
    if (res.execResult.exceptionError) throw new Error(`VIEW_FAILED:${fn}`);
    return contract.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  const mockUsdg = await deploy("MockUsdgToken", []);
  const mockEthFeed = await deploy("MockEthUsdFeed", []);
  const plan = buildSovereignGenesisPlan(deployerStr, Number(nonce));

  const p = plan.predictedAddresses;
  const gatekeeper = await deploy("NotarizedRegistry", [deployerStr]);
  const identityRegistry = await deploy("ERC8004IdentityRegistry", [deployerStr]);
  const zeroAddr = `0x${"0".repeat(40)}`;
  const reputationRegistry = await deploy("ERC8004ReputationRegistry", [p.identityRegistry.toLowerCase(), zeroAddr, zeroAddr, zeroAddr]);
  const validationRegistry = await deploy("ERC8004ValidationRegistry", [deployerStr]);
  const teeValidator = await deploy("TEEAttestationValidator", [
    deployerStr,
    p.identityRegistry.toLowerCase(),
    maxQuoteAgeSec,
  ]);
  const accountFactory = await deploy("PrincipalAccountFactory", [p.identityRegistry.toLowerCase(), "0x0000000000000000000000000000000000000000"]);
  const osTreasury = await deploy("OSTreasuryRouter", [
    deployerStr,
    mockUsdg.address.toString(),
    mockEthFeed.address.toString(),
    10_000_000_000n,
  ]);
  const evolutionGovernor = await deploy("PrincipalEvolutionGovernor", [
    deployerStr,
    p.accountFactory.toLowerCase(),
    p.gatekeeper.toLowerCase(),
    p.teeValidator.toLowerCase(),
    p.identityRegistry.toLowerCase(),
    p.osTreasury.toLowerCase(),
    votingPeriodSec,
    quorumWeight,
    minPrincipalsForGraduation,
    minExecutedForGraduation,
  ]);
  const driverPackageStore = await deploy("DriverPackageStore", [
    deployerStr,
    p.validationRegistry.toLowerCase(),
    p.gatekeeper.toLowerCase(),
    p.teeValidator.toLowerCase(),
    mockUsdg.address.toString(),
    p.osTreasury.toLowerCase(),
    deployerStr,
    minBondUsdg,
    canaryDurationSec,
  ]);
  const creditBus = await deploy("PrincipalCreditBus", [
    p.identityRegistry.toLowerCase(),
    p.teeValidator.toLowerCase(),
    p.gatekeeper.toLowerCase(),
    mockUsdg.address.toString(),
    p.osTreasury.toLowerCase(),
  ]);

  const actualAddresses = {
    gatekeeper: gatekeeper.address.toString().toLowerCase(),
    identityRegistry: identityRegistry.address.toString().toLowerCase(),
    reputationRegistry: reputationRegistry.address.toString().toLowerCase(),
    validationRegistry: validationRegistry.address.toString().toLowerCase(),
    teeValidator: teeValidator.address.toString().toLowerCase(),
    accountFactory: accountFactory.address.toString().toLowerCase(),
    osTreasury: osTreasury.address.toString().toLowerCase(),
    evolutionGovernor: evolutionGovernor.address.toString().toLowerCase(),
    driverPackageStore: driverPackageStore.address.toString().toLowerCase(),
    creditBus: creditBus.address.toString().toLowerCase(),
  };

  for (const [k, predicted] of Object.entries(p)) {
    if (predicted.toLowerCase() !== actualAddresses[k]) {
      throw new Error(`ADDRESS_MISMATCH:${k}: predicted=${predicted} actual=${actualAddresses[k]}`);
    }
  }

  await send({
    to: identityRegistry.address,
    data: identityRegistry.iface.encodeFunctionData("setAccountFactory", [actualAddresses.accountFactory]),
  });
  await send({
    to: gatekeeper.address,
    data: gatekeeper.iface.encodeFunctionData("transferGovernance", [actualAddresses.evolutionGovernor]),
  });
  await send({
    to: teeValidator.address,
    data: teeValidator.iface.encodeFunctionData("transferGovernance", [actualAddresses.evolutionGovernor]),
  });
  await send({
    to: osTreasury.address,
    data: osTreasury.iface.encodeFunctionData("transferGovernance", [actualAddresses.evolutionGovernor]),
  });

  const [gkPending] = await view(gatekeeper, "pendingGovernance");
  const [teePending] = await view(teeValidator, "pendingGovernance");
  const [osPending] = await view(osTreasury, "pendingGovernance");
  const [configuredFactory] = await view(identityRegistry, "accountFactory");

  return {
    ok: true,
    plan,
    actualAddresses,
    stagedHandovers: {
      gatekeeperPendingGovernance: gkPending.toLowerCase(),
      teeValidatorPendingGovernance: teePending.toLowerCase(),
      osTreasuryPendingGovernance: osPending.toLowerCase(),
      identityAccountFactory: configuredFactory.toLowerCase(),
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = await executeSovereignGenesisDryRun();
  console.log(JSON.stringify({ ok: res.ok, actualAddresses: res.actualAddresses, stagedHandovers: res.stagedHandovers }, null, 2));
}
