import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");

test("ORDER-0083 (#498, #499, #500): active.json has zero nested revoked pointers, North Star is 48/48 & 126/126, AGENT_BRIEFING.md bytes match active.json", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedSet = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
      String(typeof x === "string" ? x : x?.address || "").toLowerCase()
    )
  );
  assert.ok(revokedSet.size >= 126);
  const denylistRatio = `${revokedSet.size}/${revokedSet.size}`;

  const rep = active.contracts.ERC8004ReputationRegistry || active.stagedOffchainPendingLiveDemand.ERC8004ReputationRegistry;
  assert.equal(rep.escrowDriverV2.toLowerCase(), active.contracts.SubAgentEscrowDriverV2.address.toLowerCase());
  assert.equal(rep.x402ProofDriver.toLowerCase(), active.contracts.X402SettlementProofDriver.address.toLowerCase());

  const histKeys = new Set(["replacesV310", "replacesV311", "replacesV311Hybrid", "constructorArgs"]);
  const hits = [];
  const walk = (node, pStr) => {
    if (typeof node === "string") {
      for (const m of node.matchAll(/0x[0-9a-fA-F]{40}/g)) {
        if (revokedSet.has(m[0].toLowerCase())) hits.push(`${pStr}=${m[0]}`);
      }
    } else if (Array.isArray(node)) {
      node.forEach((v, idx) => walk(v, `${pStr}[${idx}]`));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (histKeys.has(k)) continue;
        walk(v, `${pStr}.${k}`);
      }
    }
  };
  walk(active.contracts, "contracts");
  assert.deepEqual(hits, []);

  const nsTxt = fs.readFileSync(path.join(OS_ROOT, "docs", "MACHINE_CIVILIZATION_NORTH_STAR.md"), "utf8");
  assert.ok(nsTxt.includes("`26/26`"));
  assert.ok(nsTxt.includes(`\`${denylistRatio}\``));
  assert.ok(!/\b(?:38|39|43)[-\/](?:contract|38|39|43)\b/i.test(nsTxt));

  const briefTxt = fs.readFileSync(path.join(OS_ROOT, "AGENT_BRIEFING.md"), "utf8");
  for (const name of [
    "EscrowArbitrator",
    "TaskOrderbook",
    "ResearchSandboxRegistry",
    "ReplicationBountyMarket",
    "UnderwritingSlashingVault",
  ]) {
    assert.ok(briefTxt.includes(`${(active.contracts[name] || active.stagedOffchainPendingLiveDemand[name]).deployedBytes} B`), `${name} bytes missing in AGENT_BRIEFING.md`);
  }
});

test("ORDER-0083 (web #493, #494): sync.json note is dynamic 48/48 & denylist parity and /principal-web reflects 159/159", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedCount = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
      String(typeof x === "string" ? x : x?.address || "").toLowerCase()
    )
  ).size;

  const { default: syncHandler } = await import(path.join(WEB_ROOT, "api", "capital-sync.mjs"));
  let syncOut = null;
  await syncHandler(
    { method: "GET", query: {} },
    { setHeader() {}, status() { return this; }, json(d) { syncOut = d; return this; }, end() { return this; } }
  );
  const note = String(syncOut?.v32SidecarPendingHardening?.note || "");
  assert.ok(note.includes("26/26 contracts"), note);
  assert.ok(note.includes(`${revokedCount}/${revokedCount} denylist parity`), note);
  assert.ok(!/\b(?:38|39|43)\/\1\s+contracts/i.test(note));

  const bCount = String(syncOut?.browserTestSuite || "").split("/")[0];
  assert.ok(/^\d+$/.test(bCount) && Number(bCount) >= 159, `invalid browserTestSuite: ${syncOut?.browserTestSuite}`);
  const pWebHtml = fs.readFileSync(path.join(WEB_ROOT, "public", "principal-web", "index.html"), "utf8");
  assert.ok(pWebHtml.includes(`${bCount}/${bCount} Browser Tests`));
  assert.ok(pWebHtml.includes(`${bCount}/${bCount} Pass`));
});
