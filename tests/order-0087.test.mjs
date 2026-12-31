import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "_research-sandbox.mjs"));

test("ORDER-0087 (#557): /capital/v1/research-sandbox reports LIVE_ORDER_0086 and zero denylisted addresses", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedSet = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || [])
      .map((e) => (typeof e === "string" ? e : e?.address || "").toLowerCase())
      .filter(Boolean)
  );
  assert.ok(revokedSet.size >= 126);

  const { default: handler } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_research-sandbox.mjs")).href);
  let body = null;
  const res = {
    setHeader() {},
    status() { return this; },
    json(d) { body = d; return this; },
    end() { return this; },
  };
  await handler({ method: "GET" }, res);
  assert.equal(body.onchainRegistryStatus, "LIVE_ORDER_0086");
  assert.equal(body.researchSandboxRegistry, active.contracts.ResearchSandboxRegistry.address);
  for (const m of String(body.depositWarning || "").matchAll(/0x[0-9a-fA-F]{40}/g)) {
    assert.equal(revokedSet.has(m[0].toLowerCase()), false, `denylisted address leaked in depositWarning: ${m[0]}`);
  }
  assert.ok(String(body.depositWarning || "").includes(active.contracts.ResearchSandboxRegistry.address));
});

test("ORDER-0087 (#557, #558): live-consistency-audit has JSON denylist firewall and OS tests pin active state dynamically", () => {
  const audit = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.ok(audit.includes("order0087_live_api_json_denylist_firewall"));
  for (const ep of [
    "/capital/v1/research-sandbox",
    "/capital/v1/north-star",
    "/capital/v1/capital-markets",
    "/capital/v1/substrate.json",
    "/capital/v1/discovery-proof.json",
  ]) {
    assert.ok(audit.includes(ep), `audit missing JSON firewall endpoint ${ep}`);
  }

  const t67 = fs.readFileSync(path.join(OS_ROOT, "tests", "order-0067-commitment-and-gate.test.mjs"), "utf8");
  const t69 = fs.readFileSync(path.join(OS_ROOT, "tests", "order-0069-cutover.test.mjs"), "utf8");
  assert.equal(t67.includes("0xB11a5a6d82C0A8898AB9BEAB1f7Bc4BaFBa62288"), false);
  assert.equal(t69.includes("registryBytes === 8331"), false);
  assert.equal(t69.includes("LIVE_ORDER_0075"), false);
});
