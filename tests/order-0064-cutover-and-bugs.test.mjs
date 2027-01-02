import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"));

const NEW_SWAP = "0x79f0A793Bb0F82E7e49b67e76B1d07Bbb34a1557";
const NEW_BUS = "0x2E69645C6f871d2e5C306fB76523F2FD4A46E52E";
const NEW_POLICY = "0x847fc435f289648fd2E708c89A73aFdf533D52e4";
const OLD_SWAP = "0x53bdB39f117B1759767BdaD98b47dAA45e2b5029";
const OLD_BUS = "0xf470f70384CD509b987EECe71131B04117c4C1e4";
const OLD_POLICY = "0xC4c2eD59D438332d5B08195C791bbf4775Cd9AF9";
const MORPHO_V32 = "0xA86545Ec98Dd1FF380F6Ed2b59236D55De4A832d";
const ESCROW_V2 = "0x58d04ABa703993f3831adC41FAB313E146a1342F";
const ESCROW_V1 = "0xe8BacFf5f7d4f6dEa502629363184023966B057f";

function revokedAddrs(list) {
  return (list || []).map((x) => String(typeof x === "string" ? x : x?.address || "").toLowerCase()).filter(Boolean);
}

test("ORDER-0064: active.json promotes 3 Track B contracts and 109-entry denylist with zero overlap", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  assert.equal(Object.keys(active.contracts).length, 26);
  const lookup = (k) => active.contracts[k] || active.stagedOffchainPendingLiveDemand[k];
  assert.equal(lookup("PrincipalCreditBus").address, NEW_BUS);
  assert.equal(lookup("UniswapStockSwapDriverV32").address, NEW_SWAP);
  assert.equal(lookup("PrincipalBrowserPolicyModule").address, NEW_POLICY);
  assert.equal(lookup("PrincipalCreditBus").deployedBytes, 11086);
  assert.equal(lookup("UniswapStockSwapDriverV32").deployedBytes, 8648);
  assert.equal(lookup("PrincipalBrowserPolicyModule").deployedBytes, 5017);
  const revoked = new Set(revokedAddrs(active.revokedOrDeprecatedAddressesDoNotUse));
  assert.ok(revoked.size >= 109);
  for (const a of [OLD_BUS, OLD_SWAP, OLD_POLICY]) {
    assert.equal(revoked.has(a.toLowerCase()), true, `missing revoked ${a}`);
  }
  const activeSet = new Set(Object.values(active.contracts).map((c) => String(c.address).toLowerCase()));
  for (const a of activeSet) assert.equal(revoked.has(a), false, `active/revoked overlap ${a}`);
  const briefing = fs.readFileSync(path.join(OS_ROOT, "AGENT_BRIEFING.md"), "utf8");
  const denylistNote = briefing.split(/\r?\n/).find((line) => line.includes("Authoritative Denylist")) || "";
  for (const addr of [OLD_BUS, OLD_SWAP, OLD_POLICY]) {
    assert.ok(denylistNote.includes(addr), `AGENT_BRIEFING denylist note missing superseded Track B ${addr}`);
  }
  for (const addr of [NEW_BUS, NEW_SWAP, NEW_POLICY]) {
    assert.equal(denylistNote.includes(addr), false, `AGENT_BRIEFING denylist note must not cite active Track B ${addr}`);
  }
});

test("ORDER-0064 (#392): MCP default morpho/swap routing targets live V32 drivers", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const src = fs.readFileSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"), "utf8");
  const survival = fs.readFileSync(path.join(WEB_ROOT, "api", "_survival.mjs"), "utf8");
  assert.match(src, /LIVE_DEPLOYED_4663\.UniswapStockSwapDriverV32/);
  assert.match(src, /LIVE_DEPLOYED_4663\.MorphoYieldDriverV32/);
  assert.doesNotMatch(src, /to: LIVE_DEPLOYED_4663\.UniswapStockSwapDriver,/);
  assert.doesNotMatch(src, /to: LIVE_DEPLOYED_4663\.MorphoYieldDriver,/);
  assert.match(survival, /DEPLOYED_4663\.MorphoYieldDriverV32\.address/);
  const contracts = fs.readFileSync(path.join(WEB_ROOT, "api", "_contracts.mjs"), "utf8");
  assert.ok(contracts.includes(NEW_SWAP));
  assert.ok(contracts.includes(MORPHO_V32));
});

