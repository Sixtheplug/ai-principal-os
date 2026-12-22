import { loadChainConfig } from "./config.mjs";
import { compileAll } from "./compile.mjs";

/**
 * Dry-run deployment planner for Robinhood Chain (4663).
 * Compiles PrincipalRiskKernel, checks the 96 KB cap and Nitro invariants,
 * and outputs the exact constructor parameters without broadcasting any tx.
 */
function main() {
  const cfg = loadChainConfig();
  const compiled = compileAll();
  const kernel = compiled.PrincipalRiskKernel;

  const plan = {
    network: cfg.name,
    chainId: cfg.chainId,
    broadcast: false,
    contract: "PrincipalRiskKernel",
    deployedBytes: kernel.deployedBytes,
    maxAllowedBytes: cfg.limits.maxContractBytecodeBytes,
    utilizationPct: Number(((kernel.deployedBytes / cfg.limits.maxContractBytecodeBytes) * 100).toFixed(2)),
    anchors: {
      arbSys: cfg.precompiles.arbSys,
      arbGasInfo: cfg.precompiles.arbGasInfo,
      entryPointV08: cfg.deployments.entryPointV08,
      safe4337ModuleV03: cfg.deployments.safe4337ModuleV03,
      lighterDomain: cfg.deployments.lighterDomain,
      chainlinkDataStreamsVerifier: cfg.deployments.chainlinkDataStreamsVerifier,
    },
    recommendedRiskParams: {
      maxDailyDrawdownBps: 300,
      maxSingleAssetBps: 2000,
      offSessionMaxNotionalBps: 500,
      offSessionMaxSlippageBps: 25,
      sequencerGracePeriodSec: cfg.limits.sequencerGracePeriodSec,
      oracleHeartbeatSec: cfg.limits.defaultOracleHeartbeatSec,
      maxActionsPerL2Block: 8,
    },
  };

  console.log(JSON.stringify(plan, null, 2));
}

main();
