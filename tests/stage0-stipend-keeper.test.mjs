import test from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import { parseArgs, encodeDripCalldata, DEFAULT_ESCROW_V1, DEFAULT_STIPEND_VAULT } from "../scripts/stage0-stipend-keeper.mjs";

test("stage0-stipend-keeper defaults to --dry-run and parses --workers/--lookback/--broadcast", () => {
  const def = parseArgs([]);
  assert.equal(def.dryRun, true);
  assert.equal(def.broadcast, false);
  assert.equal(def.escrowAddr, DEFAULT_ESCROW_V1);
  assert.equal(def.vaultAddr, DEFAULT_STIPEND_VAULT);
  assert.equal(def.lookbackBlocks, 20_000);

  const custom = parseArgs(["--workers", "0x000000000000000000000000000000000000dEaD,0x000000000000000000000000000000000000bEEF", "--lookback", "5000", "--broadcast"]);
  assert.equal(custom.broadcast, true);
  assert.equal(custom.dryRun, false);
  assert.equal(custom.workers.length, 2);
  assert.equal(custom.lookbackBlocks, 5000);
});

test("stage0-stipend-keeper encodes byte-exact dripStipend(address) calldata (0xae233add)", () => {
  const worker = "0x000000000000000000000000000000000000dEaD";
  const actual = encodeDripCalldata(worker);
  const expected = new Interface(["function dripStipend(address worker)"]).encodeFunctionData("dripStipend", [worker]);
  assert.equal(actual, expected);
  assert.ok(actual.startsWith("0xae233add"));
});
