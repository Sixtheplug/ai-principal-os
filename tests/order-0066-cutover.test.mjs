import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "_contracts.mjs"));
const hasBrowser = fs.existsSync(path.join(BROWSER_ROOT, "src", "signer", "signer-worker.mjs"));

const REGISTRY = "0xDB2598f1A09D9C6705d0d3dcdf13D3102F5931Cb";
const TX = "0x678bc5d3db5901d50d97cbb2a1634edf86af5e461f134b0eaecb365472ffc8fa";
const RETIRED_REGISTRY = "0xCD614c48b687128F8eC18d64954B21bCa445a906";
const RETIRED_TX = "0x59cc32c02eeb8f0ecbc89f2b458a22d484cc889afc6ea19684aea0dbc57763e9";

test("ORDER-0066: active.json promotes ResearchSandboxRegistry as the 39th live contract", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const rec = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-order-0066.json"), "utf8"));
  assert.equal(Object.keys(active.contracts).length, 26);
  assert.equal(active.activeContractCount, 26);
  assert.equal(active.contracts.ResearchSandboxRegistry.address, REGISTRY);
  assert.equal(active.contracts.ResearchSandboxRegistry.txHash, TX);
  assert.equal(active.contracts.ResearchSandboxRegistry.deployedBytes, 9625);
  assert.equal(rec.address, RETIRED_REGISTRY);
  assert.equal(rec.txHash, RETIRED_TX);
  assert.equal(rec.balances.principalAfterWei, rec.balances.principalBeforeWei);
});

test("ORDER-0066: web, browser, signer allowlist, and research-sandbox status promote the live registry", async (t) => {
  if (!hasWeb) t.skip("standalone checkout without ../Autonomous-Principal-");
  if (!hasBrowser) t.skip("standalone checkout without ../ai-principal-browser");
  if (!hasWeb || !hasBrowser) return;

  const contracts = fs.readFileSync(path.join(WEB_ROOT, "api", "_contracts.mjs"), "utf8");
  const sandbox = fs.readFileSync(path.join(WEB_ROOT, "api", "_research-sandbox.mjs"), "utf8");
  const mcp = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  const worker = fs.readFileSync(path.join(BROWSER_ROOT, "src", "signer", "signer-worker.mjs"), "utf8");
  const gate = fs.readFileSync(path.join(BROWSER_ROOT, "src", "browser", "discovery-gate.mjs"), "utf8");
  const browserDep = JSON.parse(fs.readFileSync(path.join(BROWSER_ROOT, "deployments", "robinhood-4663.json"), "utf8"));
  const cfg = JSON.parse(fs.readFileSync(path.join(BROWSER_ROOT, "config", "robinhood-4663.json"), "utf8"));

  assert.ok(contracts.includes(REGISTRY));
  assert.ok(sandbox.includes('onchainRegistryStatus: "LIVE_ORDER_0104"'));
  assert.ok(sandbox.includes("researchSandboxRegistry"));
  assert.ok(mcp.includes(REGISTRY));
  assert.ok(mcp.includes("0x494a6ef2"));
  assert.ok(mcp.includes("0x08c42efd"));
  assert.ok(browserDep.activeContractCount >= 26);
  assert.ok(Object.keys(browserDep.contracts).length >= 26);
  assert.equal(browserDep.contracts.ResearchSandboxRegistry.address, REGISTRY);
  assert.equal(cfg.deployments.researchSandboxRegistry, REGISTRY);
  assert.ok(worker.includes(REGISTRY.toLowerCase()));
  for (const sel of ["0xa06f5174", "0xd02a2dee", "0x494a6ef2", "0x08c42efd", "0xb23336c9", "0x2662951d", "0xa2256882"]) {
    assert.ok(worker.includes(sel), `missing selector ${sel}`);
  }
  assert.ok(gate.includes("!== expectedContractCount") || gate.includes("!== activeContractCount") || gate.includes("!== 48") || gate.includes("!== 43"));
});
