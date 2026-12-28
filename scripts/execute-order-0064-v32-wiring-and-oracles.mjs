#!/usr/bin/env node
/**
 * scripts/execute-order-0064-v32-wiring-and-oracles.mjs
 *
 * Historical ORDER-0064 execution plan (#390, #392, #393, #395, #396, #397, #398).
 * Track A/B already executed. Defaults strictly to --dry-run.
 * Permanently refuses --execute/--broadcast via _broadcast-guard.mjs
 * (HISTORICAL_ORDER_ALREADY_EXECUTED).
 */
import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });

const plan = {
  ok: true,
  mode: "dry-run",
  order: "ORDER-0064",
  tier: "2_OVERSIGHT_REQUIRED",
  chainId: 4663,
  issues: ["#390", "#392", "#393", "#395", "#396", "#397", "#398"],
  trackA_configTxs: [
    {
      step: "A1",
      issue: "#390",
      target: "0x88a818196D46cA24fa942317953899D9Daf97E04",
      contract: "PrincipalAccountFactoryV32",
      call: "setKernelImplementation(address)",
      args: ["0x7128419b66fbB94C4cEA7DC112C348dd160E765e"],
      signerRequired: "FactoryV32 governance/owner",
      note: "Replaces revoked 0x30b65AFB8C97f5C9D769FBE439AdB9B555AD7878 with hardened PrincipalRiskKernelV321. Remains pending Governor quorum.",
    },
    {
      step: "A2",
      issue: "#393",
      target: "0xe3Ed39b0dFc8f9957881E5C2F60e427B4a7271fe",
      contract: "NotarizedRegistry",
      call: "setDriverApproved(address,bool)",
      selector: "0xf3006fc5",
      args: [
        ["0xA86545Ec98Dd1FF380F6Ed2b59236D55De4A832d", true],
        ["0x79f0A793Bb0F82E7e49b67e76B1d07Bbb34a1557", true],
        ["0x589ed445cD2Fd075db7cAC6ABf1D19a6d0c11aE4", true],
      ],
      signerRequired: "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5 (current NotarizedRegistry owner)",
      note: "Approves MorphoYieldDriverV32, live UniswapStockSwapDriverV32, and LighterHedgeDriverV32 on NotarizedRegistry.",
    },
    {
      step: "A3",
      issue: "#396",
      target: "0x79f0A793Bb0F82E7e49b67e76B1d07Bbb34a1557",
      contract: "UniswapStockSwapDriverV32",
      call: "setRouterApproved(address,bool)",
      selector: "0xb85afdf9",
      args: ["0xCaf681a66D020601342297493863E78C959E5cb2", true],
      signerRequired: "SwapV32 governance/owner",
    },
  ],
  trackB_minimalRedeploysAndGovernorPath: [
    {
      step: "B1",
      issue: "#397",
      contract: "PrincipalCreditBus",
      address: "0x2E69645C6f871d2e5C306fB76523F2FD4A46E52E",
      change: "ORACLE_HEARTBEAT_SEC = 86_400 (immutable constant; redeployed live)",
    },
    {
      step: "B2",
      issue: "#397",
      contract: "UniswapStockSwapDriverV32",
      address: "0x79f0A793Bb0F82E7e49b67e76B1d07Bbb34a1557",
      change: "oracleHeartbeatSec = 86_400 (constructor-only; no setter — Track B redeploy, not Track A)",
    },
    {
      step: "B3",
      issue: "#398",
      contract: "PrincipalBrowserPolicyModule",
      address: "0x847fc435f289648fd2E708c89A73aFdf533D52e4",
      change: "Wrap feed.oraclePaused() in try/catch; 12/12 feeds wired live. Immutable Clones #1/#2 await future clone migration.",
    },
    {
      step: "B4",
      issue: "#395",
      contract: "PrincipalAccountFactoryV32 / ERC8004IdentityRegistry",
      change: "Authorize FactoryV32 as registrar (or route child spawn through Governor) so approveChildSpawn(parent, child, true) -> spawnPrincipal succeeds.",
    },
  ],
};

console.log(JSON.stringify(plan, null, 2));
