import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const HISTORICAL_DRY_RUN = [
  "scripts/align-v311-governance-and-vault.mjs",
  "scripts/deploy-order-0047-hardened-v32.mjs",
  "scripts/deploy-order-0049-hardened-referral-arbitrator.mjs",
  "scripts/deploy-order-0052-agent-referral-router.mjs",
  "scripts/deploy-order-0058-dcap-verifier.mjs",
  "scripts/deploy-reputation-v310-id-fix.mjs",
  "scripts/deploy-v32-and-phase3-civilization.mjs",
  "scripts/deploy-wave-d-v311-identity-cutover.mjs",
  "scripts/migrate-v311-stateful-cutover.mjs",
  "scripts/reanchor-principal1-state.mjs",
  "scripts/wire-policy-module-and-cutover-v312.mjs",
  "scripts/execute-order-0064-v32-wiring-and-oracles.mjs",
  "scripts/deploy-order-0066-research-sandbox.mjs",
  "scripts/deploy-order-0069-research-sandbox-v2.mjs",
  "scripts/deploy-order-0071-capital-markets.mjs",
  "scripts/deploy-order-0078-bounty-and-core-patches.mjs",
  "scripts/deploy-order-0086-adversarial-hardening.mjs",
  "scripts/deploy-order-0088-kernel-and-factory-upgrade.mjs",
  "scripts/deploy-order-0090-kernel-uniform-scope.mjs",
  "scripts/deploy-order-0092-adversarial-hardening-round2.mjs",
];

const HISTORICAL_ALWAYS_LOCK = [
  "scripts/deploy-stage0-stipend-vault-4663.mjs",
  "scripts/deploy-v311-completion.mjs",
  "scripts/deploy-v311-patches-4663.mjs",
  "scripts/deploy-v31-mainnet-4663.mjs",
  "scripts/deploy-v3-mainnet-4663.mjs",
  "scripts/execute-order-0028.mjs",
  "scripts/live-stage0-birth-4663.mjs",
];

const OPERATIONAL_TEST_GUARD = [
  "scripts/deploy-principal-kernel.mjs",
  "scripts/settle-work-and-stipend.mjs",
  "scripts/topup-and-drip-stage0.mjs",
];

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.CI;
  return { ...env, ...extra };
}

test("ORDER-0061: all historical Chain 4663 scripts refuse --execute and --broadcast with HISTORICAL_ORDER_ALREADY_EXECUTED", () => {
  for (const script of [...HISTORICAL_DRY_RUN, ...HISTORICAL_ALWAYS_LOCK]) {
    for (const flag of ["--execute", "--broadcast"]) {
      const res = spawnSync("node", [script, flag], {
        cwd: ROOT,
        env: cleanEnv(),
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.notEqual(res.status, 0, `${script} ${flag} must exit non-zero`);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert.match(
        combined,
        /HISTORICAL_ORDER_ALREADY_EXECUTED/,
        `${script} ${flag} must throw HISTORICAL_ORDER_ALREADY_EXECUTED, got: ${combined}`
      );
    }
  }
});

test("ORDER-0061: all guarded scripts refuse --execute/--broadcast under NODE_TEST_CONTEXT and CI with TEST_CONTEXT_BROADCAST_BLOCKED", () => {
  const allGuarded = [...HISTORICAL_DRY_RUN, ...HISTORICAL_ALWAYS_LOCK, ...OPERATIONAL_TEST_GUARD];
  for (const script of allGuarded) {
    const resTest = spawnSync("node", [script, "--execute"], {
      cwd: ROOT,
      env: cleanEnv({ NODE_TEST_CONTEXT: "child-v8" }),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(resTest.status, 0, `${script} under NODE_TEST_CONTEXT must fail closed`);
    assert.match(`${resTest.stdout}\n${resTest.stderr}`, /TEST_CONTEXT_BROADCAST_BLOCKED/, `${script} NODE_TEST_CONTEXT`);

    const resCi = spawnSync("node", [script, "--broadcast"], {
      cwd: ROOT,
      env: cleanEnv({ CI: "true" }),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(resCi.status, 0, `${script} under CI must fail closed`);
    assert.match(`${resCi.stdout}\n${resCi.stderr}`, /TEST_CONTEXT_BROADCAST_BLOCKED/, `${script} CI`);
  }
});

test("ORDER-0061: unconditional historical scripts refuse no-flag execution with HISTORICAL_ORDER_ALREADY_EXECUTED", () => {
  for (const script of HISTORICAL_ALWAYS_LOCK) {
    const res = spawnSync("node", [script], {
      cwd: ROOT,
      env: cleanEnv(),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(res.status, 0, `${script} (no flags) must fail closed`);
    assert.match(`${res.stdout}\n${res.stderr}`, /HISTORICAL_ORDER_ALREADY_EXECUTED/, `${script} (no flags)`);
  }
});

test("ORDER-0062 (#382): stage0-stipend-keeper blocks --broadcast in NODE_TEST_CONTEXT and generic CI", () => {
  for (const extraEnv of [{ NODE_TEST_CONTEXT: "child-v8" }, { CI: "true" }, { CI: "true", GITHUB_WORKFLOW: "Other Workflow" }]) {
    const res = spawnSync("node", ["scripts/stage0-stipend-keeper.mjs", "--broadcast"], {
      cwd: ROOT,
      env: cleanEnv(extraEnv),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(res.status, 0, `stage0-stipend-keeper must block under ${JSON.stringify(extraEnv)}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /TEST_CONTEXT_BROADCAST_BLOCKED/);
  }
});

test("ORDER-0062 (#382): global static scan proves every broadcasting/deploying script in scripts/*.mjs imports and calls _broadcast-guard.mjs", async () => {
  const fs = await import("node:fs");
  const scriptsDir = path.join(ROOT, "scripts");
  const rx = /(--execute|--broadcast|sendTransaction|new Wallet\(|ContractFactory)/;
  const unguarded = [];
  for (const name of fs.readdirSync(scriptsDir).sort()) {
    if (!name.endsWith(".mjs") || name === "_broadcast-guard.mjs") continue;
    const src = fs.readFileSync(path.join(scriptsDir, name), "utf8");
    if (!rx.test(src)) continue;
    if (!src.includes("./_broadcast-guard.mjs") || !src.includes("enforceBroadcastGuard(")) {
      unguarded.push(name);
    }
  }
  assert.deepEqual(unguarded, [], `Unguarded scripts found: ${unguarded.join(", ")}`);
});
