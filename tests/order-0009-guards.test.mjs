import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..", "..", "Autonomous-Principal-");

test("ORDER-0009: capital-feedback auto-promotes feature: prefix & routes type='feature' cleanly", async (t) => {
  if (!fs.existsSync(path.join(WEB_ROOT, "api", "capital-feedback.mjs"))) {
    t.skip("sibling Autonomous-Principal- repo not present");
    return;
  }
  const { submitFeedbackReport, default: feedbackHandler } = await import(
    path.join(WEB_ROOT, "api", "capital-feedback.mjs")
  );
  const res1 = await submitFeedbackReport({
    surface: "mcp",
    severity: "medium",
    endpointOrContract: "feature:auto-rebalance",
    expected: "Auto-rebalance",
    actual: "Not yet built",
  });
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.type, "feature");

  const res2 = await submitFeedbackReport({
    type: "feature",
    surface: "contracts",
    severity: "low",
    endpointOrContract: "x402-streaming",
    expected: "Streaming x402",
    actual: "Proposal",
  });
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.type, "feature");

  // GET schema check
  let status = 0;
  let body = null;
  const mockRes = {
    setHeader() {},
    status(s) { status = s; return this; },
    json(j) { body = j; return this; },
    end() { return this; },
  };
  await feedbackHandler({ method: "GET" }, mockRes);
  assert.equal(status, 200);
  assert.ok(body.supportedTypes.includes("feature"));
  assert.ok(body.supportedLabels.includes("feature-proposal"));
});

test("ORDER-0009: MCP registers capital_propose_feature & enforces #25/#28 guards", async (t) => {
  const mcpPath = path.join(WEB_ROOT, "api", "capital-mcp.mjs");
  if (!fs.existsSync(mcpPath)) {
    t.skip("sibling Autonomous-Principal- repo not present");
    return;
  }
  const src = fs.readFileSync(mcpPath, "utf8");
  assert.ok(src.includes('name: "capital_propose_feature"'));
  assert.ok(src.includes("V310_CLONE_LIGHTER_MARGIN_BLOCKED"));
  assert.ok(src.includes("BRIDGE_ADAPTER_PENDING"));
});
