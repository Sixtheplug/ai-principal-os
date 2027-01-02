import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Interface, id } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");
const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
const addr = (name) => active.contracts[name].address;
const revoked = active.revokedOrDeprecatedAddressesDoNotUse.map((r) => String(r?.address || r).toLowerCase());
const P1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
const P2 = "0xE253C76116fdc48DC49c7D84aA9B9dD3dE5B06ba";
const P3 = "0x21a1c841CC0E7dA4dB82b8d5B18eE740ec5B04BD";
const H = "0x" + "ab".repeat(32);

const abi = new Interface([
  "function castVote(uint256,bool)",
  "function settleEscrow(uint256)",
  "function submitDeliverable(uint256,bytes32,string)",
  "function settleX402Payment(address,uint256,bytes32)",
  "function createEscrow(uint256,uint256,bytes32,uint64,uint256)",
]);
const load = (root, rel) => import(pathToFileURL(path.join(root, rel)).href);

async function invoke(handler, req) {
  let body;
  let status = 200;
  const res = {
    setHeader() {},
    status(s) { status = s; return res; },
    json(p) { body = p; return res; },
    end(p) { body = p; return res; },
  };
  await handler(req, res);
  return { status, body };
}

async function mcp(args) {
  const { default: handler } = await load(WEB_ROOT, "api/capital-mcp.mjs");
  const { body } = await invoke(handler, {
    method: "POST", url: "/capital/mcp", headers: { "content-type": "application/json" }, query: {},
    body: { jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "capital_build_phase3_tx", arguments: args } },
  });
  const r = body.result;
  return r.isError ? { isError: true, text: r.content[0].text } : { isError: false, out: r.structuredContent || JSON.parse(r.content[0].text) };
}

const planArgs = {
  action: "subcontract_plan", parentId: "BOUNTY-DRV-001", parentRewardUsdg6: "15000000", leadPrincipal: P1,
  subTasks: [
    { address: P2, agentId: 2, payoutUsdg6: "4000000", rail: "x402", specHash: H },
    { address: P3, agentId: 3, payoutUsdg6: "6000000", rail: "escrow_v2", specHash: H },
  ],
};

test("ORDER-0070: live auditor probes capital markets, telemetry and MCP builders", () => {
  const src = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  for (const token of [
    "/capital/v1/capital-markets", "capitalMarketsAndUnderwriting", "arbitrator_vote", "subcontract_plan",
    "order0070_capital_markets_surface", "order0070_capital_markets_telemetry",
    "order0070_285_arbitrator_vote", "order0070_285_arbitrator_vote_fail_closed",
    "order0070_284_subcontract_plan", "order0070_284_subcontract_plan_fail_closed",
  ]) assert.ok(src.includes(token), `missing ${token}`);
  assert.equal(active.version, "3.2.0");
  assert.equal(Object.keys(active.contracts).length, 26);
  assert.ok(new Set(revoked).size >= 109);
  assert.equal((active.contracts.PrincipalCreditBus || active.stagedOffchainPendingLiveDemand.PrincipalCreditBus).address, "0x2E69645C6f871d2e5C306fB76523F2FD4A46E52E");
});

