import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");

test("ORDER-0097 (#697, #671, #673): manifest coreContracts parity, SHA-256 parity, and browser README links", (t) => {
  if (!fs.existsSync(WEB_ROOT) || !fs.existsSync(BROWSER_ROOT)) {
    return t.skip("standalone checkout without sibling repos");
  }
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const bm = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "manifest.json"), "utf8"));
  for (const [k, v] of Object.entries(bm.coreContracts || {})) {
    if (bm.contracts4663?.[k]) {
      assert.equal(v.toLowerCase(), bm.contracts4663[k].toLowerCase(), `coreContracts.${k} drift`);
    }
    if (active.contracts?.[k]?.address) {
      assert.equal(v.toLowerCase(), active.contracts[k].address.toLowerCase(), `coreContracts.${k} vs active.json`);
    }
  }
  assert.equal(bm.contracts4663?.ERC8004IdentityRegistry, "0xA9Bce721b91f75d1D8BFA53244c4f26209aE88EB");
  assert.equal(bm.stagedV33Milestone1, undefined);

  const capLlms = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "llms.txt"), "utf8");
  assert.ok(capLlms.includes("a178c57f9f2fe5ffc7d6aea951f1299ea164fe9f82c6e93d01f07f3a0535f058"));

  const brReadme = fs.readFileSync(path.join(BROWSER_ROOT, "README.md"), "utf8");
  assert.ok(!/[(]`docs\//.test(brReadme) && !/`docs\/[A-Z_]+\.md`/.test(brReadme), "broken relative docs/* link in browser README.md");
  assert.ok(brReadme.includes("https://github.com/Sixtheplug/ai-principal-os/blob/main/docs/MACHINE_CIVILIZATION_NORTH_STAR.md"));
});

test("ORDER-0097 (#696, #666-#670): AGENT_BRIEFING.md and securityAdvisory disclose pending Round-3 items", async (t) => {
  const briefing = fs.readFileSync(path.join(OS_ROOT, "AGENT_BRIEFING.md"), "utf8");
  for (const needle of ["#696", "#666", "#669", "#667", "#668", "#670"]) {
    assert.ok(briefing.includes(needle), `AGENT_BRIEFING.md missing ${needle}`);
  }
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { ORDER_0086_SECURITY_ADVISORY } = await import(path.join(WEB_ROOT, "api", "_capital-markets.mjs"));
  for (const id of [398]) {
    assert.ok(ORDER_0086_SECURITY_ADVISORY.pendingSecurityIssues.includes(id), `missing ${id} in pendingSecurityIssues`);
  }
});

test("ORDER-0097 (#674-#693): Pass-4 UI, WCAG AA contrast, mobile drawer, citation dates, and OG tags", (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const css = fs.readFileSync(path.join(WEB_ROOT, "public", "shared", "ap-system.css"), "utf8");
  assert.ok(css.includes("overflow-x: clip;"), "#674 sticky requires overflow-x: clip");
  assert.ok(css.includes("#0066cc"), "#684/#687/#692 WCAG AA accent");
  assert.ok(css.includes(".ap-drawer-toggle"), "#682 mobile drawer toggle");
  assert.ok(css.includes(".ap-citation-preview"), "#693 citation preview wrapping");

  const js = fs.readFileSync(path.join(WEB_ROOT, "public", "shared", "ap-shell.js"), "utf8");
  assert.ok(js.includes("replaceState"), "#686 ?view= persistence");
  assert.ok(js.includes("hashchange"), "#688 tab hash sync");
  assert.ok(js.includes("section.ap-section"), "#678 empty section hiding");

  const appJs = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "app.js"), "utf8");
  assert.ok(appJs.includes("22 Dec. 2026") && appJs.includes("December 22, 2026"), "#675 MLA/Chicago dates");
  assert.ok(!appJs.includes("23 Dec. 2026") && !appJs.includes("December 23, 2026"));

  const constHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "index.html"), "utf8");
  assert.ok(constHtml.includes("Articles I-VII"), "#690 meta description");
  assert.ok(constHtml.indexOf('href="#citation-panel"') < constHtml.indexOf('href="#founding-source"'), "#683 tab order");

  for (const rel of ["index.html", "principal-os/index.html", "principal-web/index.html", "constitution/index.html"]) {
    const html = fs.readFileSync(path.join(WEB_ROOT, "public", rel), "utf8");
    assert.ok(html.includes('property="og:title"') && html.includes('name="twitter:card"'), `#685 OG/Twitter tags in ${rel}`);
  }
  const homeHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "index.html"), "utf8");
  assert.ok(homeHtml.includes("171/171 denylist"), "#676 Home denylist denominator");
  assert.ok(homeHtml.includes("POST /capital/mcp"), "#689 Home MCP Gateway copy");
  const osHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "principal-os", "index.html"), "utf8");
  const contractsJs = fs.readFileSync(path.join(WEB_ROOT, "api", "_contracts.mjs"), "utf8");
  const mCount = contractsJs.match(/OS_TEST_SUITE\s*=\s*"(\d+\/\d+\s+Pass)"/);
  assert.ok(mCount && osHtml.includes(mCount[1]), "#677 unified OS test count");
});
