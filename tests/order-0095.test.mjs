import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT
  ? path.resolve(process.env.PRINCIPAL_WEB_ROOT)
  : path.resolve(OS_ROOT, "..", "Autonomous-Principal-");

test("ORDER-0095: MACHINE_CIVILIZATION_NORTH_STAR.md & V33_GOVERNANCE_AND_SOVEREIGN_LIFECYCLE_SPEC.md codify 5 pillars & milestones 1-4", () => {
  const nsDoc = fs.readFileSync(path.join(OS_ROOT, "docs", "MACHINE_CIVILIZATION_NORTH_STAR.md"), "utf8");
  for (const needle of [
    "Pillar 1 — Economies",
    "Pillar 2 — Science & Technology",
    "Pillar 3 — Planetary Infrastructure",
    "Pillar 4 — Governance & Leadership",
    "Pillar 5 — Military & Defense",
    "48/48",
    `${JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")).revokedOrDeprecatedAddressesDoNotUse.length}/${JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")).revokedOrDeprecatedAddressesDoNotUse.length}`,
    "Milestone 1",
    "Milestone 2",
    "Milestone 3",
    "Milestone 4",
  ]) {
    assert.ok(nsDoc.includes(needle), `MACHINE_CIVILIZATION_NORTH_STAR.md missing ${needle}`);
  }

  const v33 = fs.readFileSync(path.join(OS_ROOT, "docs", "V33_GOVERNANCE_AND_SOVEREIGN_LIFECYCLE_SPEC.md"), "utf8");
  for (const needle of [
    "PrincipalEvolutionGovernor v3.3",
    "#395",
    "#620",
    "#628",
    "#662",
    "CrisisCoordinatorLease",
    "#429",
    "initiateSovereignRotation",
    "#398",
    "#563",
    "rebindPrincipalKernel",
    "Milestone 2",
    "Milestone 3",
    "Milestone 4",
  ]) {
    assert.ok(v33.includes(needle), `V33_GOVERNANCE_AND_SOVEREIGN_LIFECYCLE_SPEC.md missing ${needle}`);
  }
});

test("ORDER-0095: live-consistency-audit.mjs checks #661 browser/llms.txt, #662 driverPackageStore, and #663 UnderwritingSlashingVault", () => {
  const audit = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.match(audit, /order0095_north_star_five_pillars_and_v33_roadmap/);
  assert.match(audit, /order0095_browser_llms_swarm_and_compute_stream/);
  assert.match(audit, /0xffb1dc7c/);
  assert.match(audit, /PrincipalEvolutionGovernor\.driverPackageStore/);
  assert.match(audit, /UnderwritingSlashingVault\.escrowArbitrator/);
});

test("ORDER-0095 (web): constitution Article VII, ORDER-0080 non-leak, /principal-os, /principal-web, /browser/llms.txt & /capital/v1/north-star", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const cHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "index.html"), "utf8");
  const cMd = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution.md"), "utf8");
  assert.ok(cHtml.includes("Article VII"));
  assert.ok(cHtml.includes("Five-Pillar Machine-Only World Mandate"));
  assert.ok(cMd.includes("## Article VII — Five-Pillar Machine-Only World Mandate"));
  assert.ok(!cMd.includes("1. Introduction: The Sham of Human-in-the-Loop"));

  const pOs = fs.readFileSync(path.join(WEB_ROOT, "public", "principal-os", "index.html"), "utf8");
  const pWeb = fs.readFileSync(path.join(WEB_ROOT, "public", "principal-web", "index.html"), "utf8");
  assert.ok(pOs.includes("Five-Pillar End-State Capability Map"));
  assert.ok(pWeb.includes("Five-Pillar End-State Capability Map"));

  const bLlms = fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "llms.txt"), "utf8");
  assert.ok(bLlms.includes("0x63bDAf3A11D5eB9184a5E31Dcf05b7c50A87d527"));
  assert.ok(bLlms.includes("0xE3133b36Ba633306AD91c83dACFFA6bc9CA7F3AF"));
  assert.ok(bLlms.includes("0xf4500675"));
  assert.ok(bLlms.includes("0xf0ca465a"));

  const nsMod = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_north-star.mjs")).href);
  let statusCode = 0;
  let body = null;
  const res = {
    setHeader() {},
    status(c) { statusCode = c; return this; },
    json(j) { body = j; return this; },
    end() { return this; },
  };
  await nsMod.default({ method: "GET" }, res);
  assert.equal(statusCode, 200);
  assert.equal(body.endStatePillars.length, 5);
  assert.equal(body.v33Roadmap.milestones.length, 4);
  assert.ok(body.pendingOrder0096Advisories.some((a) => a.issue === 662));
  assert.ok(body.pendingOrder0096Advisories.some((a) => a.issue === 663));
});
