import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PROD_BASE = process.env.PROD_BASE_URL || "https://www.autonomousprincipal.com";
const RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const TARGET_REPO = "Sixtheplug/ai-principal-os";

async function rpcCall(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC_HTTP_${res.status}:${method}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC_ERROR:${method}:${body.error.message}`);
  return body.result;
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  return res.json();
}

async function dispatchDriftToGitHub({ failCount, mismatches, checks }) {
  const token = process.env.GITHUB_TOKEN || process.env.GITHUB_FEEDBACK_TOKEN;
  const sorted = [...mismatches].sort((a, b) => a.id.localeCompare(b.id));
  const driftId =
    "DRIFT-" +
    crypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 10);

  if (process.env.FEEDBACK_BRIDGE_WEBHOOK_URL) {
    try {
      await fetch(process.env.FEEDBACK_BRIDGE_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "consistency-drift", driftId, failCount, mismatches: sorted }),
        signal: AbortSignal.timeout(2500),
      });
    } catch {
      // optional secondary fan-out never blocks
    }
  }

  if (!token) {
    console.log(JSON.stringify({ notify: "skipped", reason: "no_github_token", driftId }));
    return;
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const listRes = await fetch(
    `https://api.github.com/repos/${TARGET_REPO}/issues?state=open&labels=consistency-drift&per_page=50`,
    { headers, signal: AbortSignal.timeout(5000) }
  );
  if (!listRes.ok) {
    console.log(JSON.stringify({ notify: "failed", status: listRes.status, driftId }));
    return;
  }
  const openIssues = await listRes.json();
  const match = Array.isArray(openIssues)
    ? openIssues.find((i) => String(i.title || "").includes(driftId) || String(i.body || "").includes(driftId))
    : null;

  if (match) {
    const commentRes = await fetch(
      `https://api.github.com/repos/${TARGET_REPO}/issues/${match.number}/comments`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          body: `Recurrence detected at \`${new Date().toISOString()}\` (\`${driftId}\`, \`failCount: ${failCount}\`).`,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    console.log(JSON.stringify({ notify: "commented", issueNumber: match.number, ok: commentRes.ok, driftId }));
    return;
  }

  const createRes = await fetch(`https://api.github.com/repos/${TARGET_REPO}/issues`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      title: `[DRIFT] ${failCount} live consistency mismatch(es) (${driftId})`,
      labels: ["consistency-drift", "severity:high"],
      body: [
        `Automated consistency audit detected **${failCount}** mismatch(es) between \`${PROD_BASE}\` and Robinhood Chain (\`4663\`).`,
        "",
        `- **Drift ID:** \`${driftId}\``,
        `- **Timestamp:** \`${new Date().toISOString()}\``,
        `- **Checks Run:** ${checks.length}`,
        "",
        "### Mismatch Diff",
        "```json",
        JSON.stringify(sorted, null, 2),
        "```",
      ].join("\n"),
    }),
    signal: AbortSignal.timeout(5000),
  });
  const created = createRes.ok ? await createRes.json() : null;
  console.log(JSON.stringify({ notify: "created", issueNumber: created?.number ?? null, ok: createRes.ok, driftId }));
}

async function main() {
  const notify = process.argv.includes("--notify");
  const checks = [];
  const mismatches = [];

  const record = (id, ok, detail) => {
    checks.push({ id, ok, detail });
    if (!ok) mismatches.push({ id, detail });
  };

  // 1. Live sync.json vs local v3.1.0 deployment manifest
  const deployPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-v3.1.0.json");
  const localDeploy = JSON.parse(fs.readFileSync(deployPath, "utf8"));
  const syncJson = await fetchJson(`${PROD_BASE}/capital/v1/sync.json`).catch((e) => ({ __err: e.message }));
  if (syncJson.__err) {
    record("sync_json_reachable", false, syncJson.__err);
  } else {
    record("sync_json_reachable", true, `version=${syncJson.version}`);
    record(
      "sync_version_matches_v31",
      syncJson.version === localDeploy.version,
      `prod=${syncJson.version} local=${localDeploy.version}`
    );
  }

  // 2. Live HTTP 200 checks on discovery endpoints
  for (const p of [
    "/capital/v1/abis.json",
    "/browser/manifest.json",
    "/browser/llms.txt",
    "/.well-known/agent-card.json",
    "/.well-known/x402-compute.json",
    "/capital/v1/feedback",
  ]) {
    try {
      const r = await fetch(`${PROD_BASE}${p}`);
      record(`endpoint:${p}`, r.status === 200, `status=${r.status}`);
    } catch (err) {
      record(`endpoint:${p}`, false, String(err.message || err));
    }
  }

  // 3. On-chain Chain 4663 bytecode check for core v3.1.0 contracts
  const coreKeys = [
    "PrincipalAccountFactory",
    "ERC8004IdentityRegistry",
    "TEEAttestationValidator",
    "PrincipalEvolutionGovernor",
    "OSTreasuryRouter",
    "StateAnchor",
    "ServiceDirectory",
  ];
  for (const key of coreKeys) {
    const addr = localDeploy.contracts?.[key]?.address;
    if (!addr) continue;
    try {
      const code = await rpcCall("eth_getCode", [addr, "latest"]);
      record(`bytecode:${key}`, Boolean(code && code !== "0x" && code.length > 2), `${addr}`);
    } catch (err) {
      record(`bytecode:${key}`, false, String(err.message || err));
    }
  }

  // 4. Chain ID verification
  try {
    const cidHex = await rpcCall("eth_chainId", []);
    const cid = Number(BigInt(cidHex));
    record("chain_id_4663", cid === 4663, `chainId=${cid}`);
  } catch (err) {
    record("chain_id_4663", false, String(err.message || err));
  }

  const passCount = checks.filter((c) => c.ok).length;
  const failCount = mismatches.length;
  console.log(
    JSON.stringify({
      prodBase: PROD_BASE,
      rpcUrl: RPC_URL,
      passCount,
      failCount,
      mismatches,
    })
  );

  if (failCount > 0 && notify) {
    await dispatchDriftToGitHub({ failCount, mismatches, checks });
  }
  if (failCount > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("AUDIT_ERROR:", err?.message || err);
  process.exit(1);
});
