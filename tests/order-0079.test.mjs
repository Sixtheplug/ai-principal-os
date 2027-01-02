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

test("ORDER-0079: cross-repo README/AGENT_BRIEFING reference SURFACE_ARCHITECTURE_AND_URLS.md and canonical URLs", () => {
  for (const rel of ["README.md", "AGENT_BRIEFING.md"]) {
    const txt = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(txt.includes("SURFACE_ARCHITECTURE_AND_URLS.md"), `${rel} missing SURFACE_ARCHITECTURE_AND_URLS.md`);
    assert.ok(txt.includes("/principal-os"), `${rel} missing /principal-os`);
    assert.ok(txt.includes("/principal-web"), `${rel} missing /principal-web`);
    assert.ok(txt.includes("/constitution"), `${rel} missing /constitution`);
  }
  if (fs.existsSync(BROWSER_ROOT)) {
    const bTxt = fs.readFileSync(path.join(BROWSER_ROOT, "README.md"), "utf8");
    assert.ok(bTxt.includes("SURFACE_ARCHITECTURE_AND_URLS.md"));
    assert.ok(bTxt.includes("/principal-web"));
  }
});

test("ORDER-0079 (web): canonical HTML pages, /constitution.md, vercel.json redirects, sitemap.xml, and docs/SURFACE_ARCHITECTURE_AND_URLS.md", (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const pages = [
    ["public/index.html", "https://www.autonomousprincipal.com/"],
    ["public/principal-os/index.html", "https://www.autonomousprincipal.com/principal-os"],
    ["public/principal-web/index.html", "https://www.autonomousprincipal.com/principal-web"],
    ["public/constitution/index.html", "https://www.autonomousprincipal.com/constitution"],
  ];
  for (const [rel, canonical] of pages) {
    const html = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), `${rel} missing canonical ${canonical}`);
    assert.ok(html.includes('data-ap-mode="agent-first"'), `${rel} missing Agent-First marker`);
    assert.ok(html.includes('data-ap-view-btn="human-glass"'), `${rel} missing Human Glass toggle`);
    assert.ok(html.includes("application/ld+json"), `${rel} missing JSON-LD`);
    assert.ok(html.includes("/shared/ap-system.css"), `${rel} missing shared CSS`);
    assert.ok(html.includes("/shared/ap-shell.js"), `${rel} missing shared JS`);
  }

  const md = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution.md"), "utf8");
  assert.ok(md.includes("MANDATE-00") && md.includes("26/26"));

  const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  const redirMap = new Map((vercel.redirects || []).map((r) => [r.source, r.destination]));
  assert.equal(redirMap.get("/os"), "/principal-os");
  assert.equal(redirMap.get("/capital"), "/principal-os");
  assert.equal(redirMap.get("/browser"), "/principal-web");
  assert.equal(redirMap.get("/constitution.html"), "/constitution");

  const sitemap = fs.readFileSync(path.join(WEB_ROOT, "public", "sitemap.xml"), "utf8");
  for (const u of ["/principal-os", "/principal-web", "/constitution", "/constitution.md"]) {
    assert.ok(sitemap.includes(u), `sitemap.xml missing ${u}`);
  }
  assert.ok(fs.existsSync(path.join(WEB_ROOT, "docs", "SURFACE_ARCHITECTURE_AND_URLS.md")));
});
