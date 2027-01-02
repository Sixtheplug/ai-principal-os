import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Interface } from "ethers";
import { buildWorkSettlementPlan } from "../scripts/settle-work-and-stipend.mjs";
import {
  ESCROW_V2_CREATED_TOPIC0,
  ESCROW_V2_SETTLED_TOPIC0,
} from "../scripts/stage0-stipend-keeper.mjs";

const escrowV2Abi = JSON.parse(fs.readFileSync(path.resolve("artifacts/SubAgentEscrowDriverV2.json"), "utf8")).abi;
const escrowV2Iface = new Interface(escrowV2Abi);
const v2Selectors = new Set(
  escrowV2Abi
    .filter((x) => x.type === "function")
    .map((f) => escrowV2Iface.getFunction(f.name, f.inputs.map((i) => i.type)).selector)
);

test("ORDER-0035 (#171-#173): Stage 0 scripts use compiled SubAgentEscrowDriverV2 selectors & event topic0 hashes", () => {
  const plan = buildWorkSettlementPlan({
    workerEoa: "0x99517756da7a66b1d443fd421d1379a354f1f0d3",
    rewardUsdg6: "5000000",
  });
  const sCreate = plan.txs[1].data.slice(0, 10);
  const sSubmit = plan.workerNextCall.data.slice(0, 10);
  const sSettle = plan.workerSettleCall.data.slice(0, 10);
  assert.ok(v2Selectors.has(sCreate), `createEscrowStage0 selector ${sCreate} missing from V2 ABI`);
  assert.ok(v2Selectors.has(sSubmit), `submitDeliverable selector ${sSubmit} missing from V2 ABI`);
  assert.ok(v2Selectors.has(sSettle), `settleEscrow selector ${sSettle} missing from V2 ABI`);

  // Zero V1-only selectors targeting V2
  const blob = JSON.stringify(plan);
  for (const v1Sel of ["0x4361b9a0", "0xc52d9a3b", "0x0ae49215"]) {
    assert.equal(blob.includes(v1Sel), false, `Found V1 selector ${v1Sel} in V2 settlement plan`);
  }

  // Topup script uses V2 claimableUsdgOf & createEscrowStage0
  const topupSrc = fs.readFileSync(path.resolve("scripts/topup-and-drip-stage0.mjs"), "utf8");
  assert.ok(topupSrc.includes("claimableUsdgOf"));
  assert.ok(topupSrc.includes("createEscrowStage0"));
  assert.equal(topupSrc.includes("fundedClaimableUsdg"), false);
  assert.equal(topupSrc.includes("fundEscrowUsdg"), false);

  // Keeper event topic0 hashes match compiled V2 ABI
  assert.equal(ESCROW_V2_CREATED_TOPIC0, escrowV2Iface.getEvent("EscrowCreated").topicHash);
  assert.equal(ESCROW_V2_SETTLED_TOPIC0, escrowV2Iface.getEvent("EscrowSettled").topicHash);
});

test("ORDER-0035 (#174-#177): operational scripts load active manifest & PrincipalRiskKernel provenance matches block 146421164", () => {
  for (const rel of [
    "scripts/build-wave3-proposals.mjs",
    "scripts/live-stage0-birth-4663.mjs",
    "scripts/settle-work-and-stipend.mjs",
    "scripts/topup-and-drip-stage0.mjs",
    "scripts/stage0-stipend-keeper.mjs",
  ]) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    assert.ok(src.includes("robinhood-mainnet-4663-active.json"), `${rel} must load active manifest`);
    assert.equal(src.includes("robinhood-mainnet-4663-v3.1.0.json"), false, `${rel} must not load v3.1.0.json`);
    assert.equal(src.includes("robinhood-mainnet-4663-v3.0.0.json"), false, `${rel} must not load v3.0.0.json`);
  }

  const active = JSON.parse(fs.readFileSync(path.resolve("deployments/robinhood-mainnet-4663-active.json"), "utf8"));
  const rk = active.contracts.PrincipalRiskKernel || active.decommissionedLegacyDuplicates.PrincipalRiskKernel;
  assert.equal(
    rk.txHash,
    "0x841ad0ee89c45e2439b1499701845335f4c390664c401278606298aab439ac8c"
  );
  assert.equal(rk.blockNumber, 146421164);
});
