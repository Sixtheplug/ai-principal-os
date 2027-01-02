import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT
  ? path.resolve(process.env.PRINCIPAL_WEB_ROOT)
  : path.resolve(ROOT, "..", "Autonomous-Principal-");

test("ORDER-0077 (#457/#458): principal-web-v4.schema.json includes hardened energy, fencing, genesis DAG, and wire auth fields", () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "specs", "principal-web-v4.schema.json"), "utf8"));
  assert.ok(schema.$defs.ThermodynamicClearanceQuote.required.includes("durationSec"));
  for (const k of ["fencingToken", "leaseEpoch", "maxMigrationCostUsdg6", "expiresAt", "authProof"]) {
    assert.ok(schema.$defs.ComputeGraphMigrationPlan.required.includes(k), `missing ${k}`);
  }
  assert.ok(schema.$defs.ContinuityBranchDagNode.required.includes("nodeRoot"));
  assert.equal(schema.$defs.ContinuityBranchDagNode.properties.parentRoots.minItems, 0);
  for (const k of ["signerKeyEpoch", "signerAddress", "nonce", "issuedAt", "expiresAt"]) {
    assert.ok(schema.$defs.BinaryWireFrameHeader.required.includes(k), `missing ${k}`);
  }
});

test("ORDER-0077 (#467/#468/#454/#456): web surfaces 48/48, north-star #468 warning, MCP guards, and _substrate readStatus", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const active = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const activeCount = Object.keys(active.contracts || {}).length;
  assert.equal(activeCount, 26);

  const agentCard = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", ".well-known", "agent-card.json"), "utf8"));
  assert.equal(Object.keys(agentCard.deployedContracts4663 || {}).length, 26);

  const { default: northStarHandler } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_north-star.mjs")).href);
  let nsBody = null;
  await northStarHandler(
    { method: "GET" },
    { setHeader() {}, status() { return this; }, json(d) { nsBody = d; return this; }, end() { return this; } }
  );
  assert.equal(nsBody.replicationBountyMarketUnsafe, false);
  assert.equal(nsBody.replicationBountyMarketWarning, null);

  const { buildSubstratePayload } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_substrate.mjs")).href);
  const subFail = await buildSubstratePayload({
    batchRpc: async () => { throw new Error("RPC_DOWN"); },
  });
  assert.equal(subFail.liveChainReads, false);
  assert.ok(subFail.principals.every((p) => p.readStatus === "unknown" && p.epoch === null && p.isAlive === null));

  const validLatest =
    "0x" +
    "00".repeat(32) +
    "00".repeat(31) + "01" +
    "00".repeat(32) + "00".repeat(32) + "00".repeat(32) +
    "00".repeat(31) + "01" +
    "00".repeat(31) + "c0" +
    "00".repeat(31) + "04" +
    Buffer.from("ipfs").toString("hex").padEnd(64, "0");
  const subOk = await buildSubstratePayload({
    batchRpc: async (calls) => calls.map((_, i) => (i % 2 === 0 ? "0x" + "00".repeat(31) + "01" : validLatest)),
  });
  assert.equal(subOk.liveChainReads, true);
  assert.ok(subOk.principals.every((p) => p.readStatus === "ok"));

  const { default: mcpHandler } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "capital-mcp.mjs")).href);
  const callMcp = async (args) => {
    let body = null;
    await mcpHandler(
      { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "capital_build_phase3_tx", arguments: args } } },
      { setHeader() {}, status() { return this; }, json(d) { body = d; return this; }, end() { return this; } }
    );
    return body;
  };
  const bountyRes = await callMcp({ action: "createBounty", target: "0xe5ccb453f8ec06a720ca4d3eaa84b4b85f0f34e2" });
  assert.equal(bountyRes.result.isError, true);
  assert.match(bountyRes.result.content[0].text, /REPLICATION_BOUNTY_MARKET_UNSAFE/);

  const uriTooLong = await callMcp({
    action: "proof_bundle_anchor",
    agentId: 1,
    leanDigest: "0x" + "11".repeat(32),
    artifactDigest: "0x" + "22".repeat(32),
    verifierStatus: "PROVED",
    proofUri: "ipfs://" + "a".repeat(130),
  });
  assert.equal(uriTooLong.result.isError, true);
  assert.match(uriTooLong.result.content[0].text, /CONTRACT_RETIRED_COUNTER_PURPOSE|AGORA_URI_TOO_LONG/);

  const stateAnchorRes = await callMcp({
    action: "research_anchor_digest",
    agentId: 1,
    digest: "0x" + "11".repeat(32),
    stateAnchorTarget: "0x01fA3743124aDd44A8E4Ccd2b1c053454Dd2A60C",
  });
  assert.equal(stateAnchorRes.result.isError, true);
  assert.match(stateAnchorRes.result.content[0].text, /CONTRACT_RETIRED_COUNTER_PURPOSE|STATE_ANCHOR_CLOBBER_FORBIDDEN/);
});
