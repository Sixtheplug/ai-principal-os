import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT
  ? path.resolve(process.env.PRINCIPAL_WEB_ROOT)
  : path.resolve(OS_ROOT, "../Autonomous-Principal-");

test("ORDER-0074: live-consistency-audit.mjs covers #437, #438, #444, #447, #449", () => {
  const auditSrc = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  for (const id of [
    "order0074_substrate_json",
    "order0074_research_sandbox_437_warning",
    "order0074_mcp_cid_validation_444",
    "order0074_mcp_sandbox_437_guard",
    "order0074_mcp_compute_builders_449",
  ]) {
    assert.ok(auditSrc.includes(id), `missing ${id} in live-consistency-audit.mjs`);
  }
});

test("ORDER-0074 (web): /capital/v1/substrate.json, /capital/v1/research-sandbox #437, and MCP #438/#444/#449 work fail-closed", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  assert.ok(vercel.rewrites.some((r) => r.source === "/capital/v1/substrate.json" && r.destination === "/api/intel?route=substrate"));
  const fns = fs.readdirSync(path.join(WEB_ROOT, "api")).filter((f) => f.endsWith(".mjs") && !f.startsWith("_"));
  assert.ok(fns.length <= 11);

  const { buildSubstratePayload } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_substrate.mjs")).href);
  const sub = await buildSubstratePayload({ batchRpc: async () => ["0x01", "0x", "0x01", "0x", "0x01", "0x"] });
  assert.equal(sub.ok, true);
  assert.equal(sub.activeContractCount, 26);
  assert.match(sub.exportDigest, /^0x[0-9a-f]{64}$/);
  assert.equal(sub.principals.length, 10);

  const { default: intel } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "intel.mjs")).href);
  let rsBody = null;
  await intel(
    { method: "GET", query: { route: "research_sandbox" } },
    { setHeader() {}, status() { return this; }, json(d) { rsBody = d; return this; }, end() { return this; } }
  );
  assert.equal(rsBody.depositSandboxUnsafe, false);
  assert.equal(rsBody.withdrawSandboxSupported, true);
  assert.match(rsBody.depositWarning, /withdrawSandbox/);

  const { default: mcp } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "capital-mcp.mjs")).href);
  const callMcp = async (name, args) => {
    let out = null;
    await mcp(
      { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } },
      { setHeader() {}, status() { return this; }, json(d) { out = d; return this; }, end() { return this; } }
    );
    return out;
  };

  const badCid = await callMcp("civilization_anchor_state", {
    agentId: 1,
    stateRoot: "0x" + "11".repeat(32),
    codeHash: "0x" + "22".repeat(32),
    memoryCid: "ipfs://bafybeiprincipal1statev310",
    traceCid: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
  });
  assert.equal(badCid.result.isError, true);
  assert.match(badCid.result.content[0].text, /INVALID_CONTINUITY_CID/);

  const badSandbox = await callMcp("capital_build_phase3_tx", { action: "depositSandbox", agentId: 1 });
  assert.equal(badSandbox.result.isError, true);
  assert.match(badSandbox.result.content[0].text, /SANDBOX_DEPOSIT_UNSAFE_NO_WITHDRAW/);

  const proofTx = await callMcp("capital_build_phase3_tx", {
    action: "proof_bundle_anchor",
    agentId: 1,
    leanDigest: "0x" + "11".repeat(32),
    artifactDigest: "0x" + "22".repeat(32),
    verifierStatus: "PROVED",
    proofUri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
  });
  assert.equal(proofTx.result.isError, true);
  assert.match(proofTx.result.content[0].text, /CONTRACT_RETIRED_COUNTER_PURPOSE|INVALID_PROOF_ID|PROOF_NOT_VERIFIED_ON_CHAIN/);

  const resComp = await callMcp("capital_build_phase3_tx", {
    action: "reserve_compute",
    provider: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
    gpuHours: 5,
    depositUsdg6: "1000000",
    premiumBps: 250,
    deliveryStop: Math.floor(Date.now() / 1000) + 3600,
    nonce: 1,
    providerSig: "0x" + "11".repeat(65),
  });
  assert.equal(resComp.result.isError, undefined);
  assert.equal(resComp.result.structuredContent.selector, "0x9e46bc0d");
});
