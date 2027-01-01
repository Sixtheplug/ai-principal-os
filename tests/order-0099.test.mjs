import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");

test("ORDER-0099 (#702, #703, #712): OS active.json & browser robinhood-4663.json match ORDER-0098 and browser discovery-gate has zero bare revoked literals", () => {
  const osActive = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  assert.equal(osActive.order, "ORDER-0098");
  if (fs.existsSync(BROWSER_ROOT)) {
    const brActive = JSON.parse(fs.readFileSync(path.join(BROWSER_ROOT, "deployments", "robinhood-4663.json"), "utf8"));
    assert.equal(brActive.order, "ORDER-0098");
    const dgSrc = fs.readFileSync(path.join(BROWSER_ROOT, "src", "browser", "discovery-gate.mjs"), "utf8");
    assert.ok(!/0xa9de6799adda97bf948c598e98bbf69216ee1ea5/i.test(dgSrc));
  }
});

test("ORDER-0099 (#622, #623, #693, #701, #706-#708, #711, #714): web APIs, CSS, manifests, and disclosures match ORDER-0098 live state", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const css = fs.readFileSync(path.join(WEB_ROOT, "public", "shared", "ap-system.css"), "utf8");
  const citMatch = css.match(/\.ap-citation-preview\s*\{[^}]+\}/);
  assert.ok(citMatch, "missing .ap-citation-preview rule");
  assert.ok(citMatch[0].includes("word-break: normal"), "#693 word-break: normal");
  assert.ok(citMatch[0].includes("overflow-x: auto"), "#693 overflow-x: auto");
  assert.ok(!citMatch[0].includes("overflow-wrap: anywhere"), "#693 no anywhere break");
  assert.ok(css.includes("scroll-margin-top: 164px"), "#701 mobile scroll-margin-top >= 156px");

  const bm = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "manifest.json"), "utf8"));
  assert.equal(bm.stagedV33Milestone1?.status, "PROMOTED_IN_ORDER_0098_PENDING_ORDER_0100_UNIFICATION");

  const mig = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "v1", "migration.json"), "utf8"));
  assert.equal(mig.migrationStatus, "V33_ROSTER_MIGRATION_PENDING_ORDER_0100");
  assert.match(mig.warning, /ORDER-0100/);

  const { ORDER_0086_SECURITY_ADVISORY } = await import(path.join(WEB_ROOT, "api", "_capital-markets.mjs"));
  assert.equal(ORDER_0086_SECURITY_ADVISORY.oversightBatch, "ORDER-0100");
  assert.ok(!ORDER_0086_SECURITY_ADVISORY.pendingSecurityIssues.includes(666));
  assert.ok(ORDER_0086_SECURITY_ADVISORY.pendingSecurityIssues.includes(714));

  const capV1 = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-v1.mjs"), "utf8");
  assert.ok(capV1.includes("v3.2-pending-migration") && capV1.includes("v3.2-metadata-fallback"));

  const subSrc = fs.readFileSync(path.join(WEB_ROOT, "api", "_substrate.mjs"), "utf8");
  assert.ok(subSrc.includes("LEGACY_V32_IDENTITY_REGISTRY_READONLY") && subSrc.includes("v3.2-pending-migration"));

  const { default: syncHandler } = await import(path.join(WEB_ROOT, "api", "capital-sync.mjs"));
  let syncOut = null;
  await syncHandler(
    { method: "GET", query: {} },
    { setHeader() {}, status() { return this; }, json(d) { syncOut = d; return this; }, end() { return this; } }
  );
  assert.equal(syncOut.governanceHandoversToGovernor.ERC8004IdentityRegistry_status, "PENDING_ORDER_0100_UNIFICATION");
  assert.equal(syncOut.governanceHandoversToGovernor.DriverPackageStore_status, "ALIGNED");

  const constHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "index.html"), "utf8");
  assert.ok(constHtml.includes("a178c57f9f2fe5ffc7d6aea951f1299ea164fe9f82c6e93d01f07f3a0535f058"));
});
