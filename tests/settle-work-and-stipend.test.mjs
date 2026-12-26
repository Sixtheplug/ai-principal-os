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
});
