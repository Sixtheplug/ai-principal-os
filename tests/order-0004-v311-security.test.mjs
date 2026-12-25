import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Interface, AbiCoder, keccak256, toUtf8Bytes, parseEther, id } from "ethers";
import { createVM } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createAccount, createAddressFromString, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { ROOT_DIR } from "../src/config.mjs";

const loadArt = (name) => JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "artifacts", `${name}.json`), "utf8"));

test("ORDER-0004 #24/#25: Kernel template locked against initializeClone() hijack & depositLighterMargin uses sovereign()", async () => {
  const kernelArt = loadArt("PrincipalRiskKernel");
  const kernelSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/PrincipalRiskKernel.sol"), "utf8");
  assert.match(kernelSrc, /_initialized = true; \/\/ Lock implementation template/);
  assert.match(kernelSrc, /lighterDomain\.deposit\(token, amount, sovereign\(\)\);/);

  const facSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/sovereign/PrincipalAccountFactory.sol"), "utf8");
  assert.match(facSrc, /if \(!ok\) revert UnauthorizedSpawnCaller\(\);/);

  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const deployer = createAddressFromString("0x000000000000000000000000000000000000bEEF");
  const attacker = createAddressFromString("0x000000000000000000000000000000000000dEaD");
  await vm.stateManager.putAccount(deployer, createAccount({ balance: parseEther("10") }));
  await vm.stateManager.putAccount(attacker, createAccount({ balance: parseEther("10") }));

  const coder = AbiCoder.defaultAbiCoder();
  const paramsTuple = [500, 2500, 500, 25, 0, 0, parseEther("1000"), 60, 3600, 100];
  const ctorArgs = coder.encode(
    ["address", "address", "address", "address", "address", "address", "address", "address", "uint256", "uint256", "tuple(uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)"],
    [
      deployer.toString(),
      deployer.toString(),
      deployer.toString(),
      "0x0000000000000000000000000000000000000064",
      "0x000000000000000000000000000000000000006C",
      "0x0000000000000000000000000000000000000000",
      deployer.toString(),
      deployer.toString(),
      3600n,
      parseEther("100"),
      paramsTuple,
    ]
  );
  const block = createBlock({ header: { number: 1n, timestamp: 1700000000n, gasLimit: 30_000_000n } }, { common });
  const dep = await vm.evm.runCall({ caller: deployer, data: hexToBytes(kernelArt.bytecode + ctorArgs.slice(2)), gasLimit: 8_000_000n, block });
  assert.equal(dep.execResult.exceptionError, undefined, "Template deploy should succeed");

  const kIface = new Interface(kernelArt.abi);
  const hijack = await vm.evm.runCall({
    caller: attacker,
    to: dep.createdAddress,
    data: hexToBytes(kIface.encodeFunctionData("initializeClone", [attacker.toString(), attacker.toString(), parseEther("1")])),
    gasLimit: 500_000n,
    block,
  });
  assert.ok(hijack.execResult.exceptionError, "Attacker initializeClone() on template MUST revert");
  assert.ok(bytesToHex(hijack.execResult.returnValue).startsWith(id("AlreadyInitialized()").slice(0, 10)));
});

test("ORDER-0004 #23/#42: ReputationRegistry fails closed when unconfigured & EscrowV2 exposes isSettledProof", () => {
  const repSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/erc8004/ERC8004Registries.sol"), "utf8");
  assert.match(repSrc, /if \(escrowDriver == address\(0\) && escrowDriverV2 == address\(0\)(?: && x402ProofDriver == address\(0\))?\) \{\s*return false;/);

  const escArt = loadArt("SubAgentEscrowDriverV2");
  const escIface = new Interface(escArt.abi);
  const fn = escIface.getFunction("isSettledProof");
  assert.equal(fn.format("sighash"), "isSettledProof(bytes32,address,address)");
});

test("ORDER-0004 #26: PrincipalOSBondingCurve reads canonical Uniswap v4 StateLibrary slot keccak256(abi.encode(poolId, 6))", () => {
  const curveSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/token/PrincipalOSBondingCurve.sol"), "utf8");
  assert.match(curveSrc, /bytes32 internal constant V4_POOLS_SLOT = bytes32\(uint256\(6\)\);/);
  assert.match(curveSrc, /keccak256\(abi\.encode\(poolId, V4_POOLS_SLOT\)\)/);
});

test("ORDER-0004 #27: PrincipalEvolutionGovernor blocks zero-address graduation targets and fails closed", () => {
  const govSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/sovereign/PrincipalEvolutionGovernor.sol"), "utf8");
  assert.match(govSrc, /if \(validationRegistry_ == address\(0\) \|\| driverPackageStore_ == address\(0\)\) revert ZeroAddress\(\);/);
  assert.match(govSrc, /validationRegistry == address\(0\) \|\|\s*driverPackageStore == address\(0\)/);
});

test("ORDER-0004 #29: TEEAttestationValidator.submitDcapQuote derives quoteHash = keccak256(quote) on-chain", () => {
  const teeSrc = fs.readFileSync(path.join(ROOT_DIR, "contracts/erc8004/ERC8004Registries.sol"), "utf8");
  assert.match(teeSrc, /bytes32 derivedQuoteHash = keccak256\(quote\);/);
  assert.match(teeSrc, /return _verify\(agentId, mrtd, derivedQuoteHash, issuedAt, "HARDWARE_DCAP"\);/);
});

test("ORDER-0004 #28: ExternalLiquidityBridgeDriver unsigned setNotarizedRegistry calldata matches canonical v3.1.0 registry", () => {
  const brArt = loadArt("ExternalLiquidityBridgeDriver");
  const brIface = new Interface(brArt.abi);
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "deployments/robinhood-mainnet-4663-v3.1.0.json"), "utf8"));
  const regAddr = deploy.contracts.NotarizedRegistry.address;
  const data = brIface.encodeFunctionData("setNotarizedRegistry", [regAddr]);
  assert.equal(data, "0xfba83ee9000000000000000000000000" + regAddr.slice(2).toLowerCase());
  assert.ok(keccak256(toUtf8Bytes("setNotarizedRegistry(address)")).startsWith(data.slice(0, 10)));
});
