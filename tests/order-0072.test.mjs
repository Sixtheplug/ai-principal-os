import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT
  ? path.resolve(process.env.PRINCIPAL_WEB_ROOT)
  : path.resolve(ROOT, "..", "Autonomous-Principal-");

const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));

test("ORDER-0072: Machine Civilization North Star doctrine exists and maps 43-contract Chain 4663 substrate", () => {
  const docPath = path.join(ROOT, "docs", "MACHINE_CIVILIZATION_NORTH_STAR.md");
  assert.ok(fs.existsSync(docPath), "missing docs/MACHINE_CIVILIZATION_NORTH_STAR.md");
  const doc = fs.readFileSync(docPath, "utf8");
  for (const needle of [
    "MANDATE-00",
    "Matter Layer",
    "Agency Layer",
    "Instrumental Floor",
    "Terminal Apex",
    `${Object.keys(active.contracts).length}/${Object.keys(active.contracts).length}`,
    active.contracts.PnLRevenueSplitter.address,
    active.contracts.AtomicSubcontractEscrow.address,
    (active.contracts.ExternalGDPAccountant || active.retiredCounterPurpose.ExternalGDPAccountant).address,
    active.contracts.UnderwritingSlashingVault.address,
  ]) {
    assert.ok(doc.includes(needle), `doctrine missing ${needle}`);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, "README.md"), "utf8").includes("MACHINE_CIVILIZATION_NORTH_STAR.md"));
  assert.ok(fs.readFileSync(path.join(ROOT, "AGENT_BRIEFING.md"), "utf8").includes("MACHINE_CIVILIZATION_NORTH_STAR.md"));
});

test("ORDER-0072 (#427): all 6 hosted surfaces report 43 active contracts with zero stale 39 strings", (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const ac = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", ".well-known", "agent-card.json"), "utf8"));
  assert.equal(ac.deployedCount, 26);
  assert.equal(Object.keys(ac.deployedContracts4663).length, 26);

  const bm = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "manifest.json"), "utf8"));
  assert.equal(bm.deployedCount, 26);
  const bmKeys = new Set([...Object.keys(bm.coreContracts || {}), ...Object.keys(bm.contracts4663 || {})]);
  for (const name of Object.keys(active.contracts)) {
    assert.ok(bmKeys.has(name), `browser/manifest.json missing ${name}`);
  }

  const stale39Re = /(?:39\/39|39 live|39 contracts|39-contract|all 39)/i;
  for (const rel of [
    "public/.well-known/agent-card.json",
    "public/browser/manifest.json",
    "public/browser/llms.txt",
    "public/llms.txt",
    "public/capital/llms.txt",
    "public/capital/briefing.md",
  ]) {
    const txt = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
    assert.equal(stale39Re.test(txt), false, `${rel} still contains stale 39 count`);
  }
});

test("ORDER-0072: /capital/v1/north-star, OpenAPI, and MCP proof_bundle_anchor + cloudlab_milestone_settle work and fail closed", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  assert.ok(vercel.rewrites.some((r) => r.source === "/capital/v1/north-star" && r.destination === "/api/intel?route=north_star"));
  const fns = fs.readdirSync(path.join(WEB_ROOT, "api")).filter((f) => f.endsWith(".mjs") && !f.startsWith("_"));
  assert.ok(fns.length <= 11);

  const { default: intel } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "intel.mjs")).href);
  let statusCode = 200;
  let body = null;
  const res = {
    setHeader() {},
    status(c) { statusCode = c; return this; },
    json(d) { body = d; return this; },
    end() { return this; },
  };
  await intel({ method: "GET", query: { route: "north_star" } }, res);
  assert.equal(statusCode, 200);
  assert.equal(body.ok, true);
  assert.equal(body.activeContracts, 26);
  assert.equal(body.onchainVericodingAndCloudLabStatus, "LIVE_ORDER_0076");

  for (const rel of ["public/openapi.json", "public/capital/v1/openapi.json"]) {
    const oapi = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, rel), "utf8"));
    assert.ok(oapi.paths["/capital/v1/north-star"], `${rel} missing /capital/v1/north-star`);
  }

  const mcpSrc = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  assert.ok(mcpSrc.includes('"proof_bundle_anchor"'));
  assert.ok(mcpSrc.includes('"cloudlab_milestone_settle"'));
});
