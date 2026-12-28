#!/usr/bin/env node
/**
 * scripts/execute-order-0064-v32-wiring-and-oracles.mjs
 *
 * OVERSIGHT-GATED execution plan for ORDER-0064 (#390, #392, #393, #395, #396, #397, #398).
 *
 * Defaults strictly to --dry-run. REFUSES --execute/--broadcast via _broadcast-guard.mjs
 * until explicit operator approval on [OVERSIGHT] ORDER-0064.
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
      note: "Replaces revoked 0x30b65AFB8C97f5C9D769FBE439AdB9B555AD7878 with hardened PrincipalRiskKernelV321.",
    },
    {
      step: "A2",
      issue: "#393",
      target: "0xe3Ed39b0dFc8f9957881E5C2F60e427B4a7271fe",
      contract: "NotarizedRegistry",
      call: "approveDriver(address,bool)",
      args: [
        ["0xA86545Ec98Dd1FF380F6Ed2b59236D55De4A832d", true],
        ["0x53bdB39f117B1759767BdaD98b47dAA45e2b5029", true],
        ["0x589ed445cD2Fd075db7cAC6ABf1D19a6d0c11aE4", true],
      ],
      signerRequired: "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5 (current NotarizedRegistry owner)",
      note: "Approves all three V32 drivers on NotarizedRegistry.",
    },
    {
      step: "A3",
      issue: "#396",
      target: "0x53bdB39f117B1759767BdaD98b47dAA45e2b5029",
      contract: "UniswapStockSwapDriverV32",
      call: "setApprovedRouter(address,bool)",
      args: ["0xCaf681a66D020601342297493863E78C959E5cb2", true],
      signerRequired: "SwapV32 governance/owner",
    },
    {
      step: "A4",
      issue: "#397",
      target: "0x53bdB39f117B1759767BdaD98b47dAA45e2b5029",
      contract: "UniswapStockSwapDriverV32",
      call: "setOracleHeartbeatSec(uint32)",
      args: [86400],
      signerRequired: "SwapV32 governance/owner",
    },
  ],
  trackB_minimalRedeploysAndGovernorPath: [
    {
      step: "B1",
      issue: "#397",
      contract: "PrincipalCreditBus",
      change: "ORACLE_HEARTBEAT_SEC = 86_400 (immutable constant; requires redeploy)",
    },
    {
      step: "B2",
      issue: "#398",
      contract: "PrincipalRiskKernel",
      change: "Wrap feed.oraclePaused() in try/catch so plain Chainlink aggregators do not revert 0x; repoint FactoryV32.kernelImplementation.",
    },
    {
      step: "B3",
      issue: "#398",
      contract: "PrincipalBrowserPolicyModule",
      change: "Wrap feed.oraclePaused() in try/catch (branch fix/order-0064-signer-v32-cutover in ai-principal-browser).",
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