test("ORDER-0064 (#404): live-consistency-audit uses rpcCall, live selectors, and no swallowed pendingCutovers errors", () => {
  const src = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.equal(src.includes("ethCall("), false);
  assert.equal(src.includes(".catch(() => [])"), false);
  for (const sel of ["0x35b837bb", "0xcca56e43", "0x445b1e4b", "0x8532174e", "0x9c294bbc", "0x5da242b1"]) {
    assert.ok(src.includes(sel), `missing selector ${sel}`);
  }
  assert.ok(src.includes("order0088_390_factory_v32_kernel_impl"));
  assert.ok(src.includes("issue_395_factory_v32_child_spawn_auth"));
  assert.ok(src.includes("issue_398_oracle_paused_try_catch"));
  assert.ok(src.includes("order0064_393_v32_drivers_registry_approval"));
  assert.ok(src.includes("order0064_396_swap_v32_router_approval"));
  assert.ok(src.includes("order0064_397_oracle_heartbeat_86400"));
  assert.ok(src.includes("order0064_398_policy_module_nvda_price"));
});

test("ORDER-0064 (#405): browser manifest and llms.txt publish SubAgentEscrowDriverV2 and labeled legacyEscrowDriverV1", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const manifest = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "manifest.json"), "utf8"));
  const llms = fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "llms.txt"), "utf8");
  assert.equal(manifest.coreContracts.SubAgentEscrowDriverV2, ESCROW_V2);
  assert.equal(manifest.coreContracts.legacyEscrowDriverV1, ESCROW_V1);
  const v2Line = llms.split(/\r?\n/).find((l) => l.includes("SubAgentEscrowDriverV2"));
  assert.ok(v2Line && v2Line.includes("SubAgentEscrowDriverV2"), `missing V2 line: ${v2Line}`);
  assert.ok(v2Line.includes(ESCROW_V2), `missing V2 address: ${v2Line}`);
  assert.ok(v2Line.includes("legacyEscrowDriverV1"), `missing legacy label: ${v2Line}`);
  assert.ok(v2Line.includes(ESCROW_V1), `missing V1 address: ${v2Line}`);
});

test("ORDER-0064 (#406): Track A selectors match live bytecode and --execute/--broadcast stay locked", () => {
  const dry = spawnSync("node", ["scripts/execute-order-0064-v32-wiring-and-oracles.mjs"], {
    cwd: OS_ROOT,
    encoding: "utf8",
  });
  assert.equal(dry.status, 0);
  const plan = JSON.parse(dry.stdout);
  const calls = plan.trackA_configTxs.map((s) => s.call);
  assert.deepEqual(calls, [
    "setKernelImplementation(address)",
    "setDriverApproved(address,bool)",
    "setRouterApproved(address,bool)",
  ]);
  assert.equal(JSON.stringify(plan).includes("setOracleHeartbeatSec"), false);
  assert.equal(JSON.stringify(plan).includes("approveDriver("), false);
  assert.equal(JSON.stringify(plan).includes("setApprovedRouter("), false);

  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.CI;
  for (const flag of ["--execute", "--broadcast"]) {
    const res = spawnSync("node", ["scripts/execute-order-0064-v32-wiring-and-oracles.mjs", flag], {
      cwd: OS_ROOT,
      env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(`${res.stdout}\n${res.stderr}`, /HISTORICAL_ORDER_ALREADY_EXECUTED/);
  }
});
