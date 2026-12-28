import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("ORDER-0064: execute-order-0064-v32-wiring-and-oracles.mjs defaults to dry-run & refuses --execute/--broadcast", () => {
  const dry = spawnSync("node", ["scripts/execute-order-0064-v32-wiring-and-oracles.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(dry.status, 0);
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, "dry-run");
  assert.equal(plan.trackA_configTxs.length, 3);
  assert.equal(plan.trackB_minimalRedeploysAndGovernorPath.length, 4);
  assert.equal(plan.trackA_configTxs[1].call, "setDriverApproved(address,bool)");
  assert.equal(plan.trackA_configTxs[2].call, "setRouterApproved(address,bool)");
  assert.equal(plan.trackA_configTxs.some((s) => String(s.call).includes("setOracleHeartbeatSec")), false);
  assert.equal(plan.trackA_configTxs.some((s) => String(s.call).includes("approveDriver")), false);
  assert.equal(plan.trackA_configTxs.some((s) => String(s.call).includes("setApprovedRouter")), false);

  const execAttempt = spawnSync("node", ["scripts/execute-order-0064-v32-wiring-and-oracles.mjs", "--execute"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(execAttempt.status, 0);
  assert.match(
    `${execAttempt.stdout}\n${execAttempt.stderr}`,
    /TEST_CONTEXT_BROADCAST_BLOCKED|HISTORICAL_ORDER_ALREADY_EXECUTED/
  );
});

test("ORDER-0064 (#398): PrincipalRiskKernel.sol wraps feed.oraclePaused() in try/catch", () => {
  const src = fs.readFileSync(path.join(ROOT, "contracts", "PrincipalRiskKernel.sol"), "utf8");
  assert.match(src, /try\s+feed\.oraclePaused\(\)\s+returns\s*\(bool isPaused\)/);
  assert.doesNotMatch(src, /if\s*\(\s*feed\.oraclePaused\(\)\s*\)\s*revert OraclePaused/);
});

test("ORDER-0064 (#397): PrincipalCreditBus.sol aligns ORACLE_HEARTBEAT_SEC to 86_400", () => {
  const src = fs.readFileSync(path.join(ROOT, "contracts", "sovereign", "PrincipalCreditBus.sol"), "utf8");
  assert.match(src, /uint32 public constant ORACLE_HEARTBEAT_SEC = 86_400;/);
});
