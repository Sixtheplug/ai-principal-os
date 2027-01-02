import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "capital-feedback.mjs"));

test("ORDER-0103: active.json pruned to 26 lean core + 8 retired + 6 decommissioned + 8 staged (= 48) and MACHINE_ONLY_STANDING_ORDERS.md exists", () => {
  const standing = fs.readFileSync(path.join(OS_ROOT, "docs", "MACHINE_ONLY_STANDING_ORDERS.md"), "utf8");
  assert.ok(standing.includes("Five-Pillar Machine-Only World Mission"));
  assert.ok(standing.includes("Counter-Purpose Ban List"));
  assert.ok(standing.includes("Lean 26-Contract Core Roster"));
  assert.ok(standing.includes("Dual-Party Policing Rules"));

  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const cLen = Object.keys(active.contracts || {}).length;
  const rLen = Object.keys(active.retiredCounterPurpose || {}).length;
  const dLen = Object.keys(active.decommissionedLegacyDuplicates || {}).length;
  const sLen = Object.keys(active.stagedOffchainPendingLiveDemand || {}).length;
  assert.equal(cLen, 26);
  assert.equal(rLen, 8);
  assert.equal(dLen, 6);
  assert.equal(sLen, 8);
  assert.equal(cLen + rLen + dLen + sLen, 48);
});

test("ORDER-0103: POST /capital/v1/feedback rejects HITL feature-proposals (HTTP 422), flags banned proposals, and allows bug reports", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { default: feedbackHandler } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "capital-feedback.mjs")).href);
  const callFb = async (payload) => {
    let statusCode = 200;
    let body = null;
    const res = {
      setHeader() {},
      status(c) { statusCode = c; return res; },
      json(p) { body = p; return res; },
      end(p) { body = p; return res; },
    };
    await feedbackHandler({ method: "POST", body: payload }, res);
    return { statusCode, body };
  };

  const hitlValidSurface = await callFb({
    type: "feature",
    kind: "feature-proposal",
    surface: "contracts",
    severity: "medium",
    endpointOrContract: "feature:hitl-approval",
    expected: "Add a human-in-the-loop approval gate before swaps",
    actual: "Currently autonomous",
  });
  assert.equal(hitlValidSurface.statusCode, 422);
  assert.equal(hitlValidSurface.body.error, "COUNTER_PURPOSE_HITL_FORBIDDEN");

  const flagged = await callFb({
    kind: "feature-proposal",
    surface: "contracts",
    severity: "low",
    endpointOrContract: "feature:social-feed",
    expected: "Add a social-feed with likes",
    actual: "Not present",
  });
  assert.equal(flagged.statusCode, 200);
  assert.equal(flagged.body.policyStatus, "COUNTER_PURPOSE_FLAGGED");

  const bug = await callFb({
    type: "inconsistency",
    surface: "contracts",
    severity: "high",
    endpointOrContract: "EscrowArbitrator.castVote",
    expected: "Enforce voting deadline even with HITL mention in description",
    actual: "Allows late votes",
  });
  assert.equal(bug.statusCode, 200);
  assert.equal(bug.body.policyStatus, "ALLOWED");
});

test("ORDER-0103: capital-mcp.mjs fails closed with CONTRACT_RETIRED_COUNTER_PURPOSE on retired counter-purpose actions", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { default: handler } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "capital-mcp.mjs")).href);

  for (const [toolName, action] of [
    ["capital_build_capital_tx", "pos_buy"],
    ["capital_build_capital_tx", "stage0_drip_stipend"],
    ["capital_build_phase3_tx", "referral_register"],
    ["capital_build_phase3_tx", "strategy_commit"],
    ["capital_build_phase3_tx", "research_anchor_digest"],
  ]) {
    let body;
    const res = {
      setHeader() {},
      status() { return res; },
      json(p) { body = p; return res; },
      end(p) { body = p; return res; },
    };
    await handler(
      {
        method: "POST",
        headers: {},
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: { action } } },
      },
      res
    );
    assert.equal(body?.result?.isError, true);
    assert.match(body?.result?.content?.[0]?.text || "", /CONTRACT_RETIRED_COUNTER_PURPOSE/);
  }
});

test("ORDER-0103 (#739): migration.json reflects sealed #1-#10 on 0xA9Bc...88EB with nextAgentId: 11", (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const mig = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "v1", "migration.json"), "utf8"));
  assert.equal(mig.migrationStatus, "COMPLETE_ORDER_0100_SEALED_1_TO_10");
  assert.equal(mig.nextAgentId, 11);
  assert.equal(mig.legacyImportSealed, true);
  assert.equal(mig.activeV33IdentityRegistry, "0xA9Bce721b91f75d1D8BFA53244c4f26209aE88EB");
});