test("ORDER-0070: browser rails use only Node built-ins and emit ABI-exact calldata", async (t) => {
  if (!fs.existsSync(BROWSER_ROOT)) return t.skip("standalone checkout without ../ai-principal-browser");
  for (const rel of [
    "src/rails/capital-rails-common.mjs", "src/rails/artifact-dvp-client.mjs", "src/rails/capital-markets-client.mjs",
    "src/browser/supply-chain-orchestrator.mjs", "src/browser/juror-auditor-workbench.mjs",
  ]) {
    const src = fs.readFileSync(path.join(BROWSER_ROOT, rel), "utf8");
    for (const [, spec] of src.matchAll(/from\s+"([^"]+)"/g)) assert.ok(spec.startsWith("node:") || spec.startsWith("."), `${rel} imports ${spec}`);
  }
  for (const name of ["artifact-dvp-client", "capital-markets-client", "supply-chain-orchestrator", "juror-auditor-workbench"]) {
    assert.ok(fs.existsSync(path.join(BROWSER_ROOT, "tests", `${name}.test.mjs`)));
  }
  const common = await load(BROWSER_ROOT, "src/rails/capital-rails-common.mjs");
  const rail = common.loadRailConfig();
  assert.deepEqual([...rail.denylist].sort(), [...new Set(revoked)].sort());
  assert.equal(rail.contracts.escrowArbitrator, addr("EscrowArbitrator"));
  assert.equal(rail.contracts.principalCreditBus, addr("PrincipalCreditBus"));
  assert.equal(rail.contracts.usdg.toLowerCase(), String(active.externalAnchors.usdg?.address || active.externalAnchors.usdg).toLowerCase());

  const wb = await load(BROWSER_ROOT, "src/browser/juror-auditor-workbench.mjs");
  assert.equal(wb.buildArbitratorVote({ disputeId: 5, awardWorker: false, juror: P1 }).unsignedTx.data, abi.encodeFunctionData("castVote", [5, false]));

  const sc = await load(BROWSER_ROOT, "src/browser/supply-chain-orchestrator.mjs");
  const plan = sc.decomposeBounty({
    parent: { jobId: "JOB-001", rewardUsdg6: "15000000" }, leadPrincipal: P1,
    subcontractors: [{ role: "scout", address: P2, agentId: 2, payoutUsdg6: 4_000_000 }, { role: "verifier", address: P3, agentId: 3, payoutUsdg6: 6_000_000 }],
  });
  const [scout, verifier] = plan.subTasks;
  assert.equal(scout.unsignedTx.data, abi.encodeFunctionData("settleX402Payment", [P2, 4_000_000, scout.specHash]));
  assert.equal(verifier.unsignedTx.data, abi.encodeFunctionData("createEscrow", [3, 6_000_000, verifier.specHash, 3600, 0]));

  const dvp = await load(BROWSER_ROOT, "src/rails/artifact-dvp-client.mjs");
  const env = dvp.packageAndEncryptArtifact(Buffer.from("artifact"), crypto.generateKeyPairSync("x25519").publicKey);
  const quote = "0x0102";
  const out = dvp.verifyAndSettleArtifactOrder({
    orderId: 9, encryptedCid: env.encryptedCid, artifactHash: env.artifactHash, escrowTarget: addr("SubAgentEscrowDriverV2"),
    teeQuote: { mrtd: H, quote, quoteDigest: common.sha256Hex(Buffer.from([1, 2])), issuedAt: Math.floor(Date.now() / 1000) - 1,
      binding: dvp.artifactQuoteBinding({ orderId: 9, encryptedCid: env.encryptedCid, artifactHash: env.artifactHash }) },
  });
  assert.equal(out.unsignedTx.data, abi.encodeFunctionData("settleEscrow", [9]));
  assert.equal(out.submitDeliverableTx.data, abi.encodeFunctionData("submitDeliverable", [9, env.artifactHash, env.encryptedCid]));

  const cmSrc = fs.readFileSync(path.join(BROWSER_ROOT, "src/rails/capital-markets-client.mjs"), "utf8");
  for (const sig of ["principals(uint256)", "isAttested(uint256)", "cumulativeScore(uint256)", "feedbackCount(uint256)", "MAX_LTV_BPS()", "nextFundedRepoId()", "getFundedRepo(uint256)"]) {
    assert.ok(cmSrc.includes(id(sig).slice(0, 10)), `selector ${sig}`);
  }
});

test("ORDER-0070: web capital-markets route, telemetry and OpenAPI stay within caps", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  assert.ok(vercel.rewrites.some((r) => r.source === "/capital/v1/capital-markets" && r.destination === "/api/intel?route=capital_markets"));
  const fns = fs.readdirSync(path.join(WEB_ROOT, "api")).filter((f) => f.endsWith(".mjs") && !f.startsWith("_"));
  assert.ok(fns.length <= 11);

  const { default: intel } = await load(WEB_ROOT, "api/intel.mjs");
  const { status, body } = await invoke(intel, { method: "GET", query: { route: "capital_markets" } });
  assert.equal(status, 200);
  assert.equal(body.onchainCapitalMarketsSuiteStatus, "LIVE_ORDER_0071");
  for (const [k, name] of Object.entries({
    principalCreditBus: "PrincipalCreditBus", escrowArbitrator: "EscrowArbitrator", swarmFactory: "SwarmFactory",
    subAgentEscrowDriverV2: "SubAgentEscrowDriverV2", x402SettlementProofDriver: "X402SettlementProofDriver",
  })) assert.equal(body[k], addr(name));
  assert.equal(body.revenueSplitter, null);
  assert.equal((await invoke(intel, { method: "POST", query: { route: "capital_markets" } })).status, 405);

  const cm = await load(WEB_ROOT, "api/_capital-markets.mjs");
  const cmSrc = fs.readFileSync(path.join(WEB_ROOT, "api/_capital-markets.mjs"), "utf8");
  for (const sig of ["balanceOf(address)", "nextFundedRepoId()", "totalFeesRemittedUsdg()", "MAX_LTV_BPS()", "minJurorStake()", "slashBps()", "minQuorum()", "votingDuration()", "totalSwarms()", "streamCount()", "nextEscrowId()"]) {
    assert.ok(cmSrc.includes(id(sig).slice(0, 10)), `selector ${sig}`);
  }
  const down = await cm.readCapitalMarketsTelemetry(async () => { throw new Error("down"); });
  assert.equal(down.fabricated, false);
  assert.equal(down.liveReadsAvailable, false);
  assert.equal(down.credit.usdgBalance, null);
  assert.equal(down.underwriting.premiumRevenueUsdg6, null);
  const up = await cm.readCapitalMarketsTelemetry(async () => "0x" + "1".padStart(64, "0"));
  assert.equal(up.liveReadsAvailable, true);
  assert.equal(up.credit.fundedReposOpened, "0");
  assert.ok(fs.readFileSync(path.join(WEB_ROOT, "api/browser-telemetry.mjs"), "utf8").includes("capitalMarketsAndUnderwriting"));

  const [a, b] = ["public/openapi.json", "public/capital/v1/openapi.json"].map((f) => JSON.parse(fs.readFileSync(path.join(WEB_ROOT, f), "utf8")));
  for (const p of ["/capital/v1/capital-markets", "/api/browser-telemetry"]) assert.deepEqual(a.paths[p], b.paths[p]);
  const schema = a.paths["/api/browser-telemetry"].get.responses["200"].content["application/json"].schema;
  assert.ok(schema.required.includes("capitalMarketsAndUnderwriting"));
  for (const k of schema.properties.capitalMarketsAndUnderwriting.required) assert.ok(k in up, k);
  for (const k of a.paths["/capital/v1/capital-markets"].get.responses["200"].content["application/json"].schema.required) assert.ok(k in body, k);
});

