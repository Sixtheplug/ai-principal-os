import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"));
const hasBrowser = fs.existsSync(path.join(BROWSER_ROOT, "src", "research", "research-sandbox-runner.mjs"));

test("ORDER-0067: deploy-order-0066 script stays historically locked", () => {
  const src = fs.readFileSync(path.join(OS_ROOT, "scripts", "deploy-order-0066-research-sandbox.mjs"), "utf8");
  const lock = fs.readFileSync(path.join(OS_ROOT, "tests", "order-0061-zero-gas-script-lock.test.mjs"), "utf8");
  assert.match(src, /enforceBroadcastGuard\(import\.meta\.url, \{ historical: true \}\)/);
  assert.match(lock, /scripts\/deploy-order-0066-research-sandbox\.mjs/);
});

test("ORDER-0067: live auditor pins ResearchSandboxRegistry bytecode, Governor owner, and live status", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const registryAddr = active.contracts.ResearchSandboxRegistry.address;
  const audit = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.match(audit, /order0067_research_sandbox_bytecode/);
  assert.match(audit, /order0067_research_sandbox_owner_governor/);
  assert.match(audit, /order0067_research_sandbox_live_status/);
  assert.ok(audit.toLowerCase().includes(registryAddr.toLowerCase()));
  assert.match(audit, /PENDING_ORDER_0066_OVERSIGHT/);
});

test("ORDER-0067: browser runner and MCP compute the StrategySealRegistry commitment", async (t) => {
  if (!hasWeb) t.skip("standalone checkout without ../Autonomous-Principal-");
  if (!hasBrowser) t.skip("standalone checkout without ../ai-principal-browser");
  if (!hasWeb || !hasBrowser) return;

  const runner = fs.readFileSync(path.join(BROWSER_ROOT, "src", "research", "research-sandbox-runner.mjs"), "utf8");
  const mcp = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  assert.match(runner, /keccak256\(abi\.encode|computeStrategySealCommitment/);
  assert.match(runner, /DEFAULT_MIN_MARGIN_BPS = 25/);
  assert.match(runner, /complexityDelta <= 0 \|\| gainKey > 2 \* marginKey/);
  assert.match(mcp, /COMMITMENT_MISMATCH/);
  assert.match(mcp, /keccak256Bytes/);
  assert.equal((mcp.match(/name: "/g) || []).length >= 28, true);
});
