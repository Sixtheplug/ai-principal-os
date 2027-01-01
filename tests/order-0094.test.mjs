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
const HAS_WEB = fs.existsSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"));

test("ORDER-0094 (#607, #609, #611, #619, #657): web MCP builders, x402 600s expiry, and INV-14 parity", { skip: !HAS_WEB }, async () => {
  const { INTENTIONAL_INVARIANTS } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "_contracts.mjs")).href);
  const inv14 = INTENTIONAL_INVARIANTS.find((x) => x.id === "INV-14");
  assert.ok(inv14, "INV-14 present");
  assert.match(inv14.behavior, /20\/20/);
  assert.match(inv14.behavior.toLowerCase(), /0x0850c88626e37c1ccc08d4e228cbbcf54a4a4227/);
  assert.ok(!inv14.behavior.includes("19/19"));

  const x402Src = fs.readFileSync(path.join(WEB_ROOT, "api", "x402.mjs"), "utf8");
  assert.match(x402Src, /MAX_RECEIPT_AGE_SEC = 600n/);
  assert.ok(!x402Src.includes("MAX_RECEIPT_AGE_BLOCKS"));
  assert.match(x402Src, /exact-split-97-3/);
  assert.match(x402Src, /0x4766f817/);

  const mcpHandler = (await import(pathToFileURL(path.join(WEB_ROOT, "api", "capital-mcp.mjs")).href)).default;
  const callTool = async (name, args) => {
    let status = 0;
    let body = null;
    await mcpHandler(
      { method: "POST", headers: {}, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } },
      { setHeader() {}, status(s) { status = s; return { json(b) { body = b; }, end() {} }; } }
    );
    assert.equal(status, 200);
    return JSON.parse(body.result.content[0].text);
  };

  const x402Tx = await callTool("capital_build_capital_tx", {
    action: "x402_settle_payment",
    recipient: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
    amount: "10000",
  });
  assert.equal(x402Tx.data.slice(0, 10), "0x4766f817");
  assert.equal(x402Tx.preflight.requiredApprovals.length, 1);

  const repTx = await callTool("capital_build_capital_tx", {
    action: "reputation_post_feedback",
    agentId: 2,
    reviewerAgentId: 1,
    score: 95,
    settlementProof: "0x" + "11".repeat(32),
  });
  assert.equal(repTx.data.slice(0, 10), "0x0e4603b8");

  const dispTx = await callTool("capital_build_capital_tx", { action: "escrow_v2_dispute_deliverable", escrowId: 1 });
  assert.equal(dispTx.data.slice(0, 10), "0x5a7e0dd8");
  const resTx = await callTool("capital_build_capital_tx", { action: "escrow_v2_resolve_dispute", escrowId: 1, releaseToSubAgent: true });
  assert.equal(resTx.data.slice(0, 10), "0x34b25ee2");
  const toTx = await callTool("capital_build_capital_tx", { action: "escrow_v2_resolve_timed_out_dispute", escrowId: 1 });
  assert.equal(toTx.data.slice(0, 10), "0x1dc52421");

  const eip712 = await callTool("capital_build_capital_tx", {
    action: "credit_open_funded_repo",
    lenderAgentId: 1,
    borrowerAgentId: 2,
    collateralToken: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
    collateralUnits18: "1000000000000000000",
    principalUsdg6: "1000000",
    rateBps: 500,
    maturity: 1800000000,
    nonce: 1,
    deadline: 1800000000,
  });
  assert.equal(eip712.status, "EIP712_SIGNATURES_REQUIRED");
  assert.equal(eip712.eip712.primaryType, "FundedRepo");
  assert.match(eip712.eip712.signingDigest, /^0x[0-9a-f]{64}$/);

  const optTx = await callTool("capital_build_phase3_tx", { action: "task_release_optimistic", id: 1 });
  assert.equal(optTx.selector, "0xe6330218");
  const canTx = await callTool("capital_build_phase3_tx", { action: "task_cancel", id: 1 });
  assert.equal(canTx.selector, "0x7eec20a8");
  const unresTx = await callTool("capital_build_phase3_tx", { action: "task_finalize_unresolved", id: 1 });
  assert.equal(unresTx.selector, "0x61ee030c");
});

test("ORDER-0094 (#617, #622, #623, #655): dynamic principal enumeration in substrate.mjs, capital-v1.mjs, and capital-mcp.mjs", { skip: !HAS_WEB }, () => {
  const subSrc = fs.readFileSync(path.join(WEB_ROOT, "api", "_substrate.mjs"), "utf8");
  assert.match(subSrc, /0x30efc498/);
  assert.ok(!/const agentIds = \[1, 2, 3\];\s*const idRegAddr/.test(subSrc));

  const regSrc = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-v1.mjs"), "utf8");
  assert.match(regSrc, /UNKNOWN_PRINCIPAL_SLUG/);
  assert.match(regSrc, /decodeAgentUriMeta/);

  const mcpSrc = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  assert.match(mcpSrc, /nextCursor/);
  assert.match(mcpSrc, /fundingStatus/);
  assert.match(mcpSrc, /exact-split-97-3/);
});
