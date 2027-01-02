import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { id } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "_contracts.mjs"));
const hasBrowser = fs.existsSync(path.join(BROWSER_ROOT, "src", "signer", "signer-worker.mjs"));

const REGISTRY = "0xE1Ce2479F57A6DD4b680F4d034E8B79aA74aB829";
const RETIRED = "0xCD614c48b687128F8eC18d64954B21bCa445a906";
const TX = "0x1f9c885dd5774c88d6fa38438fcb317766f8da0c00c21b8df95ab5b9a09fbef5";
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), "utf8"));
const addrs = (list) => new Set(list.map((a) => String(a?.address || a).toLowerCase()));

function section6(text) {
  const start = text.indexOf("## 6. `revokedOrDeprecatedAddressesDoNotUse`");
  assert.ok(start >= 0);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end).toLowerCase();
}

test("ORDER-0069: active manifest promotes the 25 bps registry and denylists the retired one", () => {
  const active = readJson(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json");
  const rec = readJson(OS_ROOT, "deployments", "robinhood-mainnet-4663-order-0069.json");
  const entry = active.contracts.ResearchSandboxRegistry;
  assert.equal(Object.keys(active.contracts).length, 26);
  assert.equal(entry.address, REGISTRY);
  assert.equal(entry.txHash, TX);
  assert.equal(entry.blockNumber, 151567851);
  assert.equal(entry.deployedBytes, 9625);
  assert.equal(rec.address, "0xB9b03F7CE485640D78185D57101A6BE8A37A8A3E");
  assert.equal(rec.replaces, RETIRED);
  assert.equal(rec.balances.deployerAfterWei, rec.balances.deployerBeforeWei);

  const revoked = addrs(active.revokedOrDeprecatedAddressesDoNotUse);
  assert.ok(revoked.size >= 109);
  assert.ok(revoked.has(RETIRED.toLowerCase()));
  assert.ok(revoked.has(rec.address.toLowerCase()));
  for (const c of Object.values(active.contracts)) assert.equal(revoked.has(c.address.toLowerCase()), false);

  const s6 = section6(fs.readFileSync(path.join(OS_ROOT, "AGENT_BRIEFING.md"), "utf8"));
  assert.ok(s6.includes(RETIRED.toLowerCase()));
  assert.equal(s6.includes(REGISTRY.toLowerCase()), false);

  const audit = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.ok(audit.includes("order0069_419_research_sandbox_min_margin_bps"));
  assert.ok(audit.includes(id("MIN_MARGIN_BPS()").slice(0, 10)));
  assert.ok(audit.includes(`registryBytes === ${entry.deployedBytes}`));
});

test("ORDER-0069: web surfaces, ABIs, and denylist follow the new registry", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { DEPLOYED_4663 } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_contracts.mjs")).href);
  assert.equal(DEPLOYED_4663.ResearchSandboxRegistry.address, REGISTRY);
  assert.equal(DEPLOYED_4663.ResearchSandboxRegistry.txHash, TX);
  assert.equal(DEPLOYED_4663.ResearchSandboxRegistry.bytes, 9625);

  const abis = readJson(WEB_ROOT, "public", "capital", "v1", "abis.json");
  assert.equal(abis.contractCount, 26);
  assert.equal(Object.keys(abis.contracts).length, 26);
  for (const entry of [abis.contracts.ResearchSandboxRegistry, abis.sidecarAbis.ResearchSandboxRegistry]) {
    assert.equal(entry.address, REGISTRY);
    const names = entry.abi.map((e) => e.name);
    assert.ok(names.includes("MIN_MARGIN_BPS"));
    assert.equal(names.includes("SCORE_EPSILON"), false);
  }

  const { default: sandbox } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_research-sandbox.mjs")).href);
  let body;
  const res = { setHeader() {}, status: () => res, json: (b) => ((body = b), res), end: () => res };
  await sandbox({ method: "GET" }, res);
  assert.equal(body.researchSandboxRegistry, REGISTRY);
  assert.equal(body.onchainRegistryStatus, "LIVE_ORDER_0086");
  assert.equal(body.minMarginBps, 25);

  const sync = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-sync.mjs"), "utf8");
  assert.match(sync, new RegExp(`supersededOrder0069Sandbox: \\[\\s*"${RETIRED}"`));
  assert.match(sync, /\b\d{3}\/\d{3} denylist parity/);

  const s6 = section6(fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "briefing.md"), "utf8"));
  assert.ok(s6.includes(RETIRED.toLowerCase()));
  assert.equal(s6.includes(REGISTRY.toLowerCase()), false);
});

test("ORDER-0069: browser manifests and signer follow the new registry", (t) => {
  if (!hasBrowser) return t.skip("standalone checkout without ../ai-principal-browser");
  const dep = readJson(BROWSER_ROOT, "deployments", "robinhood-4663.json");
  const cfg = readJson(BROWSER_ROOT, "config", "robinhood-4663.json");
  assert.equal(dep.contracts.ResearchSandboxRegistry.address, REGISTRY);
  assert.equal(dep.contracts.ResearchSandboxRegistry.txHash, TX);
  assert.equal(cfg.deployments.researchSandboxRegistry, REGISTRY);
  const osRevoked = addrs(readJson(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json").revokedOrDeprecatedAddressesDoNotUse);
  assert.deepEqual(addrs(dep.revokedOrDeprecatedAddressesDoNotUse), osRevoked);
  assert.deepEqual(addrs(cfg.revokedOrDeprecatedAddressesDoNotUse), osRevoked);
  const worker = fs.readFileSync(path.join(BROWSER_ROOT, "src", "signer", "signer-worker.mjs"), "utf8").toLowerCase();
  assert.ok(worker.includes(REGISTRY.toLowerCase()));
  assert.equal(worker.includes(RETIRED.toLowerCase()), false);
});
