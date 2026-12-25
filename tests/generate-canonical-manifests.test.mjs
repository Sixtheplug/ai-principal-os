import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  getAllSurfacePaths,
  scanZeroRevoked,
  syncAll,
  verifyAllSurfaces,
} from "../scripts/generate-canonical-manifests.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = path.resolve(OS_ROOT, "..", "Autonomous-Principal-");

test("manifest codegen covers full hosted surface list", (t) => {
  if (!fs.existsSync(WEB_ROOT)) {
    t.skip("sibling Autonomous-Principal- repo not present");
    return;
  }
  const paths = getAllSurfacePaths(OS_ROOT, WEB_ROOT).map((p) => p.replace(/\\/g, "/"));
  for (const suffix of [
    "public/index.html",
    "public/capital/index.html",
    "public/llms.txt",
    "public/capital/llms.txt",
    "public/capital/briefing.md",
    "public/capital/v1/openapi.json",
    "public/capital/v1/abis.json",
    "public/.well-known/mcp.json",
    "public/.well-known/agent-card.json",
    "public/.well-known/x402-compute.json",
    "public/browser/manifest.json",
    "public/browser/llms.txt",
    "api/_contracts.mjs",
    "api/capital-mcp.mjs",
    "AGENT_BRIEFING.md",
    "README.md",
  ]) {
    assert.ok(paths.some((p) => p.endsWith(suffix)), `Expected surface ${suffix} in getAllSurfacePaths`);
  }
});

test("scanZeroRevoked catches revoked and superseded reputation addresses outside historical sections", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gcm-rev-"));
  try {
    const leakFile = path.join(tmpDir, "leak.md");
    fs.writeFileSync(
      leakFile,
      [
        "# Active Docs",
        "Bad v3.0.0: 0x7adc3340b0e60718ff5efcf94887623f63c33357",
        "Bad rep: 0x7B2AD15eDBC775D5aDF8de50536dFE161CE5dd46",
        "Bad rep 2: 0x77ae526c5122162358Ab3e0f683699f5b30De595",
        "## Historical / Revoked Addresses",
        "Allowed historical: 0x1093270090fE80660ef64cF56742f1913a582AE4",
      ].join("\n")
    );
    const hits = scanZeroRevoked(leakFile);
    assert.equal(hits.length, 3);
    assert.deepEqual(
      hits.map((h) => h.kind),
      ["revoked", "superseded_reputation", "superseded_reputation"]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verifyAllSurfaces fails closed on stale counts and passes after syncAll", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gcm-sync-"));
  const osDir = path.join(tmpRoot, "os");
  const webDir = path.join(tmpRoot, "web");
  const browserDir = path.join(tmpRoot, "browser");
  try {
    fs.mkdirSync(path.join(osDir, "deployments"), { recursive: true });
    fs.mkdirSync(path.join(osDir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(browserDir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(webDir, "api"), { recursive: true });
    fs.mkdirSync(path.join(webDir, "public", "browser"), { recursive: true });
    fs.mkdirSync(path.join(webDir, "public", "capital"), { recursive: true });
    fs.mkdirSync(path.join(webDir, "public", ".well-known"), { recursive: true });

    fs.copyFileSync(
      path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"),
      path.join(osDir, "deployments", "robinhood-mainnet-4663-active.json")
    );
    fs.writeFileSync(path.join(osDir, "tests", "a.test.mjs"), 'test("a", () => {});\ntest("b", () => {});\n');
    fs.writeFileSync(path.join(browserDir, "tests", "b.test.mjs"), 'test("x", () => {});\ntest("y", () => {});\ntest("z", () => {});\n');
    fs.writeFileSync(
      path.join(webDir, "api", "capital-mcp.mjs"),
      'const tools = [{ name: "capital_one" }, { name: "browser_two" }];\nasync function getNetworkState() {}\n'
    );
    fs.writeFileSync(
      path.join(webDir, "api", "_contracts.mjs"),
      'export const OS_TEST_SUITE = "43/43 Pass";\nexport const BROWSER_TEST_SUITE = "51/51 Pass";\n'
    );
    fs.writeFileSync(path.join(webDir, "public", "index.html"), "<span>45/45 OS Tests</span><span>39/39 Browser Tests</span>");
    fs.writeFileSync(path.join(webDir, "public", "llms.txt"), "24/24 contracts\n");
    fs.writeFileSync(path.join(webDir, "public", "capital", "llms.txt"), "24/24 contracts and 26 tools\n");
    fs.writeFileSync(path.join(webDir, "public", "browser", "manifest.json"), '{"osTestSuite":"45/45 Pass","browserTestSuite":"51/51 Pass"}');
    fs.writeFileSync(path.join(webDir, "public", "browser", "llms.txt"), "OS Test Suite: 45/45 Pass, Browser Test Suite: 51/51 Pass, 26 tools\n");
    fs.writeFileSync(path.join(webDir, "public", ".well-known", "agent-card.json"), '{"osTestSuite":"45/45 Pass"}');

    const before = verifyAllSurfaces({ osRoot: osDir, webRoot: webDir, browserRoot: browserDir });
    assert.equal(before.ok, false);
    assert.ok(before.countViolations.length >= 6);

    const syncRes = syncAll({ osRoot: osDir, webRoot: webDir, browserRoot: browserDir });
    assert.equal(syncRes.osTestCount, 2);
    assert.equal(syncRes.browserTestCount, 3);
    assert.equal(syncRes.mcpToolCount, 2);

    const after = verifyAllSurfaces({ osRoot: osDir, webRoot: webDir, browserRoot: browserDir });
    assert.equal(after.ok, true, JSON.stringify(after.countViolations));
    assert.equal(after.addressViolations.length, 0);
    assert.equal(after.countViolations.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
