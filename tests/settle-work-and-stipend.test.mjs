import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkSettlementPlan,
  MAX_SPAWN_STIPEND_ETH_WEI,
  SUB_AGENT_ESCROW_DRIVER_4663,
  USDG_4663,
} from "../scripts/settle-work-and-stipend.mjs";

const WORKER = "0x1111111111111111111111111111111111111111";

test("settle-work-and-stipend enforces <= 0.00005 ETH hard cap and rejects bad inputs", () => {
  assert.throws(
    () =>
      buildWorkSettlementPlan({
        workerEoa: WORKER,
        rewardUsdg6: "5000000",
        stipendEthWei: (MAX_SPAWN_STIPEND_ETH_WEI + 1n).toString(),
      }),
    /STIPEND_CAP_EXCEEDED/
  );
  assert.throws(
    () => buildWorkSettlementPlan({ workerEoa: "bad-addr", rewardUsdg6: "5000000" }),
    /INVALID_WORKER_EOA/
  );
  assert.throws(
    () => buildWorkSettlementPlan({ workerEoa: WORKER, rewardUsdg6: "0" }),
    /INVALID_REWARD_USDG6/
  );
});

test("settle-work-and-stipend encodes approve, V2 createEscrowStage0, stipend ETH, submitDeliverable & settleEscrow", () => {
  const plan = buildWorkSettlementPlan({
    workerEoa: WORKER,
    rewardUsdg6: "5000000",
    stipendEthWei: "20000000000000",
  });
  assert.equal(plan.chainId, 4663);
  assert.equal(plan.txs.length, 3);
  assert.equal(plan.txs[0].to, USDG_4663);
  assert.equal(plan.txs[0].data.slice(0, 10), "0x095ea7b3"); // approve
  assert.equal(plan.txs[1].to, SUB_AGENT_ESCROW_DRIVER_4663);
  assert.equal(plan.txs[1].data.slice(0, 10), "0x89e14078"); // createEscrowStage0 (V2)
  assert.equal(plan.txs[2].to, WORKER);
  assert.equal(plan.txs[2].value, "20000000000000");
  assert.equal(plan.workerNextCall.data.slice(0, 10), "0x46ffbd65"); // submitDeliverable (V2)
  assert.equal(plan.workerSettleCall.data.slice(0, 10), "0x21336410"); // settleEscrow (V2)
  assert.equal(plan.escrowId, "1");
});

test("ORDER-0036 (#181): settle-work-and-stipend enforces 1-indexed escrowId >= 1 and supports --escrow-id CLI", async () => {
  const { execFileSync } = await import("node:child_process");
  const { Interface } = await import("ethers");
  const fsMod = await import("node:fs");
  const { parsePositiveEscrowId } = await import("../scripts/settle-work-and-stipend.mjs");
  const iface = new Interface(JSON.parse(fsMod.readFileSync("artifacts/SubAgentEscrowDriverV2.json", "utf8")).abi);

  // Fail closed on 0, negative, float, NaN, and non-numeric strings
  for (const bad of [0, 0n, "0", -1, -5n, "-3", 1.5, "1.5", NaN, "abc", "", null, undefined]) {
    assert.throws(() => parsePositiveEscrowId(bad), /INVALID_ESCROW_ID/, `Expected reject for ${String(bad)}`);
    if (bad !== undefined) {
      assert.throws(
        () => buildWorkSettlementPlan({ workerEoa: WORKER, rewardUsdg6: "5000000", escrowId: bad }),
        /INVALID_ESCROW_ID/
      );
    }
  }

  // Default CLI encodes escrowId = 1 (>= 1)
  const defOut = JSON.parse(
    execFileSync("node", ["scripts/settle-work-and-stipend.mjs", "--worker", WORKER, "--reward-usdg6", "5000000"], {
      encoding: "utf8",
    })
  );
  assert.equal(defOut.escrowId, "1");
  assert.equal(iface.decodeFunctionData("submitDeliverable", defOut.workerNextCall.data)[0], 1n);
  assert.equal(iface.decodeFunctionData("settleEscrow", defOut.workerSettleCall.data)[0], 1n);

  // Explicit --escrow-id 7 encodes escrowId = 7 in both calls
  const out7 = JSON.parse(
    execFileSync(
      "node",
      ["scripts/settle-work-and-stipend.mjs", "--worker", WORKER, "--reward-usdg6", "5000000", "--escrow-id", "7"],
      { encoding: "utf8" }
    )
  );
  assert.equal(out7.escrowId, "7");
  assert.equal(iface.decodeFunctionData("submitDeliverable", out7.workerNextCall.data)[0], 7n);
  assert.equal(iface.decodeFunctionData("settleEscrow", out7.workerSettleCall.data)[0], 7n);
});
