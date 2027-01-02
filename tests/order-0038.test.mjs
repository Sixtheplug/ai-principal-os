import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");

test("ORDER-0038: active.json & browser manifest include verified ExternalLiquidityBridgeDriver and PrincipalRiskKernel provenance (#191, #199)", () => {
  const active = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const v311 = JSON.parse(fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-v3.1.1.json"), "utf8"));
  const lookup = (m, k) => m.contracts?.[k] || m.stagedOffchainPendingLiveDemand?.[k] || m.decommissionedLegacyDuplicates?.[k] || m.retiredCounterPurpose?.[k];
  const rk = lookup(active, "PrincipalRiskKernel");
  const br = lookup(active, "ExternalLiquidityBridgeDriver");
  assert.equal(rk.txHash, "0x841ad0ee89c45e2439b1499701845335f4c390664c401278606298aab439ac8c");
  assert.equal(rk.blockNumber, 146421164);
  assert.equal(br.txHash, "0x948d943a79232e66f77cabd5d471c31e76e15c08f3a9eb40b20ebb11fd57f566");
  assert.equal(br.blockNumber, 146427674);
  assert.equal(br.deployedBytes, 7220);
  assert.equal(v311.contracts.ExternalLiquidityBridgeDriver.txHash, br.txHash);
  assert.equal(v311.contracts.ExternalLiquidityBridgeDriver.blockNumber, br.blockNumber);
  if (fs.existsSync(path.join(BROWSER_ROOT, "deployments", "robinhood-4663.json"))) {
    const browserDep = JSON.parse(fs.readFileSync(path.join(BROWSER_ROOT, "deployments", "robinhood-4663.json"), "utf8"));
    assert.equal(lookup(browserDep, "ExternalLiquidityBridgeDriver").txHash, br.txHash);
    assert.equal(lookup(browserDep, "PrincipalRiskKernel").txHash, rk.txHash);
  }
});

test("ORDER-0038: _contracts.mjs exposes exact 25/25 byte lengths and provenance (#191, #192, #199)", async (t) => {
  const contractsPath = path.join(WEB_ROOT, "api", "_contracts.mjs");
  if (!fs.existsSync(contractsPath)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const {
    DEPLOYED_4663,
    RETIRED_COUNTER_PURPOSE_4663 = {},
    DECOMMISSIONED_DUPLICATES_4663 = {},
    STAGED_OFFCHAIN_4663 = {},
  } = await import(contractsPath);
  const ALL_4663 = { ...DEPLOYED_4663, ...RETIRED_COUNTER_PURPOSE_4663, ...DECOMMISSIONED_DUPLICATES_4663, ...STAGED_OFFCHAIN_4663 };
  const expectedBytes = {
    ERC8004ReputationRegistry: 3701,
    TEEAttestationValidator: 4697,
    PrincipalAccountFactory: 2836,
    PrincipalEvolutionGovernor: 13900,
    PrincipalOSBondingCurve: 9091,
    SubAgentEscrowDriverV2: 8121,
    Stage0StipendVault: 2989,
    ExternalLiquidityBridgeDriver: 7220,
  };
  for (const [k, b] of Object.entries(expectedBytes)) {
    assert.equal(ALL_4663[k].bytes, b, `${k} byte length mismatch`);
  }
  assert.equal(ALL_4663.PrincipalRiskKernel.txHash, "0x841ad0ee89c45e2439b1499701845335f4c390664c401278606298aab439ac8c");
  assert.equal(ALL_4663.ExternalLiquidityBridgeDriver.txHash, "0x948d943a79232e66f77cabd5d471c31e76e15c08f3a9eb40b20ebb11fd57f566");
  assert.equal(ALL_4663.ExternalLiquidityBridgeDriver.blockNumber, 146427674);
});

test("ORDER-0038: capital-sync.mjs includes supersededV310, supersededV311, supersededWaveDV310 (#193)", async (t) => {
  const syncPath = path.join(WEB_ROOT, "api", "capital-sync.mjs");
  if (!fs.existsSync(syncPath)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { default: syncHandler } = await import(syncPath);
  let out;
  await syncHandler({ method: "GET", query: {} }, { setHeader() {}, status() { return this; }, json(d) { out = d; return this; }, end() { return this; } });
  const rev = out.revokedOrDeprecatedAddressesDoNotUse || {};
  assert.ok(rev.supersededV310);
  assert.ok(rev.supersededV311);
  assert.ok(rev.supersededWaveDV310);
});

test("ORDER-0038: capital-mcp.mjs exposes V2 Stage 0 calldata actions, active-only ServiceDirectory decoding & V2 open work path (#186, #187, #189, #194)", (t) => {
  const mcpPath = path.join(WEB_ROOT, "api", "capital-mcp.mjs");
  if (!fs.existsSync(mcpPath)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const src = fs.readFileSync(mcpPath, "utf8");
  assert.ok(src.includes('"escrow_v2_create_stage0"'));
  assert.ok(src.includes('"escrow_v2_submit_deliverable"'));
  assert.ok(src.includes('"escrow_v2_settle"'));
  assert.ok(src.includes("LEGACY V1 ONLY"));
  assert.ok(src.includes("decodeServiceRecord"));
  assert.ok(src.includes("escrowContractUsdg6Balance: v2Bal.toString()"));
  assert.ok(src.includes("createEscrowStage0 (0x89e14078)"));
});

test("ORDER-0038: openapi.json & browser-telemetry.mjs align with V2 Stage 0 & 97/3 split (#188, #198)", (t) => {
  const openapiPath = path.join(WEB_ROOT, "public", "capital", "v1", "openapi.json");
  if (!fs.existsSync(openapiPath)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const openapi = fs.readFileSync(openapiPath, "utf8");
  assert.ok(openapi.includes("createEscrowStage0"));
  const tel = fs.readFileSync(path.join(WEB_ROOT, "api", "browser-telemetry.mjs"), "utf8");
  assert.ok(tel.includes("exact-split-97-3"));
  assert.ok(tel.includes("0x5fFD27d236441190a93D7E8435bb21000b56b7be"));
});
