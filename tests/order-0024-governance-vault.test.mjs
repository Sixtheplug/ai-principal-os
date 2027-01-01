import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("ORDER-0024: align-v311-governance-and-vault.mjs refuses --broadcast fail-closed", () => {
  assert.throws(
    () => execFileSync("node", ["scripts/align-v311-governance-and-vault.mjs", "--broadcast"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
    /OVERSIGHT_REQUIRED|TEST_CONTEXT_BROADCAST_BLOCKED|HISTORICAL_ORDER_ALREADY_EXECUTED/
  );
});

test("ORDER-0024: align-v311-governance-and-vault.mjs dry-run reports honest owner vs pendingGovernance statuses (#108/#126)", () => {
  const out = execFileSync("node", ["scripts/align-v311-governance-and-vault.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20000,
  });
  const plan = JSON.parse(out);
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.chainId, 4663);
  assert.equal(plan.graduationContractsTotal, 6);
  const byName = Object.fromEntries(plan.graduationPlan.map((x) => [x.contract, x]));
  assert.ok(["ALIGNED", "NEEDS_TRANSFER_GOVERNANCE_TX"].includes(byName.ERC8004ValidationRegistry.status));
  assert.ok(["ALIGNED", "NEEDS_TRANSFER_GOVERNANCE_TX"].includes(byName.DriverPackageStore.status));
  assert.ok(["ALIGNED", "NEEDS_TRANSFER_GOVERNANCE_TX"].includes(byName.ERC8004IdentityRegistry.status));
  assert.ok(["STAGED_PENDING_ACCEPTANCE", "NEEDS_TRANSFER_GOVERNANCE_TX"].includes(byName.NotarizedRegistry.status));
  assert.ok(["STAGED_PENDING_ACCEPTANCE", "NEEDS_TRANSFER_GOVERNANCE_TX"].includes(byName.TEEAttestationValidator.status));
  assert.ok(["STAGED_PENDING_ACCEPTANCE", "NEEDS_TRANSFER_GOVERNANCE_TX"].includes(byName.OSTreasuryRouter.status));
  assert.ok([plan.activeGovernor.toLowerCase(), "0xf5cf34dee6555606d33133859dd21508fcee016b"].includes(plan.vaultPlan.owner));
  assert.equal(plan.vaultPlan.recommendedDeployArgs.escrowV2, plan.activeEscrowV2);
});

test("ORDER-0024: Stage0StipendVault.sol supports both escrowV1 and escrowV2 (#109)", () => {
  const src = fs.readFileSync(path.join(ROOT, "contracts/sovereign/Stage0StipendVault.sol"), "utf8");
  assert.match(src, /ISubAgentEscrowV1\(escrowV1\)\.fundedClaimableUsdg\(worker\)/);
  assert.match(src, /ISubAgentEscrowV2\(escrowV2\)\.escrows\(i\)/);
});
