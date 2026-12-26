import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("ORDER-0041: remediation planner refuses --execute fail-closed and outputs Track A/B plan", () => {
  const dry = spawnSync("node", ["scripts/order-0041-v312-remediation.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(dry.status, 0);
  const parsed = JSON.parse(dry.stdout);
  assert.equal(parsed.mode, "DRY_RUN_ONLY");
  assert.ok(parsed.trackA_ConfigOnly.length >= 6);
  assert.ok(parsed.trackB_ContractUpgrades.length >= 5);

  const execAttempt = spawnSync("node", ["scripts/order-0041-v312-remediation.mjs", "--execute"], { cwd: ROOT, encoding: "utf8" });
  assert.notEqual(execAttempt.status, 0);
});

test("ORDER-0041: Solidity patches enforce #228 fail-closed usdg, #222 netUsdg6 > 0, #221 childSpawnApproved & #220 sovereign()", () => {
  const dps = fs.readFileSync(path.join(ROOT, "contracts", "sovereign", "DriverPackageStore.sol"), "utf8");
  assert.ok(dps.includes("if (usdg == address(0)) revert ZeroAddress();"));

  const x402 = fs.readFileSync(path.join(ROOT, "contracts", "drivers", "X402SettlementProofDriver.sol"), "utf8");
  assert.ok(x402.includes("if (netUsdg6 == 0) revert ZeroAmount();"));

  const fac = fs.readFileSync(path.join(ROOT, "contracts", "sovereign", "PrincipalAccountFactory.sol"), "utf8");
  assert.ok(fac.includes("approveChildSpawn"));
  assert.ok(fac.includes("childSpawnApproved[parentAgentId][msg.sender]"));

  const rk = fs.readFileSync(path.join(ROOT, "contracts", "PrincipalRiskKernel.sol"), "utf8");
  assert.ok(rk.includes("return _cloneSovereign != address(0) ? _cloneSovereign : sovereignAccount;"));
});
