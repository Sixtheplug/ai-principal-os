import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const BROWSER_ROOT = path.resolve(OS_ROOT, "..", "ai-principal-browser");

test("ORDER-0089 (#564): browser daemon dynamically blocks active PrincipalRiskKernelV321 and retired templates", async (t) => {
  if (!fs.existsSync(BROWSER_ROOT)) return t.skip("standalone checkout without ../ai-principal-browser");

  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const activeV321 = active.contracts.PrincipalRiskKernelV321.address.toLowerCase();
  const { DISALLOWED_AUDIT_ROOT_KERNEL_TARGETS, buildDisallowedAuditRootKernelTargets } = await import(
    path.join(BROWSER_ROOT, "src", "daemon.mjs")
  );
  assert.ok(DISALLOWED_AUDIT_ROOT_KERNEL_TARGETS.has(activeV321), `missing ${activeV321}`);
  assert.ok(buildDisallowedAuditRootKernelTargets().has(activeV321));
  assert.ok(DISALLOWED_AUDIT_ROOT_KERNEL_TARGETS.has("0x7128419b66fbb94c4cea7dc112c348dd160e765e"));
});
