import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { collectHistoricalRevokedAddresses } from "../scripts/generate-canonical-manifests.mjs";
import {
  SUB_AGENT_ESCROW_DRIVER_4663,
  STAGE0_STIPEND_VAULT_4663,
  buildWorkSettlementPlan,
} from "../scripts/settle-work-and-stipend.mjs";
import {
  DEFAULT_STIPEND_VAULT,
  DEFAULT_ESCROW_V2,
  parseArgs as parseKeeperArgs,
} from "../scripts/stage0-stipend-keeper.mjs";

const active = JSON.parse(fs.readFileSync(path.resolve("deployments/robinhood-mainnet-4663-active.json"), "utf8"));
const ACTIVE_ESCROW_V2 = active.contracts.SubAgentEscrowDriverV2.address;
const ACTIVE_VAULT = (active.contracts.Stage0StipendVault || active.retiredCounterPurpose.Stage0StipendVault).address;
const REVOKED_ESCROW_V300 = "0x2050987CF32E811403daCd8266D7005020F3E778";
const SUPERSEDED_VAULT_V310 = "0x5A59D9cA990532277719160F0451a1e080F8Bc50";
const WORKER = "0x99517756da7a66b1d443fd421d1379a354f1f0d3";

test("ORDER-0034 (#167): settle-work-and-stipend defaults to active SubAgentEscrowDriverV2 and rejects revoked/zero overrides", () => {
  assert.equal(SUB_AGENT_ESCROW_DRIVER_4663.toLowerCase(), ACTIVE_ESCROW_V2.toLowerCase());
  assert.equal(STAGE0_STIPEND_VAULT_4663.toLowerCase(), ACTIVE_VAULT.toLowerCase());

  const plan = buildWorkSettlementPlan({ workerEoa: WORKER, rewardUsdg6: "5000000" });
  assert.equal(plan.txs[1].to.toLowerCase(), ACTIVE_ESCROW_V2.toLowerCase());
  assert.equal(plan.workerNextCall.to.toLowerCase(), ACTIVE_ESCROW_V2.toLowerCase());
  assert.equal(JSON.stringify(plan).toLowerCase().includes(REVOKED_ESCROW_V300.toLowerCase()), false);

  for (const bad of [
    REVOKED_ESCROW_V300,
    "0x0000000000000000000000000000000000000000",
    "0x000000000000000000000000000000000000dEaD",
    "0xbad",
  ]) {
    assert.throws(
      () => buildWorkSettlementPlan({ workerEoa: WORKER, rewardUsdg6: "5000000", escrowDriver: bad }),
      /INVALID_OR_REVOKED_ESCROW_DRIVER/,
      `Expected settle-work-and-stipend to reject escrowDriver=${bad}`
    );
  }
});

test("ORDER-0034 (#168): active operational scripts target pure v3.1.1 and contain zero revoked/superseded addresses", () => {
  assert.equal(DEFAULT_STIPEND_VAULT.toLowerCase(), ACTIVE_VAULT.toLowerCase());
  assert.equal(DEFAULT_ESCROW_V2.toLowerCase(), ACTIVE_ESCROW_V2.toLowerCase());
  const keeperOpts = parseKeeperArgs([]);
  assert.equal(keeperOpts.vaultAddr.toLowerCase(), ACTIVE_VAULT.toLowerCase());
  assert.equal(keeperOpts.escrowAddr.toLowerCase(), ACTIVE_ESCROW_V2.toLowerCase());

  const revoked = collectHistoricalRevokedAddresses();
  const activeScripts = [
    "scripts/settle-work-and-stipend.mjs",
    "scripts/stage0-stipend-keeper.mjs",
    "scripts/topup-and-drip-stage0.mjs",
    "scripts/build-wave3-proposals.mjs",
    "scripts/deploy-principal-kernel.mjs",
  ];
  for (const rel of activeScripts) {
    const src = fs.readFileSync(path.resolve(rel), "utf8").toLowerCase();
    assert.equal(src.includes(SUPERSEDED_VAULT_V310.toLowerCase()), false, `${rel} still references superseded Stage0StipendVault`);
    assert.equal(src.includes(REVOKED_ESCROW_V300.toLowerCase()), false, `${rel} still references revoked SubAgentEscrowDriver`);
    for (const bad of revoked) {
      assert.equal(src.includes(bad), false, `${rel} contains revoked/superseded address ${bad}`);
    }
  }
});
