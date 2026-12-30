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

test("ORDER-0065: live-consistency-audit probes telemetry, research-sandbox caps, and unsigned MCP builders", () => {
  const src = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  for (const id of [
    "order0065_283_unit_margin_gdp",
    "order0065_283_external_balance_of_trade",
    "order0065_400_research_sandbox_caps",
    "order0065_400_research_manifest_commit",
    "order0065_400_research_anchor_digest",
    "order0065_400_research_budget_fail_closed",
  ]) {
    assert.ok(src.includes(id), `missing audit check ${id}`);
  }
  assert.ok(src.includes("/capital/v1/research-sandbox"));
  assert.ok(src.includes("research_manifest_commit"));
  assert.ok(src.includes("research_anchor_digest"));
  assert.ok(src.includes("MAX_CALL_BUDGET_EXCEEDED"));
});

test("ORDER-0065 (#400/#283): browser sandbox runner and indexer exports exist", async (t) => {
  if (!hasBrowser) return t.skip("standalone checkout without ../ai-principal-browser");
  const runner = fs.readFileSync(path.join(BROWSER_ROOT, "src", "research", "research-sandbox-runner.mjs"), "utf8");
  const indexer = fs.readFileSync(path.join(BROWSER_ROOT, "src", "indexer", "world-state-indexer.mjs"), "utf8");
  const cfg = JSON.parse(fs.readFileSync(path.join(BROWSER_ROOT, "config", "robinhood-4663.json"), "utf8"));
  assert.equal(cfg.deployments.strategySealRegistry, "0xd9CDBB5f7D3E4a8ad9887597DdDF7d21A8c5E795");
  for (const token of [
    "MAX_CALL_BUDGET_USDG6",
    "SANDBOX_SOLVENCY_FLOOR_BREACH",
    "SCORER_HASH_MISMATCH",
    "INSUFFICIENT_OOS_SESSIONS",
    "INVALID_CHAINLINK_ROUND",
    "MAX_PROMOTIONS_PER_WEEK",
    "RISK_BOUNDS_LOOSENING_FORBIDDEN",
    "DEFAULT_MIN_MARGIN_BPS",
    "BELOW_MIN_MARGIN",
  ]) {
    assert.ok(runner.includes(token), `runner missing ${token}`);
  }
  assert.ok(indexer.includes("export function computeUnitMarginMetrics"));
  assert.ok(indexer.includes("export function computeBalanceOfTrade"));
  assert.equal(fs.existsSync(path.join(BROWSER_ROOT, "tests", "research-sandbox-runner.test.mjs")), true);
  assert.equal(fs.existsSync(path.join(BROWSER_ROOT, "tests", "world-state-indexer.test.mjs")), true);
});

test("ORDER-0065: web telemetry, research-sandbox rewrite, MCP actions, and OpenAPI stay within 11 functions / 28 tools", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const telemetry = fs.readFileSync(path.join(WEB_ROOT, "api", "browser-telemetry.mjs"), "utf8");
  const intel = fs.readFileSync(path.join(WEB_ROOT, "api", "intel.mjs"), "utf8");
  const mcp = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  const openapi = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "v1", "openapi.json"), "utf8"));
  const openapiAlias = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "openapi.json"), "utf8"));
  assert.ok(telemetry.includes("unitMarginGdp"));
  assert.ok(telemetry.includes("externalBalanceOfTrade"));
  assert.ok(telemetry.includes("fabricated: false"));
  assert.ok(intel.includes("research_sandbox"));
  assert.equal(
    vercel.rewrites.some((r) => r.source === "/capital/v1/research-sandbox" && r.destination === "/api/intel?route=research_sandbox"),
    true
  );
  for (const action of ["research_manifest_commit", "research_manifest_reveal", "research_anchor_digest"]) {
    assert.ok(mcp.includes(`"${action}"`), `MCP missing ${action}`);
  }
  const toolNames = [...mcp.slice(0, mcp.indexOf("async function getNetworkState")).matchAll(/name:\s*"((?:capital_|browser_|civilization_)[a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(toolNames).size, 28);
  const topLevel = fs.readdirSync(path.join(WEB_ROOT, "api")).filter((f) => f.endsWith(".mjs") && !f.startsWith("_"));
  assert.ok(topLevel.length <= 11, `serverless functions ${topLevel.length} > 11`);
  assert.ok(openapi.paths["/capital/v1/research-sandbox"]);
  assert.ok(openapi.paths["/api/browser-telemetry"].get.responses["200"].content["application/json"].schema.properties.unitMarginGdp);
  assert.deepEqual(openapiAlias.paths["/capital/v1/research-sandbox"], openapi.paths["/capital/v1/research-sandbox"]);
});

test("ORDER-0065: active registry remains v3.2.0 after ORDER-0066 promotion to 43 contracts", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  assert.equal(active.version, "3.2.0");
  assert.equal(Object.keys(active.contracts).length, 48);
});
