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
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT
  ? path.resolve(process.env.PRINCIPAL_BROWSER_ROOT)
  : path.resolve(OS_ROOT, "..", "ai-principal-browser");

test("ORDER-0085 (#505): public/capital/briefing.md and AGENT_BRIEFING.md match active.json deployedBytes for all active contract rows", (t) => {
  const active = JSON.parse(
    fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
  );
  const addrToInfo = new Map(
    Object.entries(active.contracts || {}).map(([name, info]) => [
      String(info?.address || "").toLowerCase(),
      { name, deployedBytes: info?.deployedBytes },
    ])
  );
  const extractRows = (md) => {
    const out = [];
    for (const line of String(md || "").split("\n")) {
      const addrM = line.match(/0x[0-9a-fA-F]{40}/);
      const bytesM = line.match(/\|\s*`?(\d+)\s+B`?\s*\|/);
      if (!addrM || !bytesM) continue;
      const info = addrToInfo.get(addrM[0].toLowerCase());
      if (info) out.push({ ...info, docBytes: Number(bytesM[1]) });
    }
    return out;
  };

  const agentBrief = fs.readFileSync(path.join(OS_ROOT, "AGENT_BRIEFING.md"), "utf8");
  const agentRows = extractRows(agentBrief);
  assert.ok(agentRows.length >= 20, `expected >= 20 byte rows in AGENT_BRIEFING.md, got ${agentRows.length}`);
  for (const r of agentRows) {
    if (r.deployedBytes) {
      assert.equal(r.docBytes, r.deployedBytes, `AGENT_BRIEFING.md ${r.name} bytes mismatch`);
    }
  }

  const pubBriefPath = path.join(WEB_ROOT, "public", "capital", "briefing.md");
  if (!fs.existsSync(pubBriefPath)) {
    t.skip("standalone mode: WEB_ROOT not present");
    return;
  }
  const pubBrief = fs.readFileSync(pubBriefPath, "utf8");
  const pubRows = extractRows(pubBrief);
  assert.ok(pubRows.length >= 20, `expected >= 20 byte rows in public/capital/briefing.md, got ${pubRows.length}`);
  for (const r of pubRows) {
    if (r.deployedBytes) {
      assert.equal(r.docBytes, r.deployedBytes, `public/capital/briefing.md ${r.name} bytes mismatch`);
    }
  }
  assert.match(pubBrief, /ResearchSandboxRegistry`\s*\|\s*`0x8d48bC8084f419E2a9dA6071c05b62508Fa2dd67`\s*\|\s*9625 B/);
});

test("ORDER-0085 (#536): proof-checker-worker fails closed to UNVERIFIED when verifierRunner is omitted", async (t) => {
  const checkerPath = path.join(BROWSER_ROOT, "src", "security", "proof-checker-worker.mjs");
  if (!fs.existsSync(checkerPath) || !fs.existsSync(WEB_ROOT)) {
    t.skip("standalone mode: BROWSER_ROOT/WEB_ROOT not present");
    return;
  }
  const { verifyProofBundle, gateExtensionPromotion } = await import(pathToFileURL(checkerPath).href);
  const unverified = await verifyProofBundle({
    artifactSource: "contract Demo { uint256 x = 1; }",
    specAssertions: ["x == 1"],
    leanOutput: "theorem ok : True := trivial",
  });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.verifierStatus, "UNVERIFIED");
  assert.equal(unverified.code, "VERIFIER_NOT_CONFIGURED");
  assert.throws(() => gateExtensionPromotion({ proofBundle: unverified }), /UNVERIFIED_PROOF_BUNDLE/);

  const proved = await verifyProofBundle({
    artifactSource: "contract Demo { uint256 x = 1; }",
    specAssertions: ["x == 1"],
    leanOutput: "theorem ok : True := trivial",
    verifierRunner: async () => ({ verified: true }),
  });
  assert.equal(proved.ok, true);
  assert.equal(proved.verifierStatus, "PROVED");
  assert.equal(gateExtensionPromotion({ proofBundle: proved }).promoted, true);
});

test("ORDER-0085: capital-markets and north-star handlers expose ORDER-0086 securityAdvisory and audit script has pointer scanner", async (t) => {
  const auditSrc = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.match(auditSrc, /order0085_onchain_pointer_scanner/);
  assert.match(auditSrc, /order0085_security_advisory_endpoints/);
  assert.match(auditSrc, /extractBriefingByteRows/);

  const cmPath = path.join(WEB_ROOT, "api", "_capital-markets.mjs");
  const nsPath = path.join(WEB_ROOT, "api", "_north-star.mjs");
  if (!fs.existsSync(cmPath) || !fs.existsSync(nsPath)) {
    t.skip("standalone mode: WEB_ROOT not present");
    return;
  }
  const { default: cmHandler } = await import(pathToFileURL(cmPath).href);
  const { default: nsHandler } = await import(pathToFileURL(nsPath).href);

  const mockCall = async (fn) => {
    let payload = null;
    const res = {
      setHeader() {},
      status() { return this; },
      json(d) { payload = d; return this; },
      end() { return this; },
    };
    await fn({ method: "GET", query: {} }, res);
    return payload;
  };

  const cm = await mockCall(cmHandler);
  const ns = await mockCall(nsHandler);
  for (const body of [cm, ns]) {
    assert.equal(body?.securityAdvisory?.status, "ORDER_0098_LIVE_PENDING_ORDER_0100_UNIFICATION");
    assert.equal(body?.securityAdvisory?.liveStateExposure, "ROSTER_AND_POINTER_UNIFICATION_PENDING");
    assert.equal(body?.securityAdvisory?.revokedPointerCutovers?.length, 0);
  }
});
