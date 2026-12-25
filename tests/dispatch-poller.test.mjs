import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeDocExportUrl,
  parseOrders,
  filterPendingOrders,
  loadCanonicalAllowlist,
  verifyDiff,
} from "../scripts/dispatch-poller.mjs";

const SAMPLE_DOC = `
PrincipalOS_Antigravity_Dispatch

=== BEGIN_ORDER: ORDER-0001 ===
STATUS: PENDING
TIER: 1_SAFE_AUTOFIX
CREATED_AT: 2026-12-25T06:00:00Z
ISSUES: 10,11
REPOS: Autonomous-Principal-, ai-principal-browser, ai-principal-os
TITLE: Align x402 osTreasury and sync 24 contracts

Task 1: Fix x402 osTreasury to canonical v3.1.0 OSTreasuryRouter.
Task 2: Sync browser deployments manifest.
=== END_ORDER: ORDER-0001 ===

=== BEGIN_ORDER: ORDER-0002 ===
STATUS: PENDING
TIER: 1_SAFE_AUTOFIX
CREATED_AT: 2026-12-25T06:05:00Z
TITLE: Second test order

Do nothing.
=== END_ORDER: ORDER-0002 ===
`;

test("normalizeDocExportUrl converts Google Doc share link to plain-text export URL", () => {
  const url = normalizeDocExportUrl("https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit?usp=sharing");
  assert.equal(url, "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/export?format=txt");
  assert.throws(() => normalizeDocExportUrl("https://example.com/not-a-doc"), /INVALID_GOOGLE_DOC_URL/);
});

test("parseOrders extracts BEGIN_ORDER/END_ORDER blocks with headers and sha256", () => {
  const orders = parseOrders(SAMPLE_DOC);
  assert.equal(orders.length, 2);
  assert.equal(orders[0].orderId, "ORDER-0001");
  assert.equal(orders[0].status, "PENDING");
  assert.equal(orders[0].tier, "1_SAFE_AUTOFIX");
  assert.equal(orders[0].issues, "10,11");
  assert.match(orders[0].title, /Align x402 osTreasury/);
  assert.match(orders[0].body, /Task 1:/);
  assert.match(orders[0].sha256, /^[0-9a-f]{64}$/);
});

test("filterPendingOrders idempotently skips already-completed orders", () => {
  const orders = parseOrders(SAMPLE_DOC);
  const state = { completed: { "ORDER-0001": { sha256: orders[0].sha256, completedAt: "2026-12-25T06:10:00Z" } } };
  const pending = filterPendingOrders(orders, state);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].orderId, "ORDER-0002");
});

test("Address Firewall rejects unauthorized 0x...dEaD and allows canonical v3.1.0 OSTreasuryRouter", () => {
  const allowlist = loadCanonicalAllowlist();
  const badDiff = `
+++ b/api/x402.mjs
+const bad = "0x000000000000000000000000000000000000dEaD";
`;
  const blocked = verifyDiff({ diffText: badDiff, changedFiles: ["api/x402.mjs"], tier: "1_SAFE_AUTOFIX", allowlist });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.error, "ADDRESS_FIREWALL_BLOCKED");
  assert.ok(blocked.unauthorizedAddresses.includes("0x000000000000000000000000000000000000dEaD"));

  const goodDiff = `
+++ b/api/x402.mjs
+const OS_TREASURY = "0x18A0a42E554877602606c981F466E72919F1B072";
`;
  const allowed = verifyDiff({ diffText: goodDiff, changedFiles: ["api/x402.mjs"], tier: "1_SAFE_AUTOFIX", allowlist });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.exitCode, 0);
});

test("Tier 2 Path Blocklist rejects signer-worker.mjs and .github/workflows/** on Tier 1 orders", () => {
  const allowlist = loadCanonicalAllowlist();
  const r1 = verifyDiff({ diffText: "", changedFiles: ["src/signer/signer-worker.mjs"], tier: "1_SAFE_AUTOFIX", allowlist });
  assert.equal(r1.ok, false);
  assert.equal(r1.exitCode, 3);
  assert.equal(r1.error, "TIER2_PATH_BLOCKED");

  const r2 = verifyDiff({ diffText: "", changedFiles: [".github/workflows/live-consistency-audit.yml"], tier: "1_SAFE_AUTOFIX", allowlist });
  assert.equal(r2.ok, false);
  assert.equal(r2.exitCode, 3);
  assert.equal(r2.error, "TIER2_PATH_BLOCKED");
});
