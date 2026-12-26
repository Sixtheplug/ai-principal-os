import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("ORDER-0043: cutover planner refuses --execute fail-closed and outputs exact Track A/B plan", () => {
  const dry = spawnSync("node", ["scripts/wire-policy-module-and-cutover-v312.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(dry.status, 0);
  const parsed = JSON.parse(dry.stdout);
  assert.equal(parsed.mode, "DRY_RUN_ONLY");
  assert.equal(parsed.trackA_PolicyModule12Feeds.feedCount, 12);
  assert.equal(parsed.trackB_X402SettlementProofDriverV312.path, "PATH_B_REDEPLOY_REPUTATION_REGISTRY");
  assert.match(parsed.trackB_PrincipalAccountFactoryV312.recommendation, /KEEP_V311_ACTIVE/);

  const execAttempt = spawnSync("node", ["scripts/wire-policy-module-and-cutover-v312.mjs", "--execute"], { cwd: ROOT, encoding: "utf8" });
  assert.notEqual(execAttempt.status, 0);
});
