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
    /OVERSIGHT_REQUIRED/
  );
});

test("ORDER-0024: align-v311-governance-and-vault.mjs dry-run matches active manifest & flags #108/#109", () => {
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
  assert.equal(byName.OSTreasuryRouter.status, "ALIGNED");
  assert.equal(byName.NotarizedRegistry.action.data.slice(0, 10), "0xd38bfff4");
  assert.equal(byName.TEEAttestationValidator.action.data.slice(0, 10), "0xd38bfff4");
  assert.equal(byName.ERC8004IdentityRegistry.action.data.slice(0, 10), "0xd38bfff4");
  assert.equal(byName.ERC8004ValidationRegistry.status, "LOCKED_UNDER_SUPERSEDED_V310_GOVERNOR");
  assert.equal(byName.DriverPackageStore.status, "LOCKED_UNDER_SUPERSEDED_V310_GOVERNOR");
  assert.equal(plan.vaultPlan.recommendedDeployArgs.escrowV2, plan.activeEscrowV2);
  assert.equal(plan.vaultPlan.recommendedDeployArgs.owner, plan.activeGovernor);
});

test("ORDER-0024: Stage0StipendVault.sol immutable escrowV1/escrowV2 finding (#109) confirmed in source", () => {
  const src = fs.readFileSync(path.join(ROOT, "contracts/sovereign/Stage0StipendVault.sol"), "utf8");
  assert.match(src, /address public immutable escrowV1;/);
  assert.match(src, /address public immutable escrowV2;/);
  assert.match(src, /ISubAgentEscrowV1\(escrowV1\)\.fundedClaimableUsdg\(worker\)/);
});