test("ORDER-0070: capital_build_phase3_tx capital-markets actions are ABI-exact and fail closed", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const src = fs.readFileSync(path.join(WEB_ROOT, "api/capital-mcp.mjs"), "utf8");
  const tools = [...src.slice(0, src.indexOf("async function getNetworkState")).matchAll(/name:\s*"((?:capital_|browser_|civilization_)[a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(tools).size, 28);
  const { loadRevokedSet } = await load(WEB_ROOT, "api/_capital-markets.mjs");
  assert.deepEqual([...(await loadRevokedSet())].sort(), [...new Set(revoked)].sort());

  const vote = (await mcp({ action: "arbitrator_vote", disputeId: 4, awardWorker: true })).out;
  assert.equal(vote.to, addr("EscrowArbitrator"));
  assert.equal(vote.data, abi.encodeFunctionData("castVote", [4, true]));
  assert.equal((await mcp({ action: "arbitrator_vote", disputeId: 4, vote: "employer" })).out.data, abi.encodeFunctionData("castVote", [4, false]));
  assert.match((await mcp({ action: "arbitrator_vote", disputeId: 0, awardWorker: true })).text, /INVALID_DISPUTE_ID/);
  assert.match((await mcp({ action: "arbitrator_vote", disputeId: 1, vote: "x" })).text, /INVALID_VOTE/);
  assert.match((await mcp({ action: "arbitrator_vote", disputeId: 1 })).text, /INVALID_VOTE/);
  assert.match((await mcp({ action: "arbitrator_vote", disputeId: 1, awardWorker: true, juror: revoked[0] })).text, /REVOKED_TARGET/);

  const plan = (await mcp(planArgs)).out;
  assert.equal(plan.unsignedOnly, true);
  assert.equal(plan.plan.netMarginUsdg6, "4550000");
  assert.equal(plan.transactions[0].data, abi.encodeFunctionData("settleX402Payment", [P2, 4_000_000, H]));
  assert.equal(plan.transactions[1].data, abi.encodeFunctionData("createEscrow", [3, 6_000_000, H, 3600, 0]));
  assert.deepEqual(plan.preflight.requiredApprovals.map((x) => [x.spender, x.amount]), [
    [addr("X402SettlementProofDriver"), "4000000"], [addr("SubAgentEscrowDriverV2"), "6000000"],
  ]);
  assert.match((await mcp({ ...planArgs, parentRewardUsdg6: "10000000" })).text, /NON_POSITIVE_NET_MARGIN/);
  assert.match((await mcp({ ...planArgs, leadPrincipal: revoked[1] })).text, /REVOKED_TARGET/);
  assert.match((await mcp({ ...planArgs, subTasks: [{ ...planArgs.subTasks[0], address: revoked[2] }] })).text, /REVOKED_TARGET/);

  const dvpArgs = { action: "artifact_dvp_settle", orderId: 3, artifactHash: H, teeQuote: H };
  const dvp = (await mcp(dvpArgs)).out;
  assert.equal(dvp.to, addr("SubAgentEscrowDriverV2"));
  assert.equal(dvp.data, abi.encodeFunctionData("settleEscrow", [3]));
  assert.match((await mcp({ ...dvpArgs, artifactHash: "0x12" })).text, /INVALID_ARTIFACT_HASH/);
  assert.match((await mcp({ ...dvpArgs, teeQuote: "" })).text, /INVALID_TEE_QUOTE/);
  assert.match((await mcp({ ...dvpArgs, teeQuote: { quoteDigest: H, quote: "0x01" } })).text, /INVALID_TEE_QUOTE/);
  assert.match((await mcp({ ...dvpArgs, escrowTarget: revoked[3] })).text, /REVOKED_TARGET/);
});
