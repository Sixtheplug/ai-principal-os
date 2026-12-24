import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface } from "ethers";
import {
  V3_ANCHORS_4663,
  buildKernelConstructorArgs,
  buildBindKernelTx,
} from "../scripts/deploy-principal-kernel.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("deploy-principal-kernel encodes valid PrincipalRiskKernel constructor args and bindKernel calldata", () => {
  const sov = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
  const kernelAddr = "0x1111111111111111111111111111111111112222";

  const kernelArt = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "PrincipalRiskKernel.json"), "utf8"));
  const kernelIface = new Interface(kernelArt.abi);
  const ctorArgs = buildKernelConstructorArgs({ sovereignAccount: sov, initialNavUsd18: 2n * 10n ** 18n });
  const encodedDeploy = kernelIface.encodeDeploy(ctorArgs);
  assert.ok(encodedDeploy.startsWith("0x") && encodedDeploy.length > 66);
  assert.equal(ctorArgs[0], sov);
  assert.equal(ctorArgs[1], V3_ANCHORS_4663.osTreasury);
  assert.equal(ctorArgs[9], 2n * 10n ** 18n);

  const factoryArt = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "PrincipalAccountFactory.json"), "utf8"));
  const factoryIface = new Interface(factoryArt.abi);
  const bindTx = buildBindKernelTx({ agentId: 1, kernelAddress: kernelAddr });
  const expectedData = factoryIface.encodeFunctionData("bindKernel", [1, kernelAddr]);
  assert.equal(bindTx.chainId, 4663);
  assert.equal(bindTx.to, V3_ANCHORS_4663.factory);
  assert.equal(bindTx.data, expectedData);
  assert.equal(bindTx.unsigned, true);
});
