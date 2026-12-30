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

test("ORDER-0063 (#388, #389): briefing Section 6 notes authoritative 105-entry denylist & capital/llms.txt lines 65-66 unspliced", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const capLlms = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "llms.txt"), "utf8");
  const brief = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "briefing.md"), "utf8");
  assert.ok(capLlms.includes("/capital/v1/sync.json` — Machine-readable `v3.2.0` sync"));
  assert.ok(!capLlms.includes("Compiled ABIs for all 43 live contracts (machine-readable"));
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const revokedCount = (active.revokedOrDeprecatedAddressesDoNotUse || []).length;
  assert.ok(brief.includes(`${revokedCount}\`-entry`));
  assert.ok(brief.includes("0x891876aae06d7a377Edc1902982FE097DF775424"));
  const denylistNote = brief.split(/\r?\n/).find((line) => line.includes("Authoritative Denylist")) || "";
  for (const addr of [
    "0xf470f70384CD509b987EECe71131B04117c4C1e4",
    "0x53bdB39f117B1759767BdaD98b47dAA45e2b5029",
    "0xC4c2eD59D438332d5B08195C791bbf4775Cd9AF9",
  ]) {
    assert.ok(denylistNote.includes(addr), `briefing denylist note missing superseded Track B ${addr}`);
  }
  for (const addr of [
    "0x2E69645C6f871d2e5C306fB76523F2FD4A46E52E",
    "0x79f0A793Bb0F82E7e49b67e76B1d07Bbb34a1557",
    "0x847fc435f289648fd2E708c89A73aFdf533D52e4",
  ]) {
    assert.equal(denylistNote.includes(addr), false, `briefing denylist note must not cite active Track B ${addr}`);
  }
});
