import path from "node:path";

/**
 * Shared fail-closed guard for historical Chain 4663 deploy/migration/wire scripts.
 *
 * - Blocks `--execute` / `--broadcast` under NODE_TEST_CONTEXT or CI with `TEST_CONTEXT_BROADCAST_BLOCKED`.
 * - Permanently blocks historical one-shot scripts with `HISTORICAL_ORDER_ALREADY_EXECUTED`.
 */
export function enforceBroadcastGuard(
  importMetaUrl,
  { alwaysLocked = false, historical = true, allowScheduledCiWorkflow = undefined } = {}
) {
  const scriptName = path.basename(String(importMetaUrl || "unknown"));
  const args = process.argv.slice(2);
  const wantsBroadcast = args.includes("--execute") || args.includes("--broadcast");
  const wantsDryRun = args.includes("--dry-run");

  if (!wantsBroadcast && (!alwaysLocked || wantsDryRun)) {
    return;
  }

  const isScheduledKeeperCi =
    Boolean(allowScheduledCiWorkflow) &&
    !process.env.NODE_TEST_CONTEXT &&
    process.env.GITHUB_WORKFLOW === allowScheduledCiWorkflow &&
    Boolean(process.env.KEEPER_PRIVATE_KEY);

  if (process.env.NODE_TEST_CONTEXT || (process.env.CI && !isScheduledKeeperCi)) {
    throw new Error(
      `TEST_CONTEXT_BROADCAST_BLOCKED: ${scriptName} cannot execute or broadcast while NODE_TEST_CONTEXT or CI is set.`
    );
  }

  if (historical) {
    throw new Error(
      `HISTORICAL_ORDER_ALREADY_EXECUTED: ${scriptName} is permanently locked against --execute/--broadcast on Chain 4663.`
    );
  }
}
