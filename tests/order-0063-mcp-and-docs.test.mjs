import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"));

test("ORDER-0063 (#391): escrow_v2_create_stage0 defaults deliveryDeadline to now + 604800 and fails closed on 0/past", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const src = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  assert.match(src, /const DEFAULT_DELIVERY_DEADLINE_SEC = 604800;/);
  assert.match(src, /INVALID_DELIVERY_DEADLINE/);
  assert.doesNotMatch(src, /const deliveryDeadline = Math\.max\(0, Math\.floor\(Number\(args\.deliveryDeadline \?\? 0\)/);
});

test("ORDER-0063 (#394): morpho_withdraw converts USDG6 via min(convertToShares, previewDeposit), never previewWithdraw", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const src = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  assert.match(src, /selectorOf\("convertToShares\(uint256\)"\)/);
  assert.match(src, /selectorOf\("previewDeposit\(uint256\)"\)/);
  assert.doesNotMatch(src, /selectorOf\("previewWithdraw\(uint256\)"\)/);
  assert.match(src, /DUST_SHARES_ZERO_REDEMPTION/);
});

test("ORDER-0063 (#401): policy_module_deploy builder and preflight metadata present in capital-mcp.mjs", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const src = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  assert.match(src, /"policy_module_deploy"/);
  assert.match(src, /deployPolicyModule\(address,address\[\],address\[\],uint32,uint16\)/);
  assert.match(src, /requiredApprovals:/);
  assert.match(src, /oracleFreshness:/);
});

test("ORDER-0063 (#388, #389): briefing Section 6 notes authoritative 104-entry denylist & capital/llms.txt lines 65-66 unspliced", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const capLlms = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "llms.txt"), "utf8");
  const brief = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "briefing.md"), "utf8");
  assert.ok(capLlms.includes("/capital/v1/sync.json` — Machine-readable `v3.2.0` sync"));
  assert.ok(!capLlms.includes("Compiled ABIs for all 38 live contracts (machine-readable"));
  assert.ok(brief.includes("104`-entry"));
  assert.ok(brief.includes("0x891876aae06d7a377Edc1902982FE097DF775424"));
});
