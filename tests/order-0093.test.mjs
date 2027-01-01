import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const OS_ROOT = path.resolve(import.meta.dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const HAS_WEB_ROOT = fs.existsSync(path.join(WEB_ROOT, "public", "404.html"));

test("ORDER-0093: unified single nav, branded 404, 48/48 contracts on /principal-os, citation.json anchors, IP locks, and Article V parity", async (t) => {
  if (!HAS_WEB_ROOT) {
    t.skip("Standalone mode without Autonomous-Principal- sibling checkout");
    return;
  }

  const active = JSON.parse(
    fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
  );
  const revokedSet = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
      String(typeof x === "string" ? x : x.address).toLowerCase()
    )
  );

  // 1. Single nav without duplicate top route-tab strip on /, /principal-os, /principal-web; section tabs only on /constitution
  for (const rel of ["public/index.html", "public/principal-os/index.html", "public/principal-web/index.html"]) {
    const html = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
    assert.equal(html.includes('class="ap-tabs"'), false, `${rel} must not have duplicate .ap-tabs route strip`);
    assert.ok(html.includes('class="ap-mobile-nav"'), `${rel} missing .ap-mobile-nav`);
  }

  // 2. Branded 404
  const html404 = fs.readFileSync(path.join(WEB_ROOT, "public", "404.html"), "utf8");
  assert.ok(html404.includes("404 — Route Not Found"));
  assert.ok(html404.includes("/principal-os") && html404.includes("/principal-web") && html404.includes("/constitution"));

  // 3. All 48 contracts rendered on /principal-os with 0 revoked addresses
  const posHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "principal-os", "index.html"), "utf8");
  for (const [name, info] of Object.entries(active.contracts)) {
    assert.ok(posHtml.includes(info.address), `/principal-os missing active ${name} (${info.address})`);
  }
  for (const m of posHtml.matchAll(/0x[0-9a-fA-F]{40}/g)) {
    assert.equal(revokedSet.has(m[0].toLowerCase()), false, `/principal-os leaked revoked ${m[0]}`);
  }

  // 4. citation.json anchor IDs present in /constitution DOM
  const constHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "index.html"), "utf8");
  const citSrc = fs.readFileSync(path.join(WEB_ROOT, "api", "constitution-citation.mjs"), "utf8");
  for (const m of citSrc.matchAll(/id:\s*"([^"]+)"/g)) {
    const anchorId = m[1];
    assert.ok(constHtml.includes(`id="${anchorId}"`), `/constitution missing citation anchor id="${anchorId}"`);
  }
  assert.ok(constHtml.includes('id="citation-panel"'));
  assert.ok(constHtml.includes('id="ap-citation-preview"'));

  // 5. Article V parity between /constitution and /constitution.md & ORDER-0080 non-leak
  const constMd = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution.md"), "utf8");
  for (const txt of [constHtml, constMd]) {
    assert.ok(txt.includes("Principal OS and Principal Web"));
    assert.ok(txt.includes("Expired escrows, tasks, bounties, and cloud-lab milestones remain 100% recoverable by sponsors/employers"));
  }
  assert.equal(constMd.includes("1. Introduction: The Sham of Human-in-the-Loop"), false);
});
