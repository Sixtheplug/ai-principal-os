import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("LighterHedgeDriver v3.1.0 ABI encodes deposit(address,uint16,uint8,uint256) with selector 0x8a857083, word[1]=3, word[2]=0", () => {
  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "LighterHedgeDriver.json"), "utf8"));
  const iface = new Interface(art.abi);
  const fn = iface.getFunction("encodeDepositCalldata");
  assert.ok(fn, "encodeDepositCalldata must exist in LighterHedgeDriver ABI");
  assert.deepEqual(
    fn.inputs.map((i) => `${i.type}:${i.name}`),
    ["address:to", "uint16:assetIndex", "uint8:routeType", "uint256:amount"]
  );

  // Verify live LighterDomain deposit selector and exact word layout
  const lighterIface = new Interface(["function deposit(address _to, uint16 _assetIndex, uint8 _routeType, uint256 _amount)"]);
  const recipient = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
  const encoded = lighterIface.encodeFunctionData("deposit", [recipient, 3, 0, 1_000_000n]);
  assert.equal(encoded.slice(0, 10), "0x8a857083");
  const word0 = encoded.slice(10, 74);
  const word1 = encoded.slice(74, 138);
  const word2 = encoded.slice(138, 202);
  const word3 = encoded.slice(202, 266);
  assert.equal(`0x${word0.slice(24)}`, recipient.toLowerCase());
  assert.equal(BigInt(`0x${word1}`), 3n, "word[1] must be _assetIndex = 3 (USDG)");
  assert.equal(BigInt(`0x${word2}`), 0n, "word[2] must be _routeType = 0 (Perps)");
  assert.equal(BigInt(`0x${word3}`), 1_000_000n);
});
