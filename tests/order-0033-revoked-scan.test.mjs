import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectHistoricalRevokedAddresses,
  scanZeroRevoked,
} from "../scripts/generate-canonical-manifests.mjs";

const REVOKED_MORPHO = "0xa394dac58ceefabd5fe36a52eab15aae6cb137bb";
const ACTIVE_MORPHO = "0x250baacc9ea93fe166a00970e87bf05373214378";

test("ORDER-0033 (#162/#163): dynamic revoked scan catches revoked v3.0.0 MorphoYieldDriver in AGENT_BRIEFING.md", () => {
  const revoked = collectHistoricalRevokedAddresses();
  assert.ok(revoked.includes(REVOKED_MORPHO), "collectHistoricalRevokedAddresses must include 0xA394... (revoked v3.0.0 MorphoYieldDriver)");
  assert.ok(!revoked.includes(ACTIVE_MORPHO), "collectHistoricalRevokedAddresses must NOT include active MorphoYieldDriver 0x250b...");

  // Negative proof: temp AGENT_BRIEFING.md containing revoked MorphoYieldDriver MUST fail scanZeroRevoked
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pos-order-0033-"));
  const badBriefing = path.join(tmpDir, "AGENT_BRIEFING.md");
  try {
    fs.writeFileSync(
      badBriefing,
      [
        "## 2. Canonical Live Contracts (`25/25`, Robinhood Chain `4663`)",
        "| `MorphoYieldDriver` | `0xA394DAC58CEEfaBd5fE36A52EAB15AAE6cb137BB` | Approved |",
      ].join("\n")
    );
    const hits = scanZeroRevoked(badBriefing, revoked);
    assert.ok(hits.length >= 1, "Expected scanZeroRevoked to flag 0xA394... in AGENT_BRIEFING.md");
    assert.equal(hits[0].address, REVOKED_MORPHO);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Positive proof: real AGENT_BRIEFING.md has 0 revoked hits and 25/25 active parity
  const realBriefingPath = path.resolve("AGENT_BRIEFING.md");
  const realHits = scanZeroRevoked(realBriefingPath, revoked);
  assert.deepEqual(realHits, [], `AGENT_BRIEFING.md has revoked leaks: ${JSON.stringify(realHits)}`);

  const active = JSON.parse(fs.readFileSync(path.resolve("deployments/robinhood-mainnet-4663-active.json"), "utf8"));
  const briefingLower = fs.readFileSync(realBriefingPath, "utf8").toLowerCase();
  const missing = Object.entries(active.contracts || {})
    .filter(([, meta]) => !briefingLower.includes(String(meta?.address || meta).toLowerCase()))
    .map(([k]) => k);
  assert.deepEqual(missing, [], `AGENT_BRIEFING.md missing active contracts: ${missing.join(", ")}`);
});
