import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT
  ? path.resolve(process.env.PRINCIPAL_WEB_ROOT)
  : path.resolve(ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = path.resolve(ROOT, "..", "ai-principal-browser");
const EXPECTED_SHA = "a178c57f9f2fe5ffc7d6aea951f1299ea164fe9f82c6e93d01f07f3a0535f058";

test("ORDER-0080: cross-repo README/AGENT_BRIEFING reference Founding Source citation & SHA-256 without leaking body", () => {
  for (const rel of ["README.md", "AGENT_BRIEFING.md"]) {
    const txt = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(txt.includes(EXPECTED_SHA), `${rel} missing SHA-256`);
    assert.ok(txt.includes("Dec 22, 2026"), `${rel} missing Dec 22, 2026`);
    assert.ok(!txt.includes("1. Introduction: The Sham of Human-in-the-Loop"), `${rel} must not leak source body`);
  }
  if (fs.existsSync(BROWSER_ROOT)) {
    const bTxt = fs.readFileSync(path.join(BROWSER_ROOT, "README.md"), "utf8");
    assert.ok(bTxt.includes(EXPECTED_SHA));
    assert.ok(!bTxt.includes("1. Introduction: The Sham of Human-in-the-Loop"));
  }
});

test("ORDER-0080 (web): #472 109-denylist parity, /constitution#founding-source IP controls, SubtleCrypto seal & /constitution.md non-leak", (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedCount = (active.revokedOrDeprecatedAddressesDoNotUse || []).length;
  assert.equal(revokedCount, 109);

  const brief = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "briefing.md"), "utf8");
  const capLlms = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "llms.txt"), "utf8");
  assert.ok(brief.includes(`\`${revokedCount}\` unique addresses`));
  assert.ok(capLlms.includes(`\`${revokedCount}\`-entry`));
  assert.ok(!brief.includes("105 unique addresses") && !capLlms.includes("105`-entry"));

  const constHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "index.html"), "utf8");
  assert.ok(constHtml.includes('id="founding-source-viewer"'));
  assert.ok(constHtml.includes(EXPECTED_SHA));
  assert.ok(constHtml.includes("ScholarlyArticle"));
  assert.ok(constHtml.includes("noai, noimageai"));
  assert.ok(constHtml.includes("December 22, 2026") && constHtml.includes("December 30, 2026"));

  const constJs = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "app.js"), "utf8");
  assert.ok(constJs.includes("Object.freeze"));
  assert.ok(constJs.includes("crypto.subtle.digest"));
  assert.ok(constJs.includes("MutationObserver"));

  const css = fs.readFileSync(path.join(WEB_ROOT, "public", "shared", "ap-system.css"), "utf8");
  assert.ok(css.includes("@media print") && css.includes(".ap-print-notice"));

  const constMd = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution.md"), "utf8");
  assert.ok(constMd.includes(EXPECTED_SHA));
  assert.ok(!constMd.includes("1. Introduction: The Sham of Human-in-the-Loop"));

  const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  const constHdr = (vercel.headers || []).find((h) => h.source === "/constitution")?.headers || [];
  const hdrMap = new Map(constHdr.map((x) => [x.key, x.value]));
  assert.ok(String(hdrMap.get("X-Robots-Tag")).includes("noai"));
  assert.equal(hdrMap.get("TDM-Reservation"), "1");
  assert.ok(String(hdrMap.get("Cache-Control")).includes("no-store"));
  assert.equal(hdrMap.get("Content-Disposition"), "inline");
});
