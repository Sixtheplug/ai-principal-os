import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");

const stripSec6 = (s) => String(s || "").replace(/## 6\.[\s\S]*?(?=\n## )/, "\n[SECTION_6_DENYLIST_STRIPPED]\n");

test("ORDER-0084 (#502, #503): AGENT_BRIEFING.md has zero revoked addresses outside Section 6, INV-14 cites active ReputationRegistry, and active.json escrowDriver is zero", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedSet = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
      String(typeof x === "string" ? x : x?.address || "").toLowerCase()
    )
  );
  const rep = active.contracts.ERC8004ReputationRegistry || active.stagedOffchainPendingLiveDemand.ERC8004ReputationRegistry;
  assert.equal(rep.escrowDriver, "0x0000000000000000000000000000000000000000");
  assert.equal(rep.escrowDriverV2.toLowerCase(), active.contracts.SubAgentEscrowDriverV2.address.toLowerCase());
  assert.equal(rep.x402ProofDriver.toLowerCase(), active.contracts.X402SettlementProofDriver.address.toLowerCase());

  const agentBrief = fs.readFileSync(path.join(OS_ROOT, "AGENT_BRIEFING.md"), "utf8");
  const nonSec6 = stripSec6(agentBrief);
  for (const m of nonSec6.matchAll(/0x[0-9a-fA-F]{40}/g)) {
    assert.ok(!revokedSet.has(m[0].toLowerCase()), `Revoked address ${m[0]} found outside Section 6 of AGENT_BRIEFING.md`);
  }
  assert.ok(!nonSec6.includes("0xD00442CB"), "Stale 0xD00442CB must not appear in INV-14");
  assert.ok(nonSec6.includes(`INV-14\` | \`/api/browser-telemetry\` \`verifiedAnchors\` (\`20 anchors\`) includes \`ERC8004ReputationRegistry\` (\`${rep.address}\`)`));
});

test("ORDER-0084 (web #503): public/capital/briefing.md has zero revoked addresses outside Section 6 and INV-14 cites active ReputationRegistry", (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedSet = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
      String(typeof x === "string" ? x : x?.address || "").toLowerCase()
    )
  );
  const repAddr = (active.contracts.ERC8004ReputationRegistry || active.stagedOffchainPendingLiveDemand.ERC8004ReputationRegistry).address;
  const webBrief = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "briefing.md"), "utf8");
  const nonSec6 = stripSec6(webBrief);
  for (const m of nonSec6.matchAll(/0x[0-9a-fA-F]{40}/g)) {
    assert.ok(!revokedSet.has(m[0].toLowerCase()), `Revoked address ${m[0]} found outside Section 6 of public/capital/briefing.md`);
  }
  assert.ok(!nonSec6.includes("0xD00442CB"), "Stale 0xD00442CB must not appear in INV-14");
  assert.ok(nonSec6.includes(`INV-14\` | \`/api/browser-telemetry\` \`verifiedAnchors\` (\`20 anchors\`) includes \`ERC8004ReputationRegistry\` (\`${repAddr}\`)`));
});
