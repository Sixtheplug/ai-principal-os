import test from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import { parseArgs, encodeDripCalldata, DEFAULT_ESCROW_V2, DEFAULT_STIPEND_VAULT } from "../scripts/stage0-stipend-keeper.mjs";

test("stage0-stipend-keeper defaults to --dry-run and parses --workers/--lookback/--broadcast", () => {
  const def = parseArgs([]);
  assert.equal(def.dryRun, true);
  assert.equal(def.broadcast, false);
  assert.equal(def.escrowAddr, DEFAULT_ESCROW_V2);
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

test("ORDER-0037: stage0-stipend-keeper runs standalone without reading gitignored artifacts/", async () => {
  const fsMod = await import("node:fs");
  const { ESCROW_V2_CREATED_TOPIC0, ESCROW_V2_SETTLED_TOPIC0 } = await import("../scripts/stage0-stipend-keeper.mjs");
  const src = fsMod.readFileSync("scripts/stage0-stipend-keeper.mjs", "utf8");
  assert.equal(src.includes("artifacts/SubAgentEscrowDriverV2.json"), false);
  assert.equal(src.includes('"artifacts", "SubAgentEscrowDriverV2.json"'), false);
  const v2Iface = new Interface(JSON.parse(fsMod.readFileSync("artifacts/SubAgentEscrowDriverV2.json", "utf8")).abi);
  assert.equal(ESCROW_V2_CREATED_TOPIC0, v2Iface.getEvent("EscrowCreated").topicHash);
  assert.equal(ESCROW_V2_SETTLED_TOPIC0, v2Iface.getEvent("EscrowSettled").topicHash);
});
