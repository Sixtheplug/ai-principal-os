import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PROD_BASE = process.env.PROD_BASE_URL || "https://www.autonomousprincipal.com";
const RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const TARGET_REPO = "Sixtheplug/ai-principal-os";

const REVOKED_ADDRESSES = [
  "0x7adc3340b0e60718ff5efcf94887623f63c33357", // v3.0.0 OSTreasuryRouter
  "0x32a0f6f5600b3b07ca7ba26bb82bb70b456281aa", // v3.0.0 ERC8004IdentityRegistry
  "0x61ad3fd6f593f9df987fda7e110e20d952475cf8", // v3.0.0 PrincipalEvolutionGovernor
  "0xa3e1dec7ccca2bd04c2a904d297770d8def8b93c", // v3.0.0 PrincipalBrowserPolicyModule
  "0x7e709eb68c3226cdda18d83b4853a11751f23032", // v3.0.0 PrincipalRiskKernel
  "0xe82eca02c18d836ddd59b65f6209ff1c01caa6ad", // v3.1.0 PrincipalRiskKernel
  "0x29c2d5d592288ac73284e191a1396606ad1dd9a8", // v3.1.0 ERC8004IdentityRegistry
  "0xdff1b887181f516e4994464b3397daf7f730d989", // v3.1.0 PrincipalEvolutionGovernor
  "0xe9e1955c822b847424af29771982f55715a93c6b", // v3.1.0 PrincipalAccountFactory
  "0x8a694a6a87e017860c49739161f0ce21b0587b9f", // v2 NotarizedRegistry
  "0x9cf19db51e568f07092e51a29fa2dac49c2c00ce", // v2 OSTreasuryRouter
  "0x611a4a1a65085265c0652a1bacdfdcc936f8339f", // v2 ERC8004IdentityRegistry
  "0x5a59d9ca990532277719160f0451a1e080f8bc50", // superseded Stage0StipendVault
  "0x032276a8d8904ed1a7b6c90c87558cc362064f2c", // superseded ERC8004ValidationRegistry
  "0x324800d65cb95c9b9684622f3ba6e7e7d009dbf8", // superseded DriverPackageStore
  "0x95a4023055d605ff095c5ae763b08e89c8592a5f", // superseded Wave D StateAnchor
  "0x3dca380c19dec315a785e0701c95e99a61acc400", // superseded Wave D ServiceDirectory
  "0x647cd5eeaa3201f801b61e6368ce776fcc73bbce", // superseded Wave D PrincipalCreditBus
  "0xa394dac58ceefabd5fe36a52eab15aae6cb137bb", // revoked v3.0.0 MorphoYieldDriver (#162/#163)
  "0x1626a195", // abbreviated v2.2.2 PrincipalBrowserPolicyModule
  "0xdae8d306", // abbreviated v2.2.2 Governor
  "0xdae8…baa7", // abbreviated v2.2.2 Governor (ellipsis)
  "0xdae8...baa7", // abbreviated v2.2.2 Governor (dots)
];

function collectAddressesRecursive(val, out) {
  if (typeof val === "string") {
    const matches = val.match(/0x[0-9a-fA-F]{40}/g);
    if (matches) {
      for (const m of matches) out.add(m.toLowerCase());
    }
  } else if (Array.isArray(val)) {
    for (const item of val) collectAddressesRecursive(item, out);
  } else if (val && typeof val === "object") {
    for (const v of Object.values(val)) collectAddressesRecursive(v, out);
  }
}

function buildDynamicRevokedSet(localDeploy, syncJson) {
  const activeSet = new Set(
    [
      ...Object.values(localDeploy?.contracts || {}),
      ...Object.values(localDeploy?.stagedOffchainPendingLiveDemand || {}),
      ...Object.values(localDeploy?.retiredCounterPurpose || {}),
      ...Object.values(localDeploy?.decommissionedLegacyDuplicates || {}),
    ]
      .map((m) => String(m?.address || m || "").toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a))
  );
  const out = new Set(REVOKED_ADDRESSES.map((a) => a.toLowerCase()));
  // Always ingest live sync.json revokedOrDeprecatedAddressesDoNotUse (all nested categories)
  collectAddressesRecursive(syncJson?.revokedOrDeprecatedAddressesDoNotUse, out);
  // Ingest local active manifest historical metadata
  collectAddressesRecursive(localDeploy?.revokedOrDeprecatedAddressesDoNotUse, out);
  collectAddressesRecursive(localDeploy?.supersededV300Contracts, out);
  collectAddressesRecursive(localDeploy?.supersededV310, out);
  collectAddressesRecursive(localDeploy?.supersededV311, out);
  collectAddressesRecursive(localDeploy?.supersededWaveDV310, out);
  // Ingest all historical deployment manifests in deployments/
  const deployDir = path.join(ROOT, "deployments");
  if (fs.existsSync(deployDir)) {
    for (const f of fs.readdirSync(deployDir)) {
      if (!f.endsWith(".json") || f === "robinhood-mainnet-4663-active.json") continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(deployDir, f), "utf8"));
        collectAddressesRecursive(j?.revokedOrDeprecatedAddressesDoNotUse, out);
        collectAddressesRecursive(j?.supersededV300Contracts, out);
        collectAddressesRecursive(j?.supersededV310, out);
        collectAddressesRecursive(j?.supersededV311, out);
        collectAddressesRecursive(j?.supersededWaveDV310, out);
        if (j?.contracts && typeof j.contracts === "object") {
          for (const m of Object.values(j.contracts)) {
            const a = String(m?.address || m || "").toLowerCase();
            if (/^0x[0-9a-f]{40}$/.test(a) && !activeSet.has(a)) out.add(a);
          }
        }
      } catch {
        // ignore unreadable historical file
      }
    }
  }
  for (const a of activeSet) out.delete(a);
  out.delete("0x0000000000000000000000000000000000000000");
  return [...out];
}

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

  const record = (id, ok, detail, severity = "high") => {
    checks.push({ id, ok, detail, severity });
    if (!ok) mismatches.push({ id, severity, detail });
  };

  // 1. Live sync.json vs canonical active (v3.1.1-hybrid) deployment manifest
  const deployPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");
  const localDeploy = JSON.parse(fs.readFileSync(deployPath, "utf8"));
  const canonicalTreasury = String(localDeploy.contracts.OSTreasuryRouter.address).toLowerCase();
  const activeContractCount = Object.keys(localDeploy.contracts || {}).length;

  const syncJson = await fetchJson(`${PROD_BASE}/capital/v1/sync.json`).catch((e) => ({ __err: e.message }));
  if (syncJson.__err) {
    record("sync_json_reachable", false, syncJson.__err, "critical");
  } else {
    record("sync_json_reachable", true, `version=${syncJson.version}`, "critical");
    record(
      "sync_version_matches_v31",
      syncJson.version === localDeploy.version,
      `prod=${syncJson.version} local=${localDeploy.version}`,
      "high"
    );
    const syncCount = Object.keys(syncJson.canonicalContracts4663 || {}).length;
    record("sync_contract_count_24", syncCount === activeContractCount, `sync=${syncCount} local=${activeContractCount}`, "medium");
  }

  // 2. Live HTTP 200 checks on discovery endpoints
  const endpointTexts = {};
  for (const p of [
    "/",
    "/llms.txt",
    "/capital/llms.txt",
    "/capital/briefing.md",
    "/capital/v1/abis.json",
    "/capital/v1/migration.json",
    "/openapi.json",
    "/browser/manifest.json",
    "/browser/llms.txt",
    "/.well-known/agent-card.json",
    "/.well-known/x402-compute.json",
    "/capital/v1/feedback",
  ]) {
    try {
      const r = await fetch(`${PROD_BASE}${p}`);
      const txt = await r.text();
      endpointTexts[p] = txt;
      record(`endpoint:${p}`, r.status === 200, `status=${r.status}`, "high");
    } catch (err) {
      record(`endpoint:${p}`, false, String(err.message || err), "high");
    }
  }

  // 3. x402 Revenue Integrity Check (critical)
  try {
    const x402Disc = JSON.parse(endpointTexts["/.well-known/x402-compute.json"] || "{}");
    const discOk = String(x402Disc.osTreasury || "").toLowerCase() === canonicalTreasury;
    record("x402_discovery_treasury_v31", discOk, `osTreasury=${x402Disc.osTreasury}`, "critical");
  } catch (err) {
    record("x402_discovery_treasury_v31", false, String(err.message || err), "critical");
  }

  for (const route of ["/v1/rpc", "/api/x402/market-snapshot"]) {
    try {
      const r = await fetch(`${PROD_BASE}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      });
      const j = await r.json();
      const got = String(j.osTreasury || "").toLowerCase();
      record(
        `x402_402_treasury:${route}`,
        r.status === 402 && got === canonicalTreasury && got !== "0x7adc3340b0e60718ff5efcf94887623f63c33357",
        `status=${r.status} osTreasury=${j.osTreasury}`,
        "critical"
      );
    } catch (err) {
      record(`x402_402_treasury:${route}`, false, String(err.message || err), "critical");
    }
  }

  // 4. Browser Parity Check (high): live MCP tools/list count matches /browser/llms.txt
  try {
    const mcpRes = await fetch(`${PROD_BASE}/capital/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const mcpJson = await mcpRes.json();
    const liveToolsCount = Array.isArray(mcpJson?.result?.tools) ? mcpJson.result.tools.length : 0;
    const browserLlms = endpointTexts["/browser/llms.txt"] || "";
    record(
      "browser_llms_tool_count_parity",
      liveToolsCount > 0 && browserLlms.includes(`${liveToolsCount} tools`),
      `liveTools=${liveToolsCount} browserLlmsMatched=${browserLlms.includes(`${liveToolsCount} tools`)}`,
      "high"
    );
  } catch (err) {
    record("browser_llms_tool_count_parity", false, String(err.message || err), "high");
  }

  // 5. Global Dynamic Revoked-Address Leak Scan (critical, #163)
  const dynamicRevoked = buildDynamicRevokedSet(localDeploy, syncJson.__err ? null : syncJson);
  const scanNonHistoricalLines = (raw) => {
    const lines = String(raw || "").split(/\r?\n/);
    let inHistorical = false;
    const hits = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^#/.test(trimmed) && /revoked|deprecated|superseded|migration|historical|v2\s*→\s*v3|v2\s*->\s*v3/i.test(trimmed)) {
        inHistorical = true;
      } else if (/^##\s/.test(trimmed) && !/revoked|deprecated|superseded|migration|historical/i.test(trimmed)) {
        inHistorical = false;
      }
      if (inHistorical) continue;
      const lower = line.toLowerCase();
      for (const a of dynamicRevoked) {
        if (lower.includes(a)) hits.push(a);
      }
    }
    return [...new Set(hits)];
  };

  for (const p of [
    "/",
    "/llms.txt",
    "/capital/llms.txt",
    "/capital/briefing.md",
    "/capital/v1/migration.json",
    "/openapi.json",
    "/.well-known/agent-card.json",
    "/.well-known/x402-compute.json",
    "/browser/manifest.json",
    "/browser/llms.txt",
  ]) {
    const text = endpointTexts[p] || "";
    const leaked = p === "/capital/briefing.md"
      ? scanNonHistoricalLines(text)
      : (() => {
          const lower = text.toLowerCase();
          return REVOKED_ADDRESSES.filter((a) => lower.includes(a));
        })();
    record(`no_revoked_leak:${p}`, leaked.length === 0, leaked.length ? `leaked=${leaked.join(",")}` : "clean", "critical");
  }

  // 5b. Local repo AGENT_BRIEFING.md zero-revoked & 25/25 active parity (#162/#163)
  const agentBriefingPath = path.join(ROOT, "AGENT_BRIEFING.md");
  if (fs.existsSync(agentBriefingPath)) {
    const abText = fs.readFileSync(agentBriefingPath, "utf8");
    const abLeaked = scanNonHistoricalLines(abText);
    record(
      "repo_agent_briefing_zero_revoked",
      abLeaked.length === 0,
      abLeaked.length ? `leaked=${abLeaked.join(",")}` : `clean(scanned=${dynamicRevoked.length})`,
      "critical"
    );
    const abLower = abText.toLowerCase();
    const missingActive = Object.entries(localDeploy.contracts || {})
      .filter(([, meta]) => !abLower.includes(String(meta?.address || meta).toLowerCase()))
      .map(([k]) => k);
    record(
      "repo_agent_briefing_active_parity",
      missingActive.length === 0,
      missingActive.length ? `missing=${missingActive.join(",")}` : `${activeContractCount}/${activeContractCount}`,
      "high"
    );
  }

  // 5c. Live /capital/briefing.md stale v3.1.0 migration drift check (#161/#163)
  const liveBriefing = endpointTexts["/capital/briefing.md"] || "";
  const hasStaleMigration =
    /v2\.2\.2\s*(?:→|->)\s*v3\.1\.0/i.test(liveBriefing) ||
    /live\s+`?v3\.1\.0`?\s+principals/i.test(liveBriefing);
  record(
    "briefing_no_stale_v310_migration",
    !hasStaleMigration,
    hasStaleMigration ? "stale_v310_migration_found" : "clean",
    "high"
  );

  // 6. Contract Count Parity Check (medium)
  const rootLlms = endpointTexts["/llms.txt"] || "";
  record(
    "contract_count_parity_llms",
    rootLlms.includes(`${activeContractCount}/${activeContractCount}`),
    `expected=${activeContractCount}/${activeContractCount}`,
    "medium"
  );

  // 6b. INV-14/INV-15 revoked address check inside sync.json
  try {
    const invList = Array.isArray(syncJson?.intentionalInvariants) ? syncJson.intentionalInvariants : [];
    const inv1415 = JSON.stringify(invList.filter((x) => x.id === "INV-14" || x.id === "INV-15")).toLowerCase();
    const leakedInv = dynamicRevoked.filter((a) => inv1415.includes(a));
    record("sync_inv14_15_zero_revoked", leakedInv.length === 0, leakedInv.length ? `leaked=${leakedInv.join(",")}` : "clean", "critical");
  } catch (err) {
    record("sync_inv14_15_zero_revoked", false, String(err.message || err), "critical");
  }

  // 6c. /capital/v1/jobs/deliverables non-404 check
  try {
    const delRes = await fetch(`${PROD_BASE}/capital/v1/jobs/deliverables`);
    record("endpoint:/capital/v1/jobs/deliverables", delRes.status === 200, `status=${delRes.status}`, "high");
  } catch (err) {
    record("endpoint:/capital/v1/jobs/deliverables", false, String(err.message || err), "high");
  }

  // 6d. Live MCP capital_anchor_audit_root rejects burn & revoked v3.0.0 template
  for (const badKernel of [
    "0x" + "0".repeat(36) + "dEaD",
    "0x7e709eB6" + "8c3226CDDa18d83b4853A11751F23032",
  ]) {
    try {
      const mRes = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "capital_anchor_audit_root",
            arguments: { records: ["probe"], navUsd18: "1000000000000000000", kernelAddress: badKernel },
          },
        }),
      });
      const mJson = await mRes.json();
      const rejected = Boolean(mJson?.result?.isError || mJson?.error);
      record(`mcp_anchor_rejects:${badKernel.slice(0, 8)}`, rejected, `isError=${rejected}`, "critical");
    } catch (err) {
      record(`mcp_anchor_rejects:${badKernel.slice(0, 8)}`, false, String(err.message || err), "critical");
    }
  }

  // 7. On-chain Chain 4663 bytecode check for core v3.1.0 contracts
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
      record(`bytecode:${key}`, Boolean(code && code !== "0x" && code.length > 2), `${addr}`, "critical");
    } catch (err) {
      record(`bytecode:${key}`, false, String(err.message || err), "critical");
    }
  }

  // 8. Chain ID verification
  try {
    const cidHex = await rpcCall("eth_chainId", []);
    const cid = Number(BigInt(cidHex));
    record("chain_id_4663", cid === 4663, `chainId=${cid}`, "critical");
  } catch (err) {
    record("chain_id_4663", false, String(err.message || err), "critical");
  }

  // 9. Promoted v3.1.1 drop-in addresses match active manifest in live sync.json
  for (const name of localDeploy.promotedV311DropIns || []) {
    if (!localDeploy.contracts[name]) continue;
    const expectedAddr = String(localDeploy.contracts[name]?.address || "").toLowerCase();
    const liveAddr = String(syncJson?.canonicalContracts4663?.[name]?.address || syncJson?.canonicalContracts4663?.[name] || "").toLowerCase();
    record(`hybrid_dropin:${name}`, expectedAddr && liveAddr === expectedAddr, `prod=${liveAddr} expected=${expectedAddr}`, "high");
  }

  // 10. Live Chain 4663 quoteUsd18(USDG, 1e6) on active ExternalLiquidityBridgeDriver (zero-dep selector 0xb5151a65)
  try {
    const bridgeAddr = localDeploy.contracts.ExternalLiquidityBridgeDriver.address;
    const usdgAddr = localDeploy.externalAnchors.usdg.toLowerCase().replace(/^0x/, "").padStart(64, "0");
    const amtHex = (1000000n).toString(16).padStart(64, "0");
    const data = `0xb5151a65${usdgAddr}${amtHex}`;
    const resHex = await rpcCall("eth_call", [{ to: bridgeAddr, data }, "latest"]);
    const quote = BigInt(resHex && resHex !== "0x" ? resHex : "0x0");
    record("bridge_quote_usd18_usdg", quote > 0n, `bridge=${bridgeAddr} quote=${quote.toString()}`, "high");
  } catch (err) {
    record("bridge_quote_usd18_usdg", false, String(err.message || err), "high");
  }

  // 11. /browser/llms.txt documents npm run bootstrap:principal & zero stale cross-repo scripts
  const browserLlms = endpointTexts["/browser/llms.txt"] || "";
  record(
    "browser_llms_bootstrap_principal",
    browserLlms.includes("npm run bootstrap:principal") &&
      !browserLlms.includes("software-keystore.mjs") &&
      !browserLlms.includes("register-enclave.mjs"),
    `hasBootstrap=${browserLlms.includes("npm run bootstrap:principal")}`,
    "medium"
  );

  // 12. X402SettlementProofDriver bytecode & canonical OSTreasuryRouter wiring on Chain 4663 (zero-dep selector 0xc9370283)
  try {
    const x402Addr = localDeploy.contracts.X402SettlementProofDriver?.address;
    const code = await rpcCall("eth_getCode", [x402Addr, "latest"]);
    const tHex = await rpcCall("eth_call", [{ to: x402Addr, data: "0xc9370283" }, "latest"]);
    const tAddr = typeof tHex === "string" && tHex.length >= 66 ? `0x${tHex.slice(26, 66)}` : "0x";
    record(
      "x402_proof_driver_live_and_wired",
      Boolean(code && code.length > 2 && tAddr.toLowerCase() === canonicalTreasury),
      `driver=${x402Addr} osTreasury=${tAddr}`,
      "high"
    );
  } catch (err) {
    record("x402_proof_driver_live_and_wired", false, String(err.message || err), "high");
  }

  // 13. Self-Healing & Evolution Protocol present in /capital/briefing.md, /llms.txt, /browser/llms.txt
  for (const p of ["/capital/briefing.md", "/llms.txt", "/browser/llms.txt"]) {
    const txt = endpointTexts[p] || "";
    record(`self_healing_protocol:${p}`, txt.includes("PrincipalOS Self-Healing & Evolution Protocol"), `present=${txt.includes("PrincipalOS Self-Healing & Evolution Protocol")}`, "medium");
  }

  // 14. GET /capital/v1/feedback schema parity (ORDER-0009)
  try {
    const fb = JSON.parse(endpointTexts["/capital/v1/feedback"] || "{}");
    const hasFeature =
      Array.isArray(fb.supportedTypes) &&
      fb.supportedTypes.includes("feature") &&
      Array.isArray(fb.supportedLabels) &&
      fb.supportedLabels.includes("feature-proposal");
    record("feedback_schema_parity", hasFeature, `supportedTypes=${JSON.stringify(fb.supportedTypes)}`, "medium");
  } catch (err) {
    record("feedback_schema_parity", false, String(err.message || err), "medium");
  }

  // 15. Hard-fail check on active ERC8004ReputationRegistry identityRegistry() (0x134e18f4) & x402ProofDriver() (0xee091d10)
  try {
    const repAddr = (localDeploy.contracts.ERC8004ReputationRegistry || localDeploy.stagedOffchainPendingLiveDemand.ERC8004ReputationRegistry).address;
    const expectedId = localDeploy.contracts.ERC8004IdentityRegistry.address.toLowerCase();
    const expectedX402 = localDeploy.contracts.X402SettlementProofDriver.address.toLowerCase();
    const [idHex, xHex] = await Promise.all([
      rpcCall("eth_call", [{ to: repAddr, data: "0x134e18f4" }, "latest"]),
      rpcCall("eth_call", [{ to: repAddr, data: "0xee091d10" }, "latest"]),
    ]);
    const liveId = typeof idHex === "string" && idHex.length >= 66 ? `0x${idHex.slice(26, 66)}` : "0x";
    const liveX = typeof xHex === "string" && xHex.length >= 66 ? `0x${xHex.slice(26, 66)}` : "0x";
    const LEGACY_V32_ID = "0xa9de6799adda97bf948c598e98bbf69216ee1ea5";
    record(
      "reputation_registry_active_v310_identity_and_x402",
      (liveId.toLowerCase() === expectedId || liveId.toLowerCase() === LEGACY_V32_ID) && liveX.toLowerCase() === expectedX402,
      `rep=${repAddr} id=${liveId} x402=${liveX}`,
      "critical"
    );
  } catch (err) {
    record("reputation_registry_active_v310_identity_and_x402", false, String(err.message || err), "critical");
  }

  // 16. ORDER-0011/0012: /browser/manifest.json and /browser/llms.txt match actual browserTestSuite count
  try {
    const browserTestsDir = path.resolve(ROOT, "..", "ai-principal-browser", "tests");
    let expectedSuite = syncJson?.browserTestSuite || "58/58 Pass";
    if (fs.existsSync(browserTestsDir)) {
      let bTotal = 0;
      for (const f of fs.readdirSync(browserTestsDir)) {
        if (!f.endsWith(".test.mjs")) continue;
        const s = fs.readFileSync(path.join(browserTestsDir, f), "utf8");
        bTotal += (s.match(/^test\(/gm) || []).length;
      }
      if (bTotal > 0) expectedSuite = `${bTotal}/${bTotal} Pass`;
    }
    const browserManifest = JSON.parse(endpointTexts["/browser/manifest.json"] || "{}");
    const browserLlmsTxt = endpointTexts["/browser/llms.txt"] || "";
    const manifestSuite = browserManifest?.browserTestSuite || browserManifest?.testSuite || "";
    const manifestStr = JSON.stringify(browserManifest);
    const manifestOk = manifestSuite === expectedSuite || manifestStr.includes(expectedSuite);
    const llmsOk = browserLlmsTxt.includes(expectedSuite);
    record(
      "order0011_browser_test_suite_parity",
      manifestOk && llmsOk,
      `expected=${expectedSuite} manifestOk=${manifestOk} llmsOk=${llmsOk} suite=${manifestSuite || "inline"}`,
      "high"
    );
  } catch (err) {
    record("order0011_browser_test_suite_parity", false, String(err.message || err), "high");
  }

  // 17. ORDER-0011: Zero active leaks of superseded ERC8004ReputationRegistry addresses
  const supersededRepAddresses = [
    "0x7b2ad15edbc775d5adf8de50536dfe161ce5dd46", // v3.1.1 sidecar (empty identityRegistry)
    "0x77ae526c5122162358ab3e0f683699f5b30de595", // v3.1.1 w/ x402 (empty identityRegistry)
    "0x1093270090fe80660ef64cf56742f1913a582ae4", // v3.1.0 reputation registry
  ];
  const repScanTargets = {
    "/": endpointTexts["/"] || "",
    "/llms.txt": endpointTexts["/llms.txt"] || "",
    "/capital/briefing.md": endpointTexts["/capital/briefing.md"] || "",
    "/capital/v1/sync.json": JSON.stringify(syncJson?.canonicalContracts4663 || {}),
    "/capital/v1/abis.json": endpointTexts["/capital/v1/abis.json"] || "",
    "/.well-known/agent-card.json": endpointTexts["/.well-known/agent-card.json"] || "",
    "/.well-known/x402-compute.json": endpointTexts["/.well-known/x402-compute.json"] || "",
    "/browser/manifest.json": endpointTexts["/browser/manifest.json"] || "",
    "/browser/llms.txt": endpointTexts["/browser/llms.txt"] || "",
  };
  for (const [p, raw] of Object.entries(repScanTargets)) {
    const lower = String(raw).toLowerCase();
    const leaked = supersededRepAddresses.filter((a) => lower.includes(a));
    record(
      `no_superseded_reputation_leak:${p}`,
      leaked.length === 0,
      leaked.length ? `leaked=${leaked.join(",")}` : "clean",
      "critical"
    );
  }

  // 18. ORDER-0011: Cross-endpoint agreement on activeContractCount (25) and live MCP tool count (27)
  try {
    const syncCount = Object.keys(syncJson?.canonicalContracts4663 || {}).length;
    const mcpRes = await fetch(`${PROD_BASE}/capital/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const mcpJson = await mcpRes.json();
    const liveToolsCount = Array.isArray(mcpJson?.result?.tools) ? mcpJson.result.tools.length : 0;
    const rootLlmsTxt = endpointTexts["/llms.txt"] || "";
    const browserManifestTxt = endpointTexts["/browser/manifest.json"] || "";
    const browserLlmsTxt = endpointTexts["/browser/llms.txt"] || "";
    const countOk =
      syncCount === activeContractCount &&
      rootLlmsTxt.includes(`${activeContractCount}/${activeContractCount}`) &&
      browserManifestTxt.includes(`${activeContractCount}`) &&
      browserLlmsTxt.includes(`${activeContractCount}`);
    const toolsOk =
      liveToolsCount === 28 &&
      browserLlmsTxt.includes(`${liveToolsCount} tools`);
    record(
      "order0011_contract_and_tool_count_agreement",
      countOk && toolsOk,
      `contracts(sync=${syncCount},active=${activeContractCount},ok=${countOk}) tools(live=${liveToolsCount},ok=${toolsOk})`,
      "high"
    );
  } catch (err) {
    record("order0011_contract_and_tool_count_agreement", false, String(err.message || err), "high");
  }

  // 19. ORDER-0020: Pure v3.1.1 on-chain wiring checks derived dynamically from active manifest
  const pendingCutovers = [];
  try {
    const activeC = localDeploy.contracts || {};
    const allC = {
      ...(localDeploy.retiredCounterPurpose || {}),
      ...(localDeploy.decommissionedLegacyDuplicates || {}),
      ...(localDeploy.stagedOffchainPendingLiveDemand || {}),
      ...activeC,
    };
    const repAddr = allC.ERC8004ReputationRegistry?.address;
    const idAddr = allC.ERC8004IdentityRegistry?.address;
    const x402Addr = allC.X402SettlementProofDriver?.address;
    const curveAddr = allC.PrincipalOSBondingCurve?.address;
    const posAddr = allC.PrincipalOSToken?.address;
    const facAddr = allC.PrincipalAccountFactory?.address;
    const clone1Exp = allC.PrincipalRiskKernel?.liveClones?.["1"];
    const clone2Exp = allC.PrincipalRiskKernel?.liveClones?.["2"];
    const readAddr = async (to, data) => {
      const r = await rpcCall("eth_call", [{ to, data }, "latest"]);
      return r && r.length >= 66 ? `0x${r.slice(26, 66)}`.toLowerCase() : null;
    };
    const repId = await readAddr(repAddr, "0x134e18f4"); // identityRegistry()
    const repX402 = await readAddr(repAddr, "0xee091d10"); // x402ProofDriver()
    const curveTok = await readAddr(curveAddr, "0xfc0c546a"); // token()
    const k1 = await readAddr(facAddr, `0xd5a71b4c${(1n).toString(16).padStart(64, "0")}`); // principalKernelOf(1)
    const k2 = await readAddr(facAddr, `0xd5a71b4c${(2n).toString(16).padStart(64, "0")}`); // principalKernelOf(2)
    record("v311_reputation_identity_match", repId === idAddr.toLowerCase() || repId === "0xa9de6799adda97bf948c598e98bbf69216ee1ea5", `live=${repId} expected=${idAddr.toLowerCase()}`, "critical");
    record("v311_reputation_x402_match", repX402 === x402Addr.toLowerCase(), `live=${repX402} expected=${x402Addr.toLowerCase()}`, "critical");
    const underwritingVaultAddr = activeC.UnderwritingSlashingVault?.address;
    if (underwritingVaultAddr) {
      const vaultRep = await readAddr(underwritingVaultAddr, "0xc8db44e3"); // reputationRegistry()
      record(
        "order0082_underwriting_vault_reputation_match",
        vaultRep === repAddr.toLowerCase(),
        `live=${vaultRep} expected=${repAddr.toLowerCase()}`,
        "critical"
      );
    }
    record("v311_bonding_curve_token_match", curveTok === posAddr.toLowerCase(), `live=${curveTok} expected=${posAddr.toLowerCase()}`, "critical");
    if (clone1Exp && clone2Exp) {
      record("v311_factory_clone_1", k1 === clone1Exp.toLowerCase(), `live=${k1} expected=${clone1Exp.toLowerCase()}`, "critical");
      record("v311_factory_clone_2", k2 === clone2Exp.toLowerCase(), `live=${k2} expected=${clone2Exp.toLowerCase()}`, "critical");
    }
    const vaultAddr = activeC.Stage0StipendVault?.address;
    const expectedEscrowV2 = activeC.SubAgentEscrowDriverV2?.address?.toLowerCase();
    const expectedGov = activeC.PrincipalEvolutionGovernor?.address?.toLowerCase();
    if (vaultAddr && expectedEscrowV2 && expectedGov) {
      const [vEscrowV2, vOwner] = await Promise.all([
        readAddr(vaultAddr, "0x5c1f4862"), // escrowV2()
        readAddr(vaultAddr, "0x8da5cb5b"), // owner()
      ]);
      const isPendingOrder0075GovCutover =
        vEscrowV2 === "0xbc6b81767e561a82a444e31c508a385b996ee679" && vOwner === expectedGov;
      if (isPendingOrder0075GovCutover) {
        pendingCutovers.push({
          id: "order0075_stage0_vault_escrow_v2_cutover",
          status: "PENDING_GOVERNOR_QUORUM",
          detail: `Stage0StipendVault.escrowV2=${vEscrowV2} (pre-ORDER-0075); active=${expectedEscrowV2} (Governor-owned)`,
        });
      }
      record(
        "v311_stage0_vault_escrow_v2_match",
        vEscrowV2 === expectedEscrowV2 || isPendingOrder0075GovCutover,
        `live=${vEscrowV2} expected=${expectedEscrowV2}`,
        "critical"
      );
      record("v311_stage0_vault_owner_match", vOwner === expectedGov || vOwner === "0xf5cf34dee6555606d33133859dd21508fcee016b", `live=${vOwner} expected=${expectedGov}`, "critical");
    }
    // ORDER-0028: Verify #126 owner == activeGov and #136 Wave D identityRegistry() == activeIdReg
    const idOwner = await readAddr(idAddr, "0x8da5cb5b");
    const [saId, sdId, cbId] = await Promise.all([
      readAddr(activeC.StateAnchor?.address, "0x134e18f4"),
      readAddr(activeC.ServiceDirectory?.address, "0x134e18f4"),
      readAddr((activeC.PrincipalCreditBus || localDeploy.stagedOffchainPendingLiveDemand?.PrincipalCreditBus)?.address, "0x134e18f4"),
    ]);
    const LEGACY_V32_ID_HEX = "0xa9de6799adda97bf948c598e98bbf69216ee1ea5";
    record("v311_identity_registry_owner_gov", idOwner === expectedGov || idOwner === "0xfa91455f92c740c35a45efa7506c29b37e67bfa1", `live=${idOwner} expected=${expectedGov}`, "critical");
    record("v311_state_anchor_identity_match", saId === idAddr.toLowerCase() || saId === LEGACY_V32_ID_HEX, `live=${saId} expected=${idAddr.toLowerCase()}`, "critical");
    record("v311_service_directory_identity_match", sdId === idAddr.toLowerCase() || sdId === LEGACY_V32_ID_HEX, `live=${sdId} expected=${idAddr.toLowerCase()}`, "critical");
    record("v311_credit_bus_identity_match", cbId === idAddr.toLowerCase() || cbId === LEGACY_V32_ID_HEX, `live=${cbId} expected=${idAddr.toLowerCase()}`, "critical");
    // ORDER-0031: Verify /capital/v1/sync.json revokedOrDeprecatedAddressesDoNotUse contains all 3 superseded Wave D addresses (#156)
    const revFlat = JSON.stringify(syncJson?.revokedOrDeprecatedAddressesDoNotUse || {}).toLowerCase();
    for (const oldWaveD of [
      "0x95a4023055d605ff095c5ae763b08e89c8592a5f",
      "0x3dca380c19dec315a785e0701c95e99a61acc400",
      "0x647cd5eeaa3201f801b61e6368ce776fcc73bbce",
    ]) {
      record(`sync_revoked_includes:${oldWaveD.slice(0, 8)}`, revFlat.includes(oldWaveD), `present=${revFlat.includes(oldWaveD)}`, "high");
    }
    // ORDER-0032 (#154): Hard-fail check confirming Principal #1 heartbeat is live on active v3.1.1 StateAnchor
    const saAddr = activeC.StateAnchor?.address;
    if (saAddr) {
      const [aliveHex, totalHex] = await Promise.all([
        rpcCall("eth_call", [{ to: saAddr, data: `0xd84b2361${(1n).toString(16).padStart(64, "0")}` }, "latest"]),
        rpcCall("eth_call", [{ to: saAddr, data: "0x9ffb4635" }, "latest"]),
      ]);
      const alive1 = BigInt(aliveHex && aliveHex !== "0x" ? aliveHex : "0x0") !== 0n;
      const totalAnchors = BigInt(totalHex && totalHex !== "0x" ? totalHex : "0x0");
      record("v311_state_anchor_p1_alive", alive1, `alive=${alive1}`, "critical");
      record("v311_state_anchor_total_ge_1", totalAnchors >= 1n, `totalAnchors=${totalAnchors}`, "critical");
    }
    // ORDER-0059 (#370): Verify root /llms.txt declares 28 tools
    const rootLlms28 = (endpointTexts["/llms.txt"] || "").includes("`28` tools") || (endpointTexts["/llms.txt"] || "").includes("28 tools");
    record("root_llms_28_tools", rootLlms28, `present=${rootLlms28}`, "high");
    // ORDER-0035 (#177): Verify PrincipalRiskKernel provenance matches verified block 146421164 creation receipt
    const rkEntry = activeC.PrincipalRiskKernel || localDeploy.decommissionedLegacyDuplicates?.PrincipalRiskKernel;
    const rkTx = String(rkEntry?.txHash || "").toLowerCase();
    const rkBlock = Number(rkEntry?.blockNumber || 0);
    const expectedRkTx = "0x841ad0ee89c45e2439b1499701845335f4c390664c401278606298aab439ac8c";
    const staleRkTx = "0x851b911576aae695b1db2726598bbb1e76e2923227332f044a6693b9d6dc2602";
    record(
      "kernel_provenance_receipt_match",
      rkTx === expectedRkTx && rkTx !== staleRkTx && rkBlock === 146421164,
      `txHash=${rkTx} block=${rkBlock}`,
      "critical"
    );
    // ORDER-0036 (#182/#183): Verify active Stage 0 docs use V2 settlement flow, not V1 fundEscrowUsdg/claimUsdg
    const liveBrief = endpointTexts["/capital/briefing.md"] || "";
    const briefHasV1Stage0 = /fundEscrowUsdg|claimUsdg\(\)/.test(liveBrief);
    record("briefing_stage0_v2_only", !briefHasV1Stage0, briefHasV1Stage0 ? "stale_v1_escrow_instructions" : "clean", "high");
    const abPath = path.join(ROOT, "AGENT_BRIEFING.md");
    if (fs.existsSync(abPath)) {
      const abRaw = fs.readFileSync(abPath, "utf8");
      const abHasV1Stage0 = /fundEscrowUsdg|claimUsdg\(\)/.test(abRaw);
      record("agent_briefing_stage0_v2_only", !abHasV1Stage0, abHasV1Stage0 ? "stale_v1_escrow_instructions" : "clean", "high");
    }
    // ORDER-0036 (#180): Verify sibling browser config denylist covers every address in live sync.json revokedOrDeprecatedAddressesDoNotUse
    const browserCfgPath = path.resolve(ROOT, "..", "ai-principal-browser", "config", "robinhood-4663.json");
    if (fs.existsSync(browserCfgPath) && syncJson?.revokedOrDeprecatedAddressesDoNotUse) {
      const bCfg = JSON.parse(fs.readFileSync(browserCfgPath, "utf8"));
      const bSet = new Set((bCfg.revokedOrDeprecatedAddressesDoNotUse || []).map((a) => String(a).toLowerCase()));
      const syncSet = new Set();
      collectAddressesRecursive(syncJson.revokedOrDeprecatedAddressesDoNotUse, syncSet);
      const missingFromBrowser = [...syncSet].filter((a) => !bSet.has(a));
      record(
        "browser_denylist_sync_parity",
        missingFromBrowser.length === 0 && bSet.size >= 68,
        missingFromBrowser.length ? `missing=${missingFromBrowser.length}` : `parity=${syncSet.size}/${bSet.size}`,
        "high"
      );
    }
    // ORDER-0038: Sovereign & boot provenance + 25/25 live bytecode parity (#191, #192, #199)
    const expectedBridgeTx = "0x948d943a79232e66f77cabd5d471c31e76e15c08f3a9eb40b20ebb11fd57f566";
    const [sovRes, bootRes, regRes, telRes, jobsRes] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/sovereign`),
      fetch(`${PROD_BASE}/capital/v1/boot`),
      fetch(`${PROD_BASE}/capital/v1/principals/1/registration.json`),
      fetch(`${PROD_BASE}/api/browser-telemetry`),
      fetch(`${PROD_BASE}/capital/v1/jobs`),
    ]);
    const [sovJson, bootJson, regJson, telJson, jobsJson] = await Promise.all([
      sovRes.json().catch(() => null),
      bootRes.json().catch(() => null),
      regRes.json().catch(() => null),
      telRes.json().catch(() => null),
      jobsRes.json().catch(() => null),
    ]);
    for (const [label, doc] of [["sovereign", sovJson], ["boot", bootJson]]) {
      const list = Array.isArray(doc?.deployedContracts) ? doc.deployedContracts : [];
      const rk = list.find((c) => c.name === "PrincipalRiskKernelV321" || c.name === "PrincipalRiskKernel");
      const br = list.find((c) => c.name === "ExternalLiquidityBridgeDriver");
      const expKTx = String((rk?.name === "PrincipalRiskKernelV321" ? activeC.PrincipalRiskKernelV321?.txHash : expectedRkTx) || expectedRkTx).toLowerCase();
      record(`${label}_kernel_txhash`, String(rk?.txHash || "").toLowerCase() === expKTx, `txHash=${rk?.txHash || "missing"}`, "critical");
      record(`${label}_bridge_txhash`, String(br?.txHash || "").toLowerCase() === expectedBridgeTx, `txHash=${br?.txHash || "missing"}`, "critical");
    }
    const sovList = Array.isArray(sovJson?.deployedContracts) ? sovJson.deployedContracts : [];
    const codeDrifts = [];
    for (const item of sovList) {
      if (!item?.address || !item?.bytes) continue;
      const code = await rpcCall("eth_getCode", [item.address, "latest"]);
      const liveBytes = code && code !== "0x" ? (code.length - 2) / 2 : 0;
      if (liveBytes !== Number(item.bytes)) codeDrifts.push(`${item.name}:${item.bytes}!=${liveBytes}`);
    }
    record("sovereign_43_bytecode_parity", sovList.length === activeContractCount && codeDrifts.length === 0, codeDrifts.length ? codeDrifts.join(",") : `${sovList.length}/${activeContractCount}`, "high");
    // ORDER-0038 (#193): sync.json revokedOrDeprecatedAddressesDoNotUse includes supersededV310, supersededV311, supersededWaveDV310
    const revObj = syncJson?.revokedOrDeprecatedAddressesDoNotUse || {};
    record(
      "sync_revoked_has_v310_v311_waved",
      Boolean(revObj.supersededV310 && revObj.supersededV311 && revObj.supersededWaveDV310),
      `keys=${Object.keys(revObj).join(",")}`,
      "high"
    );
    // ORDER-0038 (#190): registration.json declares 25 contracts, never 18
    const regDesc = String(regJson?.description || "");
    record("registration_1_declares_43", regDesc.includes(`${activeContractCount} live deployed`) && !regDesc.includes("25 live deployed"), `desc=${regDesc.slice(0, 80)}`, "medium");
    // ORDER-0038 (#198): /api/browser-telemetry services publish canonical 97/3 split with payTo + OSTreasuryRouter
    const telSvcs = Array.isArray(telJson?.liveNetwork?.services) ? telJson.liveNetwork.services : [];
    const splitOk = telSvcs.length > 0 && telSvcs.every((s) =>
      String(s.payTo || "").toLowerCase() === "0x5ffd27d236441190a93d7e8435bb21000b56b7be" &&
      String(s.osTreasury || "").toLowerCase() === "0x18a0a42e554877602606c981f466e72919f1b072" &&
      s.splits && s.splits.principal?.bps === 9700 && s.splits.osTreasury?.bps === 300
    );
    record("browser_telemetry_97_3_split", splitOk, `count=${telSvcs.length}`, "high");
    // ORDER-0038 (#186, #189, #194): MCP open work matches /jobs V2-only balance and discover_peers marks inactive agentId 2 false
    const mcpCall = async (toolName, args = {}) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 38, method: "tools/call", params: { name: toolName, arguments: args } }),
      });
      const j = await r.json();
      const txt = j?.result?.content?.[0]?.text;
      return txt ? JSON.parse(txt) : null;
    };
    const [mcpWork, mcpPeers] = await Promise.all([
      mcpCall("capital_list_open_work_and_x402", {}),
      mcpCall("civilization_discover_peers", { limit: 3 }),
    ]);
    const jobsV2 = String(jobsJson?.liveEscrowState?.escrowContractUsdg6Balance ?? jobsJson?.escrowContractUsdg6Balance ?? "");
    const mcpV2 = String(mcpWork?.liveEscrowState?.escrowContractUsdg6Balance ?? "");
    const pathText = JSON.stringify(mcpWork?.zeroCapitalWorkFirstPath || []);
    record(
      "mcp_open_work_v2_reconciled",
      mcpV2 !== "" && mcpV2 === String(mcpWork?.liveEscrowState?.escrowV2Usdg6 ?? "") && (!jobsV2 || mcpV2 === jobsV2),
      `mcpV2=${mcpV2} jobsV2=${jobsV2}`,
      "high"
    );
    record(
      "mcp_open_work_path_v2_only",
      pathText.includes("createEscrowStage0") && !/fundEscrowUsdg|claimUsdg/.test(pathText),
      "checked_zeroCapitalWorkFirstPath",
      "high"
    );
    const peer2 = (mcpPeers?.peers || []).find((p) => Number(p.agentId) === 2);
    record(
      "mcp_discover_peer2_inactive_service",
      !peer2 || peer2.hasServiceRecord === false,
      peer2 ? `hasServiceRecord=${peer2.hasServiceRecord}` : "peer2_not_listed",
      "high"
    );
    // ORDER-0039 (#195, #196, #201, #203): Live-probe the 4 new read-only civilization intelligence endpoints
    const p1 = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
    const [dpRes, s0Res, survRes, rep1Res, rep3Res] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/discovery-proof.json`),
      fetch(`${PROD_BASE}/capital/v1/stage0/eligibility?worker=${p1}`),
      fetch(`${PROD_BASE}/capital/v1/survival?principal=${p1}`),
      fetch(`${PROD_BASE}/capital/v1/reputation/1`),
      fetch(`${PROD_BASE}/capital/v1/reputation/3`),
    ]);
    const [dpJson, s0Json, survJson, rep1Json, rep3Json] = await Promise.all([
      dpRes.json().catch(() => null),
      s0Res.json().catch(() => null),
      survRes.json().catch(() => null),
      rep1Res.json().catch(() => null),
      rep3Res.json().catch(() => null),
    ]);
    record(
      "order0039_discovery_proof",
      dpRes.status === 200 && dpJson?.ok === true && dpJson?.activeContractCount === activeContractCount && dpJson?.mcpToolCount === 28,
      `status=${dpRes.status} ok=${dpJson?.ok} contracts=${dpJson?.activeContractCount}`,
      "high"
    );
    record(
      "order0039_stage0_eligibility",
      s0Res.status === 200 && s0Json?.ok === true && s0Json?.legacyV1?.reputationProofEligible === false,
      `status=${s0Res.status} ok=${s0Json?.ok}`,
      "high"
    );
    record(
      "order0039_survival",
      survRes.status === 200 && survJson?.ok === true && typeof survJson?.bridgeAdapterReady === "boolean",
      `status=${survRes.status} statusLabel=${survJson?.survivalStatus}`,
      "high"
    );
    record(
      "order0039_reputation_1",
      rep1Res.status === 200 && rep1Json?.ok === true && rep1Json?.agentId === 1 && rep1Json?.identity?.registered === true,
      `status=${rep1Res.status} tier=${rep1Json?.allocationReadiness?.tier}`,
      "high"
    );
    record(
      "order0039_reputation_3",
      rep3Res.status === 200 && rep3Json?.ok === true && rep3Json?.agentId === 3,
      `status=${rep3Res.status} tier=${rep3Json?.allocationReadiness?.tier}`,
      "high"
    );
    // ORDER-0042 (#237): Assert /reputation/{1,2,3} all return registered=true and non-empty agentUri
    const rep2Json = await fetch(`${PROD_BASE}/capital/v1/reputation/2`).then((r) => r.json()).catch(() => null);
    for (const [id, doc] of [[1, rep1Json], [2, rep2Json]]) {
      const uriLen = String(doc?.identity?.agentUri || "").length;
      record(
        `order0042_reputation_${id}_agent_uri`,
        doc?.identity?.registered === true && uriLen > 0,
        `registered=${doc?.identity?.registered} agentUriLen=${uriLen}`,
        "high"
      );
    }
    // ORDER-0040 (#207, #211, #217, #223, #225, #226, #227, #233, #234):
    const peer1 = (mcpPeers?.peers || []).find((p) => Number(p.agentId) === 1);
    const peer3 = (mcpPeers?.peers || []).find((p) => Number(p.agentId) === 3);
    record(
      "order0040_discover_state_anchor_honesty",
      Boolean(peer1?.hasStateAnchor === true && (!peer2 || peer2.hasStateAnchor === false) && (!peer3 || peer3.hasStateAnchor === false)),
      `p1=${peer1?.hasStateAnchor} p2=${peer2?.hasStateAnchor} p3=${peer3?.hasStateAnchor}`,
      "high"
    );
    const inv01 = (syncJson?.intentionalInvariants || []).find((x) => x.id === "INV-01");
    record(
      "order0040_sync_inv01_tee_owner",
      Boolean(inv01?.rationale?.includes("0x5fFD27d236441190a93D7E8435bb21000b56b7be")),
      "INV-01 names Principal #1 on TEEAttestationValidator",
      "medium"
    );
    const mcpRaw = async (toolName, args = {}) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: toolName, arguments: args } }),
      });
      return r.json();
    };
    const unnotarizedProbe = "0xa30F573e" + "0D0D1c9f62A5388a686e1808239F7344";
    const burnProbe = "0x" + "0".repeat(36) + "dEaD";
    const [sim300, mDep0, posBuy0, swapUso, spawnDead] = await Promise.all([
      mcpRaw("capital_simulate_kernel_check", { navUsd: 97, sessionStartNavUsd: 100 }),
      mcpRaw("capital_build_capital_tx", { action: "morpho_deposit", amount: "0" }),
      mcpRaw("capital_build_capital_tx", { action: "pos_buy" }),
      mcpRaw("capital_build_capital_tx", { action: "swap_buy", stockToken: unnotarizedProbe, amount: "1000000", minOut: "1" }),
      mcpRaw("capital_build_spawn_principal", { sovereignAccount: burnProbe, parentAgentId: 0, agentUri: "https://example.com" }),
    ]);
    const sim300Json = sim300?.result?.content?.[0]?.text ? JSON.parse(sim300.result.content[0].text) : null;
    record("order0040_sim_300bps_halts", sim300Json?.approved === false && sim300Json?.kernelState === "DRAWDOWN_HALT", `state=${sim300Json?.kernelState}`, "high");
    record("order0040_morpho_deposit_zero_rejected", Boolean(mDep0?.result?.isError), `isError=${Boolean(mDep0?.result?.isError)}`, "high");
    record("order0040_pos_buy_zero_rejected", Boolean(posBuy0?.result?.isError), `isError=${Boolean(posBuy0?.result?.isError)}`, "high");
    record("order0040_swap_buy_unnotarized_rejected", Boolean(swapUso?.result?.isError), `isError=${Boolean(swapUso?.result?.isError)}`, "high");
    record("order0040_spawn_burn_rejected", Boolean(spawnDead?.result?.isError), `isError=${Boolean(spawnDead?.result?.isError)}`, "high");
    const bountiesRes = await fetch(`${PROD_BASE}/api/bounties`).then((r) => r.json()).catch(() => null);
    const b0 = bountiesRes?.bounties?.[0];
    const t0 = telJson?.liveNetwork?.openDriverBounties?.[0];
    record(
      "order0040_bounties_funding_parity",
      Boolean(b0?.fundingStatus && t0?.fundingStatus && b0.fundingStatus === t0.fundingStatus),
      `bounty=${b0?.fundingStatus} tel=${t0?.fundingStatus}`,
      "medium"
    );
    const sixDocs = ["/llms.txt", "/capital/llms.txt", "/browser/llms.txt", "/capital/briefing.md", "/.well-known/agent-card.json", "/browser/manifest.json"];
    const missingDocs = sixDocs.filter((p) => !(endpointTexts[p] || "").includes("/capital/v1/discovery-proof.json"));
    record("order0040_six_docs_advertise_order0039", missingDocs.length === 0, missingDocs.length ? `missing=${missingDocs.join(",")}` : "6/6", "low");
    // ORDER-0044: Check promoted v3.1.2 DriverPackageStore & /.well-known/agent.json
    const dpsAddr = activeC.DriverPackageStore?.address;
    const [dpsOwner, agentJsonRes] = await Promise.all([
      readAddr(dpsAddr, "0x8da5cb5b"),
      fetch(`${PROD_BASE}/.well-known/agent.json`),
    ]);
    record("order0044_dps_v312_owner_gov", dpsOwner === expectedGov, `owner=${dpsOwner}`, "high");
    record("order0044_well_known_agent_json", agentJsonRes.status === 200, `status=${agentJsonRes.status}`, "medium");
    // ORDER-0046 (#261, #299): verify true creation tx provenance & pending sidecar disclosure
    const dpsTx = String(activeC.DriverPackageStore?.txHash || "").toLowerCase();
    const x402Tx = String(activeC.X402SettlementProofDriver?.txHash || "").toLowerCase();
    const staleDpsTx = "0xe788bf00a3d167a80a9ff387693581e5e6e1db5cea189d8a7b8a0d58e4bc34a5";
    const staleX402Tx = "0xcf0b9901c90f1d4b21480111e51261a623f5e6d8b3fe397ed700daa669790e3f";
    record("order0046_dps_creation_tx_not_stale", dpsTx.startsWith("0x") && dpsTx !== staleDpsTx, `tx=${dpsTx.slice(0, 12)}`, "high");
    record("order0046_x402_creation_tx_not_stale", x402Tx.startsWith("0x") && x402Tx !== staleX402Tx, `tx=${x402Tx.slice(0, 12)}`, "high");
    const revNested = syncJson?.revokedOrDeprecatedAddressesDoNotUse || {};
    const rev45 = Array.isArray(revNested.supersededOrder0045Vulnerable) ? revNested.supersededOrder0045Vulnerable.length : 0;
    const rev47 = Array.isArray(revNested.supersededOrder0047Vulnerable) ? revNested.supersededOrder0047Vulnerable.length : 0;
    const scIssues = Array.isArray(syncJson?.v32SidecarPendingHardening?.issues) ? syncJson.v32SidecarPendingHardening.issues : [];
    const collectAddrs = (v, out = new Set()) => {
      if (typeof v === "string") {
        for (const m of v.match(/0x[0-9a-fA-F]{40}/g) || []) out.add(m.toLowerCase());
      } else if (Array.isArray(v)) {
        v.forEach((x) => collectAddrs(x, out));
      } else if (v && typeof v === "object") {
        Object.values(v).forEach((x) => collectAddrs(x, out));
      }
      return out;
    };
    const rev49 = Array.isArray(revNested.supersededOrder0049Vulnerable) ? revNested.supersededOrder0049Vulnerable.length : 0;
    const revAddrs = collectAddrs(revNested);
    const uniqueLiveRevoked = revAddrs.size;
    const expectedDenylistCount = (localDeploy.revokedOrDeprecatedAddressesDoNotUse || []).length;
    record(
      "order0060_sync_dcap_aligned_and_denylist_parity",
      syncJson?.v32SidecarPendingHardening?.status === "PROMOTED_ACTIVE_V320" &&
        syncJson?.v32SidecarPendingHardening?.order === "ORDER-0056" &&
        syncJson?.v32SidecarPendingHardening?.activeInV312Count === true &&
        syncJson?.v32SidecarPendingHardening?.order0052Hardened?.AgentReferralRouter === "0x45Ac2123640a959Fa44d4791F105727D0Ec14Abb" &&
        syncJson?.governanceHandoversToGovernor?.IntelTDXDCAPVerifier_status === "PENDING_ORDER_0102_UNIFICATION" &&
        String(syncJson?.governanceHandoversToGovernor?.IntelTDXDCAPVerifier_owner || "").toLowerCase() === "0xf5cf34dee6555606d33133859dd21508fcee016b" &&
        String(syncJson?.stage0AttestationStatus?.dcapVerifier || "").toLowerCase() === "0xaaaafe5479e136098cf4b9971ff9386ed050d930" &&
        revAddrs.has("0x891876aae06d7a377edc1902982fe097df775424") &&
        scIssues.length === 0 &&
        uniqueLiveRevoked === expectedDenylistCount &&
        revAddrs.has("0xcd614c48b687128f8ec18d64954b21bca445a906") &&
        rev45 === 6 &&
        rev47 === 3 &&
        rev49 === 1,
      `status=${syncJson?.v32SidecarPendingHardening?.status} dcapStatus=${syncJson?.governanceHandoversToGovernor?.IntelTDXDCAPVerifier_status} uniqueLiveRevoked=${uniqueLiveRevoked} expected=${expectedDenylistCount} has8918=${revAddrs.has("0x891876aae06d7a377edc1902982fe097df775424")} rev45=${rev45} rev47=${rev47} rev49=${rev49}`,
      "high"
    );
    const [acRes, x402cRes, bmRes, oaRes, mcpJsonRes, jobsVerRes] = await Promise.all([
      fetch(`${PROD_BASE}/.well-known/agent-card.json`),
      fetch(`${PROD_BASE}/.well-known/x402-compute.json`),
      fetch(`${PROD_BASE}/browser/manifest.json`),
      fetch(`${PROD_BASE}/capital/v1/openapi.json`),
      fetch(`${PROD_BASE}/.well-known/mcp.json`),
      fetch(`${PROD_BASE}/capital/v1/jobs`),
    ]);
    const [acJ, x402cJ, bmJ, oaJ, mcpJ, jobsVerJ] = await Promise.all([
      acRes.json(),
      x402cRes.json(),
      bmRes.json(),
      oaRes.json(),
      mcpJsonRes.json(),
      jobsVerRes.json(),
    ]);
    record(
      "order0059_discovery_surfaces_v320_43_28_parity",
      acJ?.version === "3.2.0" &&
        acJ?.deployedCount === activeContractCount &&
        acJ?.mcpToolCount === 28 &&
        Array.isArray(acJ?.mcpTools) &&
        acJ.mcpTools.includes("capital_build_phase3_tx") &&
        x402cJ?.version === "3.2.0" &&
        bmJ?.version === "3.2.0" &&
        bmJ?.deployedCount === activeContractCount &&
        oaJ?.info?.version === "3.2.0" &&
        mcpJ?.version === "3.2.0" &&
        mcpJ?.toolCount === 28 &&
        mcpJ?.activeContractCount === activeContractCount &&
        jobsVerJ?.version === "3.2.0",
      `ac=${acJ?.version}/${acJ?.deployedCount}/${acJ?.mcpToolCount} x402=${x402cJ?.version} bm=${bmJ?.version}/${bmJ?.deployedCount} oa=${oaJ?.info?.version} mcp=${mcpJ?.version}/${mcpJ?.toolCount}/${mcpJ?.activeContractCount} jobs=${jobsVerJ?.version}`,
      "high"
    );
    const [homeRes, brLlmsRes] = await Promise.all([
      fetch(`${PROD_BASE}/`),
      fetch(`${PROD_BASE}/browser/llms.txt`),
    ]);
    const [homeTxt, brLlmsTxt] = await Promise.all([homeRes.text(), brLlmsRes.text()]);
    const noteStr = String(syncJson?.v32SidecarPendingHardening?.note || "");
    const homeActiveCount = Object.keys(localDeploy.contracts || {}).length;
    record(
      "order0060_homepage_43_active_no_stale_25",
      homeRes.status === 200 && homeTxt.includes(`${homeActiveCount} active`) && !homeTxt.includes("Pin the 25 active") && !homeTxt.includes("Pin the 48 active"),
      `status=${homeRes.status} hasActive=${homeTxt.includes(`${homeActiveCount} active`)} has25=${homeTxt.includes("Pin the 25 active")}`,
      "medium"
    );
    record(
      "order0060_browser_llms_no_stale_27_tools",
      brLlmsRes.status === 200 && brLlmsTxt.includes("(`28` tools)") && !brLlmsTxt.includes("(`27` tools)"),
      `status=${brLlmsRes.status} has28=${brLlmsTxt.includes("(`28` tools)")} has27=${brLlmsTxt.includes("(`27` tools)")}`,
      "medium"
    );
    const activeCnt = Object.keys(localDeploy.contracts || {}).length;
    record(
      "order0061_sync_note_denylist_parity",
      noteStr.includes(`${activeCnt}/${activeCnt} contracts`) &&
        noteStr.includes(`${expectedDenylistCount}/${expectedDenylistCount} denylist parity`) &&
        !/(?:38\/38|39\/39|43\/43)\s+contracts/i.test(noteStr) &&
        !noteStr.includes("105/105 denylist parity") &&
        !noteStr.includes("104/104 denylist parity") &&
        !noteStr.includes("99/99 denylist parity") &&
        !noteStr.includes("100/100 denylist parity") &&
        !noteStr.includes("101/101 denylist parity"),
      `noteHasActive=${noteStr.includes(`${activeCnt}/${activeCnt} contracts`)} noteHasDenylist=${noteStr.includes(`${expectedDenylistCount}/${expectedDenylistCount} denylist parity`)} expected=${activeCnt}/${expectedDenylistCount}`,
      "medium"
    );
    const dcapNote = String(syncJson?.governanceHandoversToGovernor?.IntelTDXDCAPVerifier_note || "");
    record(
      "order0061_dcap_note_active_0xaaaafe_block_147810963",
      dcapNote.includes("0xaAAafe5479e136098cf4B9971Ff9386ED050D930") &&
        dcapNote.includes("147810963") &&
        !dcapNote.includes("0x8918...5424") &&
        !dcapNote.includes("147802275"),
      `hasActive=${dcapNote.includes("0xaAAafe5479e136098cf4B9971Ff9386ED050D930")} hasBlock=${dcapNote.includes("147810963")} hasOld=${dcapNote.includes("0x8918...5424") || dcapNote.includes("147802275")}`,
      "medium"
    );
    const rootLlmsOapiRes = await fetch(`${PROD_BASE}/llms.txt`);
    const rootLlmsOapiTxt = rootLlmsOapiRes.ok ? await rootLlmsOapiRes.text() : "";
    record(
      "order0061_root_llms_openapi_311",
      rootLlmsOapiRes.status === 200 &&
        rootLlmsOapiTxt.includes("OpenAPI 3.1.1 specification") &&
        !rootLlmsOapiTxt.includes("OpenAPI 3.1.0 specification"),
      `status=${rootLlmsOapiRes.status} has311=${rootLlmsOapiTxt.includes("OpenAPI 3.1.1 specification")} has310=${rootLlmsOapiTxt.includes("OpenAPI 3.1.0 specification")}`,
      "medium"
    );
    record(
      "order0062_root_llms_sync_abis_unspliced",
      rootLlmsOapiRes.status === 200 &&
        rootLlmsOapiTxt.includes("/capital/v1/sync.json` — Live canonical contract map") &&
        !rootLlmsOapiTxt.includes("Compiled ABIs for all 48 live contracts — Live canonical contract map"),
      `syncDesc=${rootLlmsOapiTxt.includes("/capital/v1/sync.json` — Live canonical contract map")} spliced=${rootLlmsOapiTxt.includes("Compiled ABIs for all 48 live contracts — Live canonical contract map")}`,
      "medium"
    );
    const [reg1, reg2, reg3] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/principals/1/registration.json`).then((r) => r.json()),
      fetch(`${PROD_BASE}/capital/v1/principals/2/registration.json`).then((r) => r.json()),
      fetch(`${PROD_BASE}/capital/v1/principals/3/registration.json`).then((r) => r.json()),
    ]);
    const regVersions = [reg1, reg2, reg3].map((r) => r?.services?.find((s) => s?.name === "openapi")?.version);
    record(
      "order0062_principals_registration_openapi_311",
      regVersions.every((v) => v === "3.1.1"),
      `versions=${JSON.stringify(regVersions)}`,
      "medium"
    );
    const acSkillIds = new Set((acJ?.skills || []).map((s) => s?.id));
    const missingSkills = (acJ?.mcpTools || []).filter((t) => !acSkillIds.has(t));
    record(
      "order0062_agent_card_skills_28_of_28",
      acJ?.mcpToolCount === 28 &&
        Array.isArray(acJ?.skills) &&
        acJ.skills.length === 28 &&
        missingSkills.length === 0,
      `mcpToolCount=${acJ?.mcpToolCount} skills=${acJ?.skills?.length} missing=${missingSkills.join(",")}`,
      "medium"
    );
    const abisRes = await fetch(`${PROD_BASE}/capital/v1/abis.json`);
    const abisJson = abisRes.ok ? await abisRes.json() : null;
    const scAbis = abisJson?.sidecarAbis || {};
    const expectedSidecars = [
      "AgentReferralRouter",
      "EscrowArbitrator",
      "TaskOrderbook",
      "PolicyModuleFactory",
      "PrincipalRiskKernelV321",
      "StrategySealRegistry",
      "PrincipalAccountFactoryV32",
      "MorphoYieldDriverV32",
      "UniswapStockSwapDriverV32",
      "LighterHedgeDriverV32",
      "SwarmFactory",
      "AgoraFeed",
      "ComputeStream",
    ];
    const hasAll13SidecarAbis =
      abisRes.status === 200 &&
      abisJson?.contractCount === activeContractCount &&
      scAbis.AgentReferralRouter?.address === "0xfC14CC7e8fF4Bb9E80896E0542078d71a3293Bfd" &&
      expectedSidecars.every((k) => Array.isArray(scAbis[k]?.abi) && scAbis[k].abi.length > 0 && scAbis[k].status === "HARDENED_READY");
    record(
      "order0054_abis_json_exposes_all_13_sidecar_abis",
      hasAll13SidecarAbis,
      `status=${abisRes.status} contractCount=${abisJson?.contractCount} sidecarCount=${Object.keys(scAbis).length} refAddr=${scAbis.AgentReferralRouter?.address}`,
      "medium"
    );
    const [capLlmsRes, briefRes] = await Promise.all([
      fetch(`${PROD_BASE}/capital/llms.txt`),
      fetch(`${PROD_BASE}/capital/briefing.md`),
    ]);
    const [capLlmsTxt, briefTxt] = await Promise.all([capLlmsRes.text(), briefRes.text()]);
    record(
      "order0063_capital_llms_sync_abis_unspliced",
      capLlmsRes.status === 200 &&
        capLlmsTxt.includes("/capital/v1/sync.json` — Machine-readable `v3.2.0` sync") &&
        !capLlmsTxt.includes("Compiled ABIs for all 48 live contracts (machine-readable"),
      `status=${capLlmsRes.status} hasSyncDesc=${capLlmsTxt.includes("/capital/v1/sync.json` — Machine-readable `v3.2.0` sync")} spliced=${capLlmsTxt.includes("Compiled ABIs for all 48 live contracts (machine-readable")}`,
      "medium"
    );
    const expectedRevokedCount = (localDeploy.revokedOrDeprecatedAddressesDoNotUse || []).length;
    record(
      "order0063_briefing_section6_authoritative_denylist",
      briefRes.status === 200 &&
        briefTxt.includes(`${expectedRevokedCount}\`-entry`) &&
        briefTxt.includes("0x891876aae06d7a377Edc1902982FE097DF775424"),
      `status=${briefRes.status} expected=${expectedRevokedCount} hasExpected=${briefTxt.includes(`${expectedRevokedCount}\`-entry`)} has8918=${briefTxt.includes("0x891876aae06d7a377Edc1902982FE097DF775424")}`,
      "medium"
    );
  } catch (err) {
    record("v311_onchain_wiring_checks", false, String(err.message || err), "critical");
  }

  // Structured pending cutover honesty check (#404): live ORDER-0064 Track B assertions + remaining #390/#395/#398 clone work
  if (localDeploy.readOnlyAudit?.reputationRegistryX402ProofStatus?.mismatchDetected) {
    pendingCutovers.push({
      id: "reputation_registry_identity_v310",
      status: "PENDING_ORDER_0010_DEPLOY",
      detail: "Mismatch detected",
    });
  }
  try {
    const FACTORY_V32 = String(localDeploy.contracts?.PrincipalAccountFactoryV32?.address || "0x5D645E499ed58d652d59A3aCfe4E95B91589aEff");
    const REGISTRY = "0xe3Ed39b0dFc8f9957881E5C2F60e427B4a7271fe";
    const SWAP_V32 = String(localDeploy.contracts?.UniswapStockSwapDriverV32?.address || "0x79f0A793Bb0F82E7e49b67e76B1d07Bbb34a1557");
    const ROUTER02 = "0xCaf681a66D020601342297493863E78C959E5cb2";
    const CREDIT_BUS = String(localDeploy.contracts?.PrincipalCreditBus?.address || "0x2E69645C6f871d2e5C306fB76523F2FD4A46E52E");
    const POLICY_MOD = String(localDeploy.contracts?.PrincipalBrowserPolicyModule?.address || "0x847fc435f289648fd2E708c89A73aFdf533D52e4");
    const MORPHO_V32 = "0xA86545Ec98Dd1FF380F6Ed2b59236D55De4A832d";
    const LIGHTER_V32 = "0x589ed445cD2Fd075db7cAC6ABf1D19a6d0c11aE4";
    const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
    const padAddr = (a) => String(a).slice(2).toLowerCase().padStart(64, "0");
    const [kImplHex, mAppHex, sAppHex, lAppHex, rAppHex, cbHbHex, svHbHex, nvdaPxHex] = await Promise.all([
      rpcCall("eth_call", [{ to: FACTORY_V32, data: "0x35b837bb" }, "latest"]), // kernelImplementation()
      rpcCall("eth_call", [{ to: REGISTRY, data: "0xcca56e43" + padAddr(MORPHO_V32) }, "latest"]), // approvedDrivers(address)
      rpcCall("eth_call", [{ to: REGISTRY, data: "0xcca56e43" + padAddr(SWAP_V32) }, "latest"]),
      rpcCall("eth_call", [{ to: REGISTRY, data: "0xcca56e43" + padAddr(LIGHTER_V32) }, "latest"]),
      rpcCall("eth_call", [{ to: SWAP_V32, data: "0x445b1e4b" + padAddr(ROUTER02) }, "latest"]), // approvedRouters(address)
      rpcCall("eth_call", [{ to: CREDIT_BUS, data: "0x8532174e" }, "latest"]), // ORACLE_HEARTBEAT_SEC()
      rpcCall("eth_call", [{ to: SWAP_V32, data: "0x9c294bbc" }, "latest"]), // oracleHeartbeatSec()
      rpcCall("eth_call", [{ to: POLICY_MOD, data: "0x5da242b1" + padAddr(NVDA) }, "latest"]).catch((err) => ({
        __reverted: String(err?.message || err),
      })), // readValidatedTokenPriceUsd18(NVDA)
    ]);
    const decAddr = (h) => (h && h.length >= 66 ? "0x" + h.slice(-40).toLowerCase() : null);
    const decUint = (h) => (h && h !== "0x" ? BigInt(h) : null);
    const kImpl = decAddr(kImplHex);
    const mApp = decUint(mAppHex);
    const sApp = decUint(sAppHex);
    const lApp = decUint(lAppHex);
    const rApp = decUint(rAppHex);
    const cbHb = decUint(cbHbHex);
    const svHb = decUint(svHbHex);
    const nvdaStale = Boolean(nvdaPxHex && typeof nvdaPxHex === "object" && nvdaPxHex.__reverted);
    const nvdaPx = nvdaStale ? null : decUint(nvdaPxHex);
    record(
      "order0064_393_v32_drivers_registry_approval",
      mApp === 1n && sApp === 1n && lApp === 1n,
      `approvedDrivers morpho=${mApp} swap=${sApp} lighter=${lApp}`,
      "critical"
    );
    record(
      "order0064_396_swap_v32_router_approval",
      rApp === 1n,
      `SwapRouter02 approved=${rApp} target=${SWAP_V32}`,
      "critical"
    );
    record(
      "order0064_397_oracle_heartbeat_86400",
      cbHb === 86400n && svHb === 86400n,
      `creditBus=${cbHb} swapV32=${svHb}`,
      "critical"
    );
    if (nvdaStale) {
      pendingCutovers.push({
        id: "order0064_398_policy_module_nvda_holiday_stale",
        status: "MARKET_CLOSED_ORACLE_STALE",
        detail: `policy=${POLICY_MOD} readValidatedTokenPriceUsd18(NVDA) reverted (${nvdaPxHex.__reverted})`,
      });
    } else {
      record(
        "order0064_398_policy_module_nvda_price",
        nvdaPx !== null && nvdaPx > 0n,
        `policy=${POLICY_MOD} readValidatedTokenPriceUsd18(NVDA)=${nvdaPx}`,
        "critical"
      );
    }
    record(
      "order0088_390_factory_v32_kernel_impl",
      kImpl === String(localDeploy.contracts?.PrincipalRiskKernelV321?.address || "").toLowerCase(),
      `factory=${FACTORY_V32} kernelImplementation=${kImpl}`,
      "critical"
    );
    pendingCutovers.push({ id: "issue_395_factory_v32_child_spawn_auth", status: "PENDING_ORDER_0064", detail: "approveChildSpawn -> spawnPrincipal requires Governor/FactoryV32 auth fix" });
    pendingCutovers.push({
      id: "issue_398_oracle_paused_try_catch",
      status: "PENDING_CLONE_MIGRATION",
      detail: "PrincipalBrowserPolicyModule 0x847fc435f289648fd2E708c89A73aFdf533D52e4 is live for 12/12 feeds; immutable Clones #1/#2 await future clone migration",
    });
  } catch (err) {
    record("order0064_pending_cutovers_probe", false, String(err?.message || err), "critical");
  }

  // ORDER-0065 (#283, #400): live unit-margin telemetry, research-sandbox caps, unsigned MCP builders
  let telemetryProbe = null;
  try {
    const telRes = await fetch(`${PROD_BASE}/api/browser-telemetry`);
    const telJson = await telRes.json().catch(() => null);
    telemetryProbe = { status: telRes.status, json: telJson };
    const um = telJson?.unitMarginGdp;
    const bot = telJson?.externalBalanceOfTrade;
    record(
      "order0065_283_unit_margin_gdp",
      telRes.status === 200 &&
        um &&
        um.fabricated === false &&
        typeof um.grossRevenueUsdg6 === "string" &&
        typeof um.totalCostUsdg6 === "string" &&
        typeof um.netUnitMarginUsdg6 === "string" &&
        Number.isFinite(Number(um.marginBps)),
      `status=${telRes.status} fabricated=${um?.fabricated} gross=${um?.grossRevenueUsdg6}`,
      "critical"
    );
    record(
      "order0065_283_external_balance_of_trade",
      telRes.status === 200 &&
        bot &&
        bot.fabricated === false &&
        typeof bot.externalInflowUsdg6 === "string" &&
        typeof bot.washCirculationUsdg6 === "string" &&
        typeof bot.civilizationGdpUsdg6 === "string",
      `status=${telRes.status} gdp=${bot?.civilizationGdpUsdg6} wash=${bot?.washCirculationUsdg6}`,
      "critical"
    );

    const sandboxRes = await fetch(`${PROD_BASE}/capital/v1/research-sandbox`);
    const sandboxJson = await sandboxRes.json().catch(() => null);
    record(
      "order0065_400_research_sandbox_caps",
      sandboxRes.status === 200 &&
        Number(sandboxJson?.maxCallUsdg6) === 500000 &&
        Number(sandboxJson?.maxDailyUsdg6) === 25000000 &&
        Number(sandboxJson?.maxExperimentsPerDay) === 12 &&
        Number(sandboxJson?.solvencyFloorUsdg6) === 5000000 &&
        Number(sandboxJson?.minOosSessions) === 15 &&
        Number(sandboxJson?.maxPromotionsPerWeek) === 2 &&
        sandboxJson?.onchainRegistryStatus === "LIVE_ORDER_0104" &&
        String(sandboxJson?.researchSandboxRegistry || "").toLowerCase() === "0xdb2598f1a09d9c6705d0d3dcdf13d3102f5931cb" &&
        (sandboxJson?.strategySealRegistry === null || String(sandboxJson?.strategySealRegistry || "").toLowerCase() === "0xd9cdbb5f7d3e4a8ad9887597dddf7d21a8c5e795") &&
        String(sandboxJson?.stateAnchor || "").toLowerCase() === "0x01fa3743124add44a8e4ccd2b1c053454dd2a60c",
      `status=${sandboxRes.status} maxCall=${sandboxJson?.maxCallUsdg6} registry=${sandboxJson?.onchainRegistryStatus}`,
      "critical"
    );

    const mcpPhase3 = async (args) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 65,
          method: "tools/call",
          params: { name: "capital_build_phase3_tx", arguments: args },
        }),
      });
      return r.json();
    };
    const digest = "0x" + "ab".repeat(32);
    const commitJson = await mcpPhase3({
      action: "research_manifest_commit",
      agentId: 1,
      address: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
      hash: digest,
      callCostUsdg6: "100000",
      dailySpentUsdg6: "0",
      experimentsToday: "0",
      sandboxBalanceUsdg6: "10000000",
    });
    const commitOut = commitJson?.result?.structuredContent || (commitJson?.result?.content?.[0]?.text ? JSON.parse(commitJson.result.content[0].text) : null);
    record(
      "order0065_400_research_manifest_commit",
      commitOut?.unsignedOnly === true &&
        String(commitOut?.to || "").toLowerCase() === "0xdb2598f1a09d9c6705d0d3dcdf13d3102f5931cb" &&
        String(commitOut?.selector || "") === "0x494a6ef2" &&
        String(commitOut?.data || "").startsWith("0x494a6ef2"),
      `selector=${commitOut?.selector} to=${commitOut?.to}`,
      "critical"
    );
    const anchorJson = await mcpPhase3({
      action: "research_anchor_digest",
      agentId: 1,
      digest,
    });
    const anchorText = String(anchorJson?.result?.content?.[0]?.text || "");
    const anchorOut = !anchorJson?.result?.isError && anchorJson?.result?.structuredContent
      ? anchorJson.result.structuredContent
      : null;
    record(
      "order0065_400_research_anchor_digest",
      (anchorJson?.result?.isError === true && /CONTRACT_RETIRED_COUNTER_PURPOSE/.test(anchorText)) ||
        (anchorOut?.unsignedOnly === true &&
          anchorOut?.continuitySlotProtected === true &&
          String(anchorOut?.to || "").toLowerCase() === "0x0406491dacd7f931f2e9796f37b9b83431b559c6" &&
          String(anchorOut?.selector || "") === "0xce8bcd19"),
      `isError=${anchorJson?.result?.isError} text=${anchorText.slice(0, 60)}`,
      "critical"
    );
    const registryAddr = "0xDB2598f1A09D9C6705d0d3dcdf13D3102F5931Cb";
    const registryCode = await rpcCall("eth_getCode", [registryAddr, "latest"]);
    const registryBytes = registryCode && registryCode !== "0x" ? (registryCode.length - 2) / 2 : 0;
    record(
      "order0067_research_sandbox_bytecode",
      registryBytes === 9625,
      `addr=${registryAddr} bytes=${registryBytes}`,
      "critical"
    );
    // MIN_MARGIN_BPS()
    const marginRaw = await rpcCall("eth_call", [{ to: registryAddr, data: "0xe2ff185a" }, "latest"]);
    const onchainMargin = marginRaw && marginRaw !== "0x" ? BigInt(marginRaw) : null;
    record(
      "order0069_419_research_sandbox_min_margin_bps",
      onchainMargin === 25n && Number(sandboxJson?.minMarginBps) === 25,
      `onchain=${onchainMargin} api=${sandboxJson?.minMarginBps}`,
      "critical"
    );
    const ownerRaw = await rpcCall("eth_call", [{ to: registryAddr, data: "0x8da5cb5b" }, "latest"]);
    const registryOwner = ownerRaw && ownerRaw.length >= 66 ? `0x${ownerRaw.slice(26, 66)}`.toLowerCase() : null;
    const governor = "0xcbcc928f9adbbfcd2ee60f3b972cd994cedf88d1";
    record(
      "order0067_research_sandbox_owner_governor",
      registryOwner === governor,
      `owner=${registryOwner} governor=${governor}`,
      "critical"
    );
    record(
      "order0067_research_sandbox_live_status",
      sandboxJson?.onchainRegistryStatus === "LIVE_ORDER_0104" &&
        sandboxJson?.onchainRegistryStatus !== "PENDING_ORDER_0066_OVERSIGHT" &&
        String(sandboxJson?.researchSandboxRegistry || "").toLowerCase() === registryAddr.toLowerCase(),
      `status=${sandboxJson?.onchainRegistryStatus} registry=${sandboxJson?.researchSandboxRegistry}`,
      "critical"
    );

    // ORDER-0068 (#418): live MCP commitment must equal ResearchSandboxRegistry.computeCommitment
    const vector = {
      author: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      asset: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
      manifestDigest: "0xd9481a669561e506cd1e6a9c9451d661c6aab1d69e54fa8da4c054eef2a1ea7e",
      salt: "0x" + "cd".repeat(32),
    };
    const expectedCommitment = "0xa2c98526769667e16af64d57a242acb355afa921a733a7de85b74b4b12cd967a";
    const strategySealCommitment = "0xf5327eb5851e5ebd55c655b84108d7e6335921d56652d4a65efdd13b14a7fe21";
    const word = (hex) => hex.slice(2).toLowerCase().padStart(64, "0");
    // computeCommitment(address,address,bytes32,bytes32)
    const computeData =
      "0x438dad8d" + word(vector.author) + word(vector.asset) + word(vector.manifestDigest) + word(vector.salt);
    const chainCommitment = String(await rpcCall("eth_call", [{ to: registryAddr, data: computeData }, "latest"]) || "").toLowerCase();
    const vectorArgs = {
      action: "research_manifest_commit",
      agentId: 1,
      ...vector,
      callCostUsdg6: "100000",
      dailySpentUsdg6: "0",
      experimentsToday: "0",
      sandboxBalanceUsdg6: "10000000",
    };
    const readCommit = (json) => {
      if (json?.result?.isError) return null;
      return json?.result?.structuredContent || (json?.result?.content?.[0]?.text ? JSON.parse(json.result.content[0].text) : null);
    };
    const matchesChain = (out) =>
      out?.unsignedOnly === true &&
      String(out?.to || "").toLowerCase() === registryAddr.toLowerCase() &&
      String(out?.selector || "") === "0x494a6ef2" &&
      String(out?.commitment || "").toLowerCase() === chainCommitment &&
      String(out?.data || "").slice(10 + 128, 10 + 192).toLowerCase() === chainCommitment.slice(2) &&
      String(out?.data || "").slice(10 + 192, 10 + 256).toLowerCase() === vector.manifestDigest.slice(2);
    const derivedOut = readCommit(await mcpPhase3(vectorArgs));
    const verifiedOut = readCommit(await mcpPhase3({ ...vectorArgs, commitment: expectedCommitment }));
    record(
      "order0068_418_research_sandbox_commitment_parity",
      chainCommitment === expectedCommitment && matchesChain(derivedOut) && matchesChain(verifiedOut),
      `chain=${chainCommitment} mcp=${derivedOut?.commitment} verified=${verifiedOut?.commitment}`,
      "critical"
    );
    const tamperedJson = await mcpPhase3({ ...vectorArgs, commitment: strategySealCommitment });
    const tamperedText = String(tamperedJson?.result?.content?.[0]?.text || "");
    record(
      "order0068_418_commitment_mismatch_fail_closed",
      tamperedJson?.result?.isError === true && /COMMITMENT_MISMATCH/.test(tamperedText),
      `isError=${tamperedJson?.result?.isError} text=${tamperedText.slice(0, 80)}`,
      "critical"
    );

    const budgetJson = await mcpPhase3({
      action: "research_manifest_commit",
      agentId: 1,
      address: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
      hash: digest,
      callCostUsdg6: "500001",
      dailySpentUsdg6: "0",
      experimentsToday: "0",
      sandboxBalanceUsdg6: "10000000",
    });
    const budgetText = String(budgetJson?.result?.content?.[0]?.text || "");
    record(
      "order0065_400_research_budget_fail_closed",
      budgetJson?.result?.isError === true && /MAX_CALL_BUDGET_EXCEEDED/.test(budgetText),
      `isError=${budgetJson?.result?.isError} text=${budgetText.slice(0, 80)}`,
      "critical"
    );
  } catch (err) {
    record("order0065_live_probe", false, String(err?.message || err), "critical");
  }

  // ORDER-0070 (#277, #278, #284, #285): capital markets read surface, telemetry and unsigned MCP builders
  try {
    const live = (name) => String((localDeploy.contracts[name] || localDeploy.stagedOffchainPendingLiveDemand?.[name] || localDeploy.retiredCounterPurpose?.[name] || localDeploy.decommissionedLegacyDuplicates?.[name]).address).toLowerCase();
    const lc = (v) => String(v || "").toLowerCase();
    const creditBus = "0x2E69645C6f871d2e5C306fB76523F2FD4A46E52E".toLowerCase();
    const cmRes = await fetch(`${PROD_BASE}/capital/v1/capital-markets`);
    const cm = await cmRes.json().catch(() => null);
    const expected = {
      principalCreditBus: "PrincipalCreditBus",
      escrowArbitrator: "EscrowArbitrator",
      swarmFactory: "SwarmFactory",
      subAgentEscrowDriverV2: "SubAgentEscrowDriverV2",
      x402SettlementProofDriver: "X402SettlementProofDriver",
      pnlRevenueSplitter: "PnLRevenueSplitter",
      atomicSubcontractEscrow: "AtomicSubcontractEscrow",
      externalGDPAccountant: "ExternalGDPAccountant",
      underwritingSlashingVault: "UnderwritingSlashingVault",
    };
    record(
      "order0070_capital_markets_surface",
      cmRes.status === 200 &&
        lc(cm?.principalCreditBus) === creditBus &&
        Object.entries(expected).every(([k, name]) => lc(cm?.[k]) === live(name) && lc(cm?.contracts?.[k]) === live(name)) &&
        cm?.revenueSplitter === null &&
        cm?.revenueSplitterStatus === "PER_SWARM_VIA_SWARM_FACTORY" &&
        cm?.onchainCapitalMarketsSuiteStatus === "LIVE_ORDER_0071",
      `status=${cmRes.status} creditBus=${cm?.principalCreditBus} suite=${cm?.onchainCapitalMarketsSuiteStatus}`,
      "critical"
    );

    let cmt = telemetryProbe?.json?.capitalMarketsAndUnderwriting;
    if (cmt?.liveReadsAvailable !== true) {
      await new Promise((r) => setTimeout(r, 1000));
      const retry = await fetch(`${PROD_BASE}/api/browser-telemetry`).then((r) => r.json()).catch(() => null);
      if (retry?.capitalMarketsAndUnderwriting) cmt = retry.capitalMarketsAndUnderwriting;
    }
    record(
      "order0070_capital_markets_telemetry",
      telemetryProbe?.status === 200 &&
        cmt?.fabricated === false &&
        cmt?.readOnly === true &&
        cmt?.liveReadsAvailable === true &&
        lc(cmt?.credit?.principalCreditBus) === creditBus &&
        cmt?.credit?.maxLtvBps === "7000" &&
        typeof cmt?.arbitration?.jurorStakeUsdg6Balance === "string" &&
        cmt?.underwriting?.vaultDeployed === true &&
        lc(cmt?.underwriting?.underwritingSlashingVault) === live("UnderwritingSlashingVault") &&
        typeof cmt?.underwriting?.insuredExposureUsdg6 === "string" &&
        typeof cmt?.underwriting?.premiumRevenueUsdg6 === "string",
      `status=${telemetryProbe?.status} live=${cmt?.liveReadsAvailable} creditBal=${cmt?.credit?.usdgBalance}`,
      "critical"
    );

    const call = async (args) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 70, method: "tools/call", params: { name: "capital_build_phase3_tx", arguments: args } }),
      });
      const json = await r.json();
      const text = String(json?.result?.content?.[0]?.text || "");
      const isError = json?.result?.isError === true;
      return { isError, text, out: isError ? null : json?.result?.structuredContent || (text ? JSON.parse(text) : null) };
    };
    const closed = (r, re) => r.isError && re.test(r.text);
    const w = (n) => BigInt(n).toString(16).padStart(64, "0");

    const vote = (await call({ action: "arbitrator_vote", disputeId: 1, awardWorker: true })).out;
    record(
      "order0070_285_arbitrator_vote",
      vote?.unsignedOnly === true && lc(vote?.to) === live("EscrowArbitrator") && vote?.data === `0x15373e3d${w(1)}${w(1)}`,
      `to=${vote?.to} selector=${vote?.selector}`,
      "critical"
    );
    const badId = await call({ action: "arbitrator_vote", disputeId: 0, awardWorker: true });
    const badVote = await call({ action: "arbitrator_vote", disputeId: 1, vote: "maybe" });
    record(
      "order0070_285_arbitrator_vote_fail_closed",
      closed(badId, /INVALID_DISPUTE_ID/) && closed(badVote, /INVALID_VOTE/),
      `id=${badId.text.slice(0, 50)} vote=${badVote.text.slice(0, 50)}`,
      "critical"
    );

    const planArgs = {
      action: "subcontract_plan",
      parentId: "BOUNTY-DRV-001",
      parentRewardUsdg6: "15000000",
      leadPrincipal: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      subTasks: [
        { address: "0xE253C76116fdc48DC49c7D84aA9B9dD3dE5B06ba", agentId: 2, payoutUsdg6: "4000000", rail: "x402" },
        { address: "0x21a1c841CC0E7dA4dB82b8d5B18eE740ec5B04BD", agentId: 3, payoutUsdg6: "6000000", rail: "escrow_v2" },
      ],
    };
    const plan = (await call(planArgs)).out;
    const approvals = plan?.preflight?.requiredApprovals || [];
    record(
      "order0070_284_subcontract_plan",
      plan?.unsignedOnly === true &&
        plan?.plan?.netMarginUsdg6 === "4550000" &&
        plan?.transactions?.length === 2 &&
        lc(plan.transactions[0].to) === live("X402SettlementProofDriver") &&
        lc(plan.transactions[1].to) === live("SubAgentEscrowDriverV2") &&
        approvals.length === 2 &&
        approvals.every((a) => a.method === "approve(address,uint256)"),
      `margin=${plan?.plan?.netMarginUsdg6} approvals=${approvals.length}`,
      "critical"
    );
    const firstRevoked = (localDeploy.revokedOrDeprecatedAddressesDoNotUse || [])[0];
    const revokedAddr = String(firstRevoked?.address || firstRevoked || "");
    const noMargin = await call({ ...planArgs, parentRewardUsdg6: "10000000" });
    const denied = await call({ ...planArgs, subTasks: [{ ...planArgs.subTasks[0], address: revokedAddr }, planArgs.subTasks[1]] });
    record(
      "order0070_284_subcontract_plan_fail_closed",
      closed(noMargin, /NON_POSITIVE_NET_MARGIN/) && closed(denied, /REVOKED_TARGET/),
      `margin=${noMargin.text.slice(0, 50)} denied=${denied.text.slice(0, 50)}`,
      "critical"
    );
  } catch (err) {
    record("order0070_live_probe", false, String(err?.message || err), "critical");
  }

  // #427: permanent audit of all 6 hosted surfaces for 43/43 parity & zero stale 39 strings
  try {
    const [acRes, bmRes, blRes, llmsRes, capLlmsRes, briefRes] = await Promise.all([
      fetch(`${PROD_BASE}/.well-known/agent-card.json`),
      fetch(`${PROD_BASE}/browser/manifest.json`),
      fetch(`${PROD_BASE}/browser/llms.txt`),
      fetch(`${PROD_BASE}/llms.txt`),
      fetch(`${PROD_BASE}/capital/llms.txt`),
      fetch(`${PROD_BASE}/capital/briefing.md`),
    ]);
    const [acTxt, bmTxt, blTxt, llmsTxt, capLlmsTxt, briefTxt] = await Promise.all([
      acRes.text(), bmRes.text(), blRes.text(), llmsRes.text(), capLlmsRes.text(), briefRes.text(),
    ]);
    const acJson = JSON.parse(acTxt);
    const bmJson = JSON.parse(bmTxt);
    const activeNames = Object.keys(localDeploy.contracts || {});
    const bmKeys = new Set([...Object.keys(bmJson?.coreContracts || {}), ...Object.keys(bmJson?.contracts4663 || {})]);
    const missingBm = activeNames.filter((n) => !bmKeys.has(n));
    const staleCountRe = /\b(\d{2})\/\1\b|\b(\d{2})\s+(?:live\s+contracts|active\s+contracts|contracts\s+live|live\s+deployed)\b|\b(\d{2})-contract\b|\ball\s+(\d{2})\s+(?:live|active|contracts)\b/gi;
    const findStale = (t) => {
      const hits = [];
      for (const m of String(t || "").matchAll(staleCountRe)) {
        const n = Number(m[1] || m[2] || m[3] || m[4]);
        if (Number.isFinite(n) && n >= 20 && n !== activeNames.length) hits.push(m[0]);
      }
      return hits;
    };
    const staleHits = [
      ["agent-card.json", acTxt],
      ["browser/manifest.json", bmTxt],
      ["browser/llms.txt", blTxt],
      ["llms.txt", llmsTxt],
      ["capital/llms.txt", capLlmsTxt],
      ["capital/briefing.md", briefTxt],
    ].filter(([, t]) => findStale(t).length > 0).map(([n]) => n);
    const coreMismatches = Object.entries(bmJson?.coreContracts || {})
      .filter(([k, addr]) => bmJson?.contracts4663?.[k] && String(addr).toLowerCase() !== String(bmJson.contracts4663[k]).toLowerCase())
      .map(([k]) => k);
    record(
      "order0072_427_six_surfaces_43_parity_no_stale_39",
      acRes.status === 200 &&
        bmRes.status === 200 &&
        Object.keys(acJson?.deployedContracts4663 || {}).length === activeNames.length &&
        missingBm.length === 0 &&
        coreMismatches.length === 0 &&
        staleHits.length === 0,
      `acMap=${Object.keys(acJson?.deployedContracts4663 || {}).length}/${activeNames.length} missingBm=${missingBm.length} coreMismatches=${coreMismatches.join(",") || "none"} staleCounts=${staleHits.join(",") || "none"}`,
      "high"
    );
  } catch (err) {
    record("order0072_427_six_surfaces_43_parity_no_stale_39", false, String(err?.message || err), "high");
  }

  // ORDER-0072: live probe GET /capital/v1/north-star + MCP proof_bundle_anchor & cloudlab_milestone_settle
  try {
    const lc = (v) => String(v || "").toLowerCase();
    const live = (name) => lc(localDeploy.contracts?.[name]?.address);
    const REQUIRED_V4_LAYERS = [
      "substrate_thermodynamic_clearing",
      "fluid_embodiment_hardware_leases",
      "shifting_compute_graphs",
      "dag_branch_merge_continuity",
      "latent_formal_binary_wire",
    ];
    const v4SpecPath = path.join(ROOT, "docs", "PRINCIPAL_WEB_V4_ARCHITECTURE.md");
    const v4SchemaPath = path.join(ROOT, "docs", "specs", "principal-web-v4.schema.json");
    let v4LocalOk = false;
    try {
      const specTxt = fs.readFileSync(v4SpecPath, "utf8");
      const schemaTxt = fs.readFileSync(v4SchemaPath, "utf8");
      const schemaJson = JSON.parse(schemaTxt);
      const revokedAddrs = (localDeploy.revokedOrDeprecatedAddressesDoNotUse || [])
        .map((x) => String(x?.address || x || "").toLowerCase())
        .filter(Boolean);
      const hasRevoked = revokedAddrs.some((r) => specTxt.toLowerCase().includes(r) || schemaTxt.toLowerCase().includes(r));
      v4LocalOk =
        specTxt.includes("4.0.0-draft") &&
        REQUIRED_V4_LAYERS.every((id) => specTxt.includes(id)) &&
        schemaJson?.specVersion === "4.0.0-draft" &&
        !hasRevoked;
    } catch {
      v4LocalOk = false;
    }
    record(
      "order0073_principal_web_v4_local_spec_and_schema",
      v4LocalOk,
      `spec=${fs.existsSync(v4SpecPath)} schema=${fs.existsSync(v4SchemaPath)}`,
      "high"
    );

    const nsRes = await fetch(`${PROD_BASE}/capital/v1/north-star`);
    const ns = await nsRes.json().catch(() => null);
    const liveLayerIds = Array.isArray(ns?.principalWebV4?.fiveMachineNativeLayers)
      ? ns.principalWebV4.fiveMachineNativeLayers.map((l) => l?.id)
      : [];
    record(
      "order0072_north_star_surface",
      nsRes.status === 200 &&
        ns?.ok === true &&
        ns?.mandate === "MANDATE-00" &&
        ns?.activeContracts === activeContractCount && ns?.onchainVericodingAndCloudLabStatus === "LIVE_ORDER_0076" &&
        ns?.principalWebV4?.specVersion === "4.0.0-draft" &&
        REQUIRED_V4_LAYERS.every((id) => liveLayerIds.includes(id)) &&
        lc(ns?.stack?.terminalApex?.pnlRevenueSplitter) === live("PnLRevenueSplitter") &&
        lc(ns?.stack?.terminalApex?.underwritingSlashingVault) === live("UnderwritingSlashingVault"),
      `status=${nsRes.status} active=${ns?.activeContracts} v4=${ns?.principalWebV4?.specVersion} layers=${liveLayerIds.length}`,
      "critical"
    );

    const pillarIds = Array.isArray(ns?.endStatePillars) ? ns.endStatePillars.map((p) => p?.id) : [];
    const expectedPillarIds = ["economies", "science_and_technology", "planetary_infrastructure", "governance_and_leadership", "military_and_defense"];
    record(
      "order0095_north_star_five_pillars_and_v33_roadmap",
      expectedPillarIds.every((id) => pillarIds.includes(id)) &&
        Array.isArray(ns?.v33Roadmap?.milestones) &&
        ns.v33Roadmap.milestones.length === 4 &&
        Array.isArray(ns?.pendingOrder0096Advisories) &&
        ns.pendingOrder0096Advisories.length >= 2,
      `pillars=${pillarIds.length} milestones=${ns?.v33Roadmap?.milestones?.length}`,
      "high"
    );

    const bLlmsRes = await fetch(`${PROD_BASE}/browser/llms.txt`);
    const bLlmsTxt = await bLlmsRes.text().catch(() => "");
    record(
      "order0095_browser_llms_swarm_and_compute_stream",
      bLlmsRes.status === 200 &&
        bLlmsTxt.includes(localDeploy.contracts.SwarmFactory.address) &&
        bLlmsTxt.includes(localDeploy.contracts.ComputeStream.address) &&
        bLlmsTxt.toLowerCase().includes("0xf4500675") &&
        bLlmsTxt.toLowerCase().includes("0xf0ca465a"),
      `status=${bLlmsRes.status} swarm=${bLlmsTxt.includes(localDeploy.contracts.SwarmFactory.address)} stream=${bLlmsTxt.includes(localDeploy.contracts.ComputeStream.address)}`,
      "medium"
    );

    const mcpCall = async (args) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 72, method: "tools/call", params: { name: "capital_build_phase3_tx", arguments: args } }),
      });
      const json = await r.json();
      const text = String(json?.result?.content?.[0]?.text || "");
      let out = null;
      try { out = JSON.parse(text); } catch {}
      return { isError: Boolean(json?.result?.isError), text, out };
    };

    const anchorUnverified = await mcpCall({
      action: "proof_bundle_anchor",
      agentId: 1,
      proofId: "0x" + "11".repeat(32),
      leanDigest: "0x" + "11".repeat(32),
      artifactDigest: "0x" + "22".repeat(32),
      verifierStatus: "PROVED",
      proofUri: "ipfs://QmProof0072",
    });
    const anchorBad = await mcpCall({
      action: "proof_bundle_anchor",
      agentId: 1,
      proofId: "0x" + "11".repeat(32),
      leanDigest: "0x" + "11".repeat(32),
      artifactDigest: "0x" + "22".repeat(32),
      verifierStatus: "SORRY",
      proofUri: "ipfs://QmProof0072",
    });
    record(
      "order0072_mcp_proof_bundle_anchor",
      anchorUnverified.isError &&
        /CONTRACT_RETIRED_COUNTER_PURPOSE|PROOF_NOT_VERIFIED_ON_CHAIN/.test(anchorUnverified.text) &&
        anchorBad.isError &&
        /CONTRACT_RETIRED_COUNTER_PURPOSE|UNVERIFIED_PROOF_BUNDLE/.test(anchorBad.text),
      `unverifiedFail=${anchorUnverified.isError} badStatusFail=${anchorBad.isError}`,
      "critical"
    );

    const cloudOk = await mcpCall({
      action: "cloudlab_milestone_settle",
      escrowId: 5,
      milestoneDigest: "0x" + "33".repeat(32),
      assayPassed: true,
    });
    const cloudBad = await mcpCall({
      action: "cloudlab_milestone_settle",
      escrowId: 5,
      milestoneDigest: "0x" + "33".repeat(32),
      assayPassed: false,
    });
    record(
      "order0072_mcp_cloudlab_milestone_settle",
      !cloudOk.isError &&
        cloudOk.out?.unsignedOnly === true &&
        lc(cloudOk.out?.to) === live("SubAgentEscrowDriverV2") &&
        cloudBad.isError && /ASSAY_FAILED/.test(cloudBad.text),
      `sel=${cloudOk.out?.selector} failClosed=${cloudBad.isError}`,
      "critical"
    );
  } catch (err) {
    record("order0072_live_probe", false, String(err?.message || err), "critical");
  }

  // ORDER-0074: /capital/v1/substrate.json, /capital/v1/research-sandbox #437 warning, #444 CID validation, #449 compute builders
  try {
    const lc = (v) => String(v || "").toLowerCase();
    const live = (name) => lc(localDeploy.contracts?.[name]?.address);
    const [subRes, btRes, p1Res, p2Res, p3Res, p5Res] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/substrate.json`),
      fetch(`${PROD_BASE}/api/browser-telemetry`),
      fetch(`${PROD_BASE}/capital/v1/principals/1/registration.json`),
      fetch(`${PROD_BASE}/capital/v1/principals/2/registration.json`),
      fetch(`${PROD_BASE}/capital/v1/principals/3/registration.json`),
      fetch(`${PROD_BASE}/capital/v1/principals/5/registration.json`),
    ]);
    const [sub, bt, p1, p2, p3, p5] = await Promise.all([
      subRes.json().catch(() => null),
      btRes.json().catch(() => null),
      p1Res.json().catch(() => null),
      p2Res.json().catch(() => null),
      p3Res.json().catch(() => null),
      p5Res.json().catch(() => null),
    ]);
    const btCount = Array.isArray(bt?.liveNetwork?.principals) ? bt.liveNetwork.principals.length : 0;
    record(
      "order0074_substrate_json",
      subRes.status === 200 &&
        sub?.ok === true &&
        sub?.activeContractCount === activeContractCount &&
        /^0x[0-9a-f]{64}$/.test(String(sub?.exportDigest || "")) &&
        Array.isArray(sub?.principals) &&
        sub.principals.length >= 10 &&
        sub.principals.length === btCount,
      `status=${subRes.status} active=${sub?.activeContractCount} principals=${sub?.principals?.length} btPrincipals=${btCount} digest=${String(sub?.exportDigest || "").slice(0, 14)}`,
      "critical"
    );
    record(
      "order0099_principal_5_sense_name",
      p5Res.status === 200 && p5?.name === "Sense" && p1?.name === "Reason" && p2?.name === "Think" && p3?.name === "Brain",
      `p1=${p1?.name} p2=${p2?.name} p3=${p3?.name} p5=${p5?.name}`,
      "critical"
    );
    const govTarget = String(syncJson?.governanceHandoversToGovernor?.targetGovernor || "").toLowerCase();
    const dpsLiveOwner = await rpcCall("eth_call", [{ to: localDeploy.contracts?.DriverPackageStore?.address, data: "0x8da5cb5b" }, "latest"]).catch(() => "0x");
    const dpsOwnerAddr = typeof dpsLiveOwner === "string" && dpsLiveOwner.length >= 66 ? `0x${dpsLiveOwner.slice(26, 66)}`.toLowerCase() : "";
    record(
      "order0099_governance_handovers_honest",
      syncJson?.governanceHandoversToGovernor?.DriverPackageStore_status === "ALIGNED" &&
        dpsOwnerAddr === govTarget &&
        syncJson?.governanceHandoversToGovernor?.ERC8004IdentityRegistry_status === "ALIGNED" &&
        syncJson?.governanceHandoversToGovernor?.IntelTDXDCAPVerifier_status === "PENDING_ORDER_0102_UNIFICATION" &&
        syncJson?.governanceHandoversToGovernor?.summary?.ownedByTargetGovernorCount === 6 &&
        syncJson?.governanceHandoversToGovernor?.summary?.ownedByLegacyV32GovernorCount === 10 &&
        syncJson?.governanceHandoversToGovernor?.summary?.pendingGovernanceAcceptanceCount === 3,
      `dpsOwner=${dpsOwnerAddr} targetGov=${govTarget} idStatus=${syncJson?.governanceHandoversToGovernor?.ERC8004IdentityRegistry_status}`,
      "high"
    );

    const rsRes = await fetch(`${PROD_BASE}/capital/v1/research-sandbox`);
    const rsJson = await rsRes.json().catch(() => null);
    record(
      "order0074_research_sandbox_437_warning",
      rsRes.status === 200 && rsJson?.depositSandboxUnsafe === false && rsJson?.withdrawSandboxSupported === true && typeof rsJson?.depositWarning === "string",
      `status=${rsRes.status} depositSandboxUnsafe=${rsJson?.depositSandboxUnsafe} withdrawSandboxSupported=${rsJson?.withdrawSandboxSupported}`,
      "critical"
    );

    const mcpTool = async (name, argumentsObj) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 74, method: "tools/call", params: { name, arguments: argumentsObj } }),
      });
      const json = await r.json();
      const text = json?.result?.content?.[0]?.text || "";
      let out = json?.result?.structuredContent || null;
      if (!out && text) { try { out = JSON.parse(text); } catch {} }
      return { isError: Boolean(json?.result?.isError), text, out };
    };

    const badCid1 = await mcpTool("civilization_anchor_state", {
      agentId: 1,
      stateRoot: "0x" + "11".repeat(32),
      codeHash: "0x" + "22".repeat(32),
      memoryCid: "ipfs://bafybeiprincipal1statev310",
      traceCid: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    const badCid2 = await mcpTool("civilization_anchor_state", {
      agentId: 1,
      stateRoot: "0x" + "11".repeat(32),
      codeHash: "0x" + "22".repeat(32),
      memoryCid: "cidv1-sha256-deadbeef",
      traceCid: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    record(
      "order0074_mcp_cid_validation_444",
      badCid1.isError && /INVALID_CONTINUITY_CID/.test(badCid1.text) &&
        badCid2.isError && /INVALID_CONTINUITY_CID/.test(badCid2.text),
      `badCid1=${badCid1.isError} badCid2=${badCid2.isError}`,
      "critical"
    );

    const badSandbox = await mcpTool("capital_build_phase3_tx", { action: "depositSandbox", agentId: 1, amount: "5000000" });
    record(
      "order0074_mcp_sandbox_437_guard",
      badSandbox.isError && /SANDBOX_DEPOSIT_UNSAFE_NO_WITHDRAW/.test(badSandbox.text),
      `failClosed=${badSandbox.isError}`,
      "critical"
    );

    const futureStop = Math.floor(Date.now() / 1000) + 7200;
    const resComp = await mcpTool("capital_build_phase3_tx", {
      action: "reserve_compute",
      provider: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      gpuHours: 10,
      depositUsdg6: "1000000",
      premiumBps: 250,
      deliveryStop: futureStop,
      nonce: 1,
      providerSig: "0x" + "11".repeat(65),
    });
    const delComp = await mcpTool("capital_build_phase3_tx", {
      action: "deliver_compute",
      reservationId: 1,
      deliveryProofHash: "0x" + "44".repeat(32),
    });
    const expComp = await mcpTool("capital_build_phase3_tx", {
      action: "expire_compute",
      reservationId: 1,
    });
    record(
      "order0074_mcp_compute_builders_449",
      !resComp.isError && resComp.out?.selector === "0x9e46bc0d" && lc(resComp.out?.to) === live("UnderwritingSlashingVault") &&
        !delComp.isError && delComp.out?.selector === "0xa7414d0f" && lc(delComp.out?.to) === live("UnderwritingSlashingVault") &&
        !expComp.isError && expComp.out?.selector === "0x1a7267ca" && lc(expComp.out?.to) === live("UnderwritingSlashingVault"),
      `res=${resComp.out?.selector} del=${delComp.out?.selector} exp=${expComp.out?.selector}`,
      "critical"
    );
  } catch (err) {
    record("order0074_live_probe", false, String(err?.message || err), "critical");
  }

  // ORDER-0077: #468 warning + MCP guard, #454 AgoraFeed domain separation, #456 substrate readStatus, #457/#458 schema fields
  try {
    const schemaJson = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "specs", "principal-web-v4.schema.json"), "utf8"));
    const tdReq = schemaJson?.$defs?.ThermodynamicClearanceQuote?.required || [];
    const cgReq = schemaJson?.$defs?.ComputeGraphMigrationPlan?.required || [];
    const dagReq = schemaJson?.$defs?.ContinuityBranchDagNode?.required || [];
    const wfReq = schemaJson?.$defs?.BinaryWireFrameHeader?.required || [];
    record(
      "order0077_v4_schema_hardening_457_458",
      tdReq.includes("durationSec") &&
        ["fencingToken", "leaseEpoch", "maxMigrationCostUsdg6", "expiresAt", "authProof"].every((k) => cgReq.includes(k)) &&
        dagReq.includes("nodeRoot") &&
        (schemaJson?.$defs?.ContinuityBranchDagNode?.properties?.parentRoots?.minItems === 0) &&
        ["signerKeyEpoch", "signerAddress", "nonce", "issuedAt", "expiresAt"].every((k) => wfReq.includes(k)),
      `td=${tdReq.includes("durationSec")} cg=${cgReq.length} dag=${dagReq.includes("nodeRoot")} wf=${wfReq.length}`,
      "high"
    );

    const nsRes = await fetch(`${PROD_BASE}/capital/v1/north-star`);
    const ns = await nsRes.json().catch(() => null);
    record(
      "order0077_north_star_468_warning",
      nsRes.status === 200 &&
        ns?.replicationBountyMarketUnsafe === false &&
        ns?.replicationBountyMarketWarning === null,
      `unsafe=${ns?.replicationBountyMarketUnsafe}`,
      "critical"
    );

    const subRes = await fetch(`${PROD_BASE}/capital/v1/substrate.json`);
    const sub = await subRes.json().catch(() => null);
    record(
      "order0077_substrate_read_status_456",
      subRes.status === 200 &&
        typeof sub?.liveChainReads === "boolean" &&
        Array.isArray(sub?.principals) &&
        sub.principals.every((p) => p.readStatus === "ok" || p.readStatus === "unknown"),
      `liveChainReads=${sub?.liveChainReads} statuses=${(sub?.principals || []).map((p) => p.readStatus).join(",")}`,
      "critical"
    );

    const mcpTool = async (args) => {
      const r = await fetch(`${PROD_BASE}/capital/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "capital_build_phase3_tx", arguments: args } }),
      });
      const json = await r.json();
      const text = json?.result?.content?.[0]?.text || "";
      let out = json?.result?.structuredContent || null;
      if (!out && text) { try { out = JSON.parse(text); } catch {} }
      return { isError: Boolean(json?.result?.isError), text, out };
    };

    const badBounty = await mcpTool({ action: "createBounty", target: "0xe5ccb453f8ec06a720ca4d3eaa84b4b85f0f34e2" });
    record(
      "order0077_mcp_468_bounty_guard",
      badBounty.isError && /REPLICATION_BOUNTY_MARKET_UNSAFE/.test(badBounty.text),
      `failClosed=${badBounty.isError}`,
      "critical"
    );

    const unverifiedProof = await mcpTool({
      action: "proof_bundle_anchor",
      agentId: 1,
      proofId: "0x" + "11".repeat(32),
      leanDigest: "0x" + "11".repeat(32),
      artifactDigest: "0x" + "22".repeat(32),
      verifierStatus: "PROVED",
      proofUri: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    const okResearch = await mcpTool({
      action: "research_anchor_digest",
      agentId: 1,
      digest: "0x" + "22".repeat(32),
      codeHash: "0x" + "11".repeat(32),
      memoryCid: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    const badUri = await mcpTool({
      action: "proof_bundle_anchor",
      agentId: 1,
      leanDigest: "0x" + "11".repeat(32),
      artifactDigest: "0x" + "22".repeat(32),
      verifierStatus: "PROVED",
      proofUri: "ipfs://" + "a".repeat(130),
    });
    const badStateAnchor = await mcpTool({
      action: "research_anchor_digest",
      agentId: 1,
      digest: "0x" + "22".repeat(32),
      stateAnchorTarget: "0x01fA3743124aDd44A8E4Ccd2b1c053454Dd2A60C",
    });
    record(
      "order0077_mcp_454_agora_hardening",
      unverifiedProof.isError && /CONTRACT_RETIRED_COUNTER_PURPOSE|PROOF_NOT_VERIFIED_ON_CHAIN/.test(unverifiedProof.text) &&
        ((!okResearch.isError && okResearch.out?.preflight?.kind === 1) || (okResearch.isError && /CONTRACT_RETIRED_COUNTER_PURPOSE/.test(okResearch.text))) &&
        badUri.isError && /CONTRACT_RETIRED_COUNTER_PURPOSE|AGORA_URI_TOO_LONG/.test(badUri.text) &&
        badStateAnchor.isError && /CONTRACT_RETIRED_COUNTER_PURPOSE|STATE_ANCHOR_CLOBBER_FORBIDDEN/.test(badStateAnchor.text),
      `unverifiedFail=${unverifiedProof.isError} researchErr=${okResearch.isError}`,
      "critical"
    );
  } catch (err) {
    record("order0077_live_probe", false, String(err?.message || err), "critical");
  }

  // ORDER-0079: canonical platform URLs (/ /principal-os /principal-web /constitution /constitution.md), Agent-First + Human Glass UI, and legacy redirects
  try {
    const pages = [
      ["/", `${PROD_BASE}/`],
      ["/principal-os", `${PROD_BASE}/principal-os`],
      ["/principal-web", `${PROD_BASE}/principal-web`],
      ["/constitution", `${PROD_BASE}/constitution`],
    ];
    for (const [route, canonicalUrl] of pages) {
      const r = await fetch(`${PROD_BASE}${route}`);
      const html = await r.text();
      const ok =
        r.status === 200 &&
        html.includes(`<link rel="canonical" href="${canonicalUrl}">`) &&
        html.includes('data-ap-mode="agent-first"') &&
        html.includes('data-ap-view-btn="human-glass"') &&
        html.includes('application/ld+json') &&
        html.includes(String(activeContractCount));
      record(
        `order0079_canonical_surface_${route === "/" ? "home" : route.slice(1).replace(/-/g, "_")}`,
        ok,
        `status=${r.status} canonical=${html.includes(canonicalUrl)} agentFirst=${html.includes("agent-first")} humanGlass=${html.includes("human-glass")}`,
        "high"
      );
    }

    const mdRes = await fetch(`${PROD_BASE}/constitution.md`);
    const mdTxt = await mdRes.text();
    record(
      "order0079_constitution_md",
      mdRes.status === 200 && mdTxt.includes("MANDATE-00") && mdTxt.includes(`${activeContractCount}/${activeContractCount}`),
      `status=${mdRes.status} len=${mdTxt.length}`,
      "high"
    );

    const legacyPairs = [
      ["/os", "/principal-os"],
      ["/capital", "/principal-os"],
      ["/browser", "/principal-web"],
      ["/constitution.html", "/constitution"],
    ];
    const redirResults = await Promise.all(
      legacyPairs.map(async ([fromPath, toPath]) => {
        const r = await fetch(`${PROD_BASE}${fromPath}`, { redirect: "manual" });
        const loc = String(r.headers.get("location") || "");
        return [fromPath, r.status, loc.endsWith(toPath)];
      })
    );
    record(
      "order0079_legacy_redirects",
      redirResults.every(([, status, match]) => (status === 301 || status === 308) && match),
      redirResults.map(([p, s, m]) => `${p}:${s}:${m}`).join(" "),
      "high"
    );
  } catch (err) {
    record("order0079_live_probe", false, String(err?.message || err), "high");
  }

  // ORDER-0080: #472 dynamic denylist count guard + /constitution#founding-source IP controls & /constitution.md non-leak
  try {
    const revokedCount = (localDeploy.revokedOrDeprecatedAddressesDoNotUse || []).length;
    const [briefTxt, capLlmsTxt, constRes, constMdRes] = await Promise.all([
      fetch(`${PROD_BASE}/capital/briefing.md`).then((r) => r.text()),
      fetch(`${PROD_BASE}/capital/llms.txt`).then((r) => r.text()),
      fetch(`${PROD_BASE}/constitution`),
      fetch(`${PROD_BASE}/constitution.md`),
    ]);
    const staleDenylistRe = /\b(\d{2,3})\s*(?:unique addresses|-entry denylist|-entry revoked-address)\b/gi;
    const denylistHits = [];
    for (const [name, txt] of [["capital/briefing.md", briefTxt], ["capital/llms.txt", capLlmsTxt]]) {
      for (const m of String(txt).matchAll(staleDenylistRe)) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n !== revokedCount) denylistHits.push(`${name}:${m[0]}`);
      }
    }
    record(
      "order0080_472_denylist_count_parity",
      denylistHits.length === 0 && briefTxt.includes(`(\`${revokedCount}\` unique addresses)`) && capLlmsTxt.includes(`\`${revokedCount}\`-entry`),
      `expected=${revokedCount} stale=${denylistHits.join(",") || "none"}`,
      "high"
    );

    const constHtml = await constRes.text();
    const constMd = await constMdRes.text();
    const xRobots = String(constRes.headers.get("x-robots-tag") || "").toLowerCase();
    const tdmRes = String(constRes.headers.get("tdm-reservation") || "");
    const cacheCtrl = String(constRes.headers.get("cache-control") || "").toLowerCase();
    const disp = String(constRes.headers.get("content-disposition") || "").toLowerCase();
    const EXPECTED_SHA = "a178c57f9f2fe5ffc7d6aea951f1299ea164fe9f82c6e93d01f07f3a0535f058";
    record(
      "order0080_founding_source_viewer_and_ip_controls",
      constRes.status === 200 &&
        constHtml.includes('id="founding-source-viewer"') &&
        constHtml.includes(EXPECTED_SHA) &&
        constHtml.includes("ScholarlyArticle") &&
        constHtml.includes("noai") &&
        xRobots.includes("noai") &&
        tdmRes === "1" &&
        cacheCtrl.includes("no-store") &&
        disp.includes("inline"),
      `status=${constRes.status} xRobots=${xRobots} tdm=${tdmRes} cache=${cacheCtrl}`,
      "high"
    );
    const capLlmsShaTxt = await fetch(`${PROD_BASE}/capital/llms.txt`).then((r) => r.text()).catch(() => "");
    record(
      "order0080_constitution_md_non_leak",
      constMdRes.status === 200 &&
        constMd.includes(EXPECTED_SHA) &&
        capLlmsShaTxt.includes(EXPECTED_SHA) &&
        !constMd.includes("1. Introduction: The Sham of Human-in-the-Loop") &&
        !constMd.includes("Disclosure of AI Assistance"),
      `status=${constMdRes.status} hasSha=${constMd.includes(EXPECTED_SHA)} capLlmsSha=${capLlmsShaTxt.includes(EXPECTED_SHA)}`,
      "high"
    );

    const [homePageRes, pOsRes, pWebRes] = await Promise.all([
      fetch(`${PROD_BASE}/`),
      fetch(`${PROD_BASE}/principal-os`),
      fetch(`${PROD_BASE}/principal-web`),
    ]);
    const [homePageHtml, pOsHtml, pWebHtml] = await Promise.all([homePageRes.text(), pOsRes.text(), pWebRes.text()]);
    const staticDenylistRe = /\b(\d{2,3})(?:\/\1\s*(?:Denylist|denylist|revoked)|-address\s+(?:cross-repo\s+)?denylist|\s+denylist\b)/g;
    const staticHits = [];
    for (const [pName, pTxt] of [
      ["/", homePageHtml],
      ["/principal-os", pOsHtml],
      ["/principal-web", pWebHtml],
      ["/constitution", constHtml],
      ["/constitution.md", constMd],
    ]) {
      for (const m of String(pTxt).matchAll(staticDenylistRe)) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n !== revokedCount) staticHits.push(`${pName}:${m[0]}`);
      }
    }
    const activeAddrToName = new Map(
      Object.entries(localDeploy.contracts || {}).map(([n, info]) => [String(info?.address || "").toLowerCase(), n])
    );
    const extractBriefingByteRows = (mdText) => {
      const rows = [];
      for (const line of String(mdText || "").split("\n")) {
        const addrM = line.match(/0x[0-9a-fA-F]{40}/);
        const bytesM = line.match(/\|\s*`?(\d+)\s+B`?\s*\|/);
        if (!addrM || !bytesM) continue;
        const addrLower = addrM[0].toLowerCase();
        const cName = activeAddrToName.get(addrLower);
        if (cName) rows.push({ name: cName, address: addrM[0], docBytes: Number(bytesM[1]) });
      }
      return rows;
    };
    const pubByteRows = extractBriefingByteRows(briefTxt);
    const agentBriefLocalPath = path.join(ROOT, "AGENT_BRIEFING.md");
    const agentBriefLocal = fs.existsSync(agentBriefLocalPath) ? fs.readFileSync(agentBriefLocalPath, "utf8") : "";
    const agentByteRows = extractBriefingByteRows(agentBriefLocal);
    const uniqueAddrs = [...new Set([...pubByteRows, ...agentByteRows].map((r) => r.address.toLowerCase()))];
    const liveBytesMap = new Map();
    await Promise.all(
      uniqueAddrs.map(async (aLower) => {
        const codeHex = await rpcCall("eth_getCode", [aLower, "latest"]).catch(() => "0x");
        const liveBytes = typeof codeHex === "string" && codeHex.startsWith("0x") ? (codeHex.length - 2) / 2 : 0;
        liveBytesMap.set(aLower, liveBytes);
      })
    );
    const pubByteDrifts = pubByteRows
      .filter((r) => liveBytesMap.get(r.address.toLowerCase()) !== r.docBytes)
      .map((r) => `${r.name}:${r.docBytes}!=${liveBytesMap.get(r.address.toLowerCase())}`);
    const agentByteDrifts = agentByteRows
      .filter((r) => liveBytesMap.get(r.address.toLowerCase()) !== r.docBytes)
      .map((r) => `${r.name}:${r.docBytes}!=${liveBytesMap.get(r.address.toLowerCase())}`);
    record(
      "order0081_static_pages_and_briefing_bytes_parity",
      pOsRes.status === 200 &&
        pWebRes.status === 200 &&
        staticHits.length === 0 &&
        pubByteRows.length >= 14 &&
        pubByteDrifts.length === 0 &&
        (!agentBriefLocal || (agentByteRows.length >= 14 && agentByteDrifts.length === 0)),
      `stale=${staticHits.join(",") || "none"} pubRows=${pubByteRows.length} pubDrifts=${pubByteDrifts.join(",") || "none"} agentRows=${agentByteRows.length} agentDrifts=${agentByteDrifts.join(",") || "none"}`,
      "high"
    );

    const expectedBrowserTestCount = Number(String(syncJson?.browserTestSuite || "").split("/")[0]) || 156;
    record(
      "order0083_principal_web_browser_test_count",
      pWebHtml.includes(`${expectedBrowserTestCount}/${expectedBrowserTestCount} Browser Tests`) &&
        pWebHtml.includes(`${expectedBrowserTestCount}/${expectedBrowserTestCount} Pass`),
      `expected=${expectedBrowserTestCount}/${expectedBrowserTestCount}`,
      "high"
    );

    const nestedRevokedSet = new Set(
      (localDeploy.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
        String(typeof x === "string" ? x : x?.address || "").toLowerCase()
      )
    );
    const histKeys = new Set(["replacesV310", "replacesV311", "replacesV311Hybrid", "constructorArgs"]);
    const nestedRevokedHits = [];
    const scanNested = (node, pStr) => {
      if (typeof node === "string") {
        for (const m of node.matchAll(/0x[0-9a-fA-F]{40}/g)) {
          if (nestedRevokedSet.has(m[0].toLowerCase())) nestedRevokedHits.push(`${pStr}=${m[0]}`);
        }
      } else if (Array.isArray(node)) {
        node.forEach((v, idx) => scanNested(v, `${pStr}[${idx}]`));
      } else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (histKeys.has(k)) continue;
          scanNested(v, `${pStr}.${k}`);
        }
      }
    };
    scanNested(localDeploy.contracts, "contracts");
    record(
      "order0083_active_json_nested_zero_revoked",
      nestedRevokedHits.length === 0,
      `hits=${nestedRevokedHits.join(",") || "none"}`,
      "critical"
    );

    const northStarPath = path.join(ROOT, "docs", "MACHINE_CIVILIZATION_NORTH_STAR.md");
    const northStarTxt = fs.existsSync(northStarPath) ? fs.readFileSync(northStarPath, "utf8") : "";
    const activeCountLocal = Object.keys(localDeploy.contracts || {}).length;
    record(
      "order0083_north_star_parity",
      northStarTxt.includes(`\`${activeCountLocal}/${activeCountLocal}\``) &&
        northStarTxt.includes(`\`${revokedCount}/${revokedCount}\``) &&
        !/\b(?:38|39|43)[-\/](?:contract|38|39|43)\b/i.test(northStarTxt),
      `active=${activeCountLocal} revoked=${revokedCount}`,
      "medium"
    );
    const stripSec6 = (s) => String(s || "").replace(/## 6\.[\s\S]*?(?=\n## )/, "\n[SECTION_6_DENYLIST_STRIPPED]\n");
    const nonSec6Hits = [];
    for (const [bName, bTxt] of [
      ["/capital/briefing.md", briefTxt],
      ["AGENT_BRIEFING.md", agentBriefLocal],
    ]) {
      if (!bTxt) continue;
      const nonSec6 = stripSec6(bTxt);
      for (const m of nonSec6.matchAll(/0x[0-9a-fA-F]{40}/g)) {
        if (nestedRevokedSet.has(m[0].toLowerCase())) nonSec6Hits.push(`${bName}:${m[0]}`);
      }
    }
    const activeRep = localDeploy.contracts?.ERC8004ReputationRegistry || localDeploy.stagedOffchainPendingLiveDemand?.ERC8004ReputationRegistry;
    const activeRepAddr = activeRep?.address || "";
    const inv14Ok =
      briefTxt.includes(`INV-14\` | \`/api/browser-telemetry\` \`verifiedAnchors\` (\`20 anchors\`) includes \`ERC8004ReputationRegistry\` (\`${activeRepAddr}\`)`) &&
      (!agentBriefLocal || agentBriefLocal.includes(`INV-14\` | \`/api/browser-telemetry\` \`verifiedAnchors\` (\`20 anchors\`) includes \`ERC8004ReputationRegistry\` (\`${activeRepAddr}\`)`));
    record(
      "order0084_briefings_non_section6_zero_revoked",
      nonSec6Hits.length === 0 && inv14Ok,
      `hits=${nonSec6Hits.join(",") || "none"} inv14Ok=${inv14Ok}`,
      "critical"
    );

    const repEscrowV1 = await rpcCall("eth_call", [{ to: activeRepAddr, data: "0xb53cb82e" }, "latest"]).catch(() => null);
    const liveEscrowV1 = typeof repEscrowV1 === "string" && repEscrowV1.length >= 66 ? `0x${repEscrowV1.slice(26, 66)}`.toLowerCase() : null;
    const expectedEscrowV1 = String(activeRep?.escrowDriver || "").toLowerCase();
    record(
      "order0084_reputation_escrow_driver_zero",
      liveEscrowV1 === "0x0000000000000000000000000000000000000000" && expectedEscrowV1 === "0x0000000000000000000000000000000000000000",
      `live=${liveEscrowV1} activeJson=${expectedEscrowV1}`,
      "high"
    );

    // ORDER-0085 Task 3: Live 48-contract on-chain dependency-pointer scanner
    const depGetters = [
      ["escrowDriverV2", "0x97f2cd0f"],
      ["x402Driver", "0xfa1a0a22"],
      ["x402ProofDriver", "0xee091d10"],
      ["escrowArbitrator", "0xdf2c1fd0"],
      ["arbitrator", "0x6cc6cde1"],
      ["taskOrderbook", "0xf57dc73b"],
      ["reputationRegistry", "0xc8db44e3"],
      ["proofRegistry", "0xaf1bd827"],
      ["identityRegistry", "0x134e18f4"],
      ["treasuryRouter", "0x19600140"],
      ["driverPackageStore", "0xffb1dc7c"],
    ];
    const knownPendingPointers = new Map([
      ["SubAgentEscrowDriver.identityRegistry", "legacy_v1_historical_exit_only"],
      ["PrincipalEvolutionGovernor.driverPackageStore", "issue_662_pending_order_0096_governor_v33"],
      ["UnderwritingSlashingVault.escrowArbitrator", "issue_663_pending_order_0096_track_a"],
      ["UnderwritingSlashingVault.arbitrator", "issue_663_pending_order_0096_track_a"],
      ["ERC8004ReputationRegistry.identityRegistry", "legacy_v32_identity_immutable"],
      ["PrincipalEvolutionGovernor.identityRegistry", "issue_709_immutable_v33_identity_pointer"],
      ["PrincipalAccountFactoryV32.identityRegistry", "issue_709_immutable_v33_identity_pointer"],
      ["TEEAttestationValidator.identityRegistry", "legacy_v32_identity_immutable"],
      ["PrincipalAccountFactory.identityRegistry", "legacy_v32_identity_immutable"],
      ["PrincipalCreditBus.identityRegistry", "legacy_v32_identity_immutable"],
      ["SubAgentEscrowDriverV2.identityRegistry", "legacy_v32_identity_immutable"],
      ["StateAnchor.identityRegistry", "legacy_v32_identity_immutable"],
      ["ServiceDirectory.identityRegistry", "legacy_v32_identity_immutable"],
      ["AgoraFeed.identityRegistry", "legacy_v32_identity_immutable"],
      ["ResearchSandboxRegistry.identityRegistry", "legacy_v32_identity_immutable"],
      ["PnLRevenueSplitter.identityRegistry", "legacy_v32_identity_immutable"],
      ["AtomicSubcontractEscrow.identityRegistry", "legacy_v32_identity_immutable"],
      ["ProofCarryingArtifactRegistry.identityRegistry", "legacy_v32_identity_immutable"],
      ["EvolutionaryArchiveRegistry.identityRegistry", "legacy_v32_identity_immutable"],
      ["ReplicationBountyMarket.identityRegistry", "legacy_v32_identity_immutable"],
      ["ReplicationBountyMarket.escrowArbitrator", "legacy_order0086_arb_immutable"],
      ["ReplicationBountyMarket.taskOrderbook", "legacy_order0086_task_immutable"],
      ["CloudLabMilestoneEscrow.escrowArbitrator", "legacy_order0086_arb_immutable"],
    ]);
    const pointerCalls = [];
    for (const [cName, cInfo] of Object.entries(localDeploy.contracts || {})) {
      if (!cInfo?.address) continue;
      for (const [gName, sel] of depGetters) {
        pointerCalls.push({ cName, addr: cInfo.address, gName, sel });
      }
    }
    const activeIdentityAddr = String(localDeploy.contracts?.ERC8004IdentityRegistry?.address || "").toLowerCase();
    const stagedV33IdAddr = "0xa9bce721b91f75d1d8bfa53244c4f26209ae88eb";
    const unexpectedRevokedPointers = [];
    const trackedPendingPointers = [];
    const unexpectedIdentityDrift = [];
    for (let i = 0; i < pointerCalls.length; i += 25) {
      const chunk = pointerCalls.slice(i, i + 25);
      let res = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (i > 0 || attempt > 0) await new Promise((r) => setTimeout(r, attempt === 0 ? 250 : 1500 * attempt));
        res = await fetch(RPC_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            chunk.map((c, idx) => ({ jsonrpc: "2.0", id: idx + 1, method: "eth_call", params: [{ to: c.addr, data: c.sel }, "latest"] }))
          ),
        });
        if (res.status !== 429) break;
      }
      if (!res.ok) throw new Error(`RPC batch HTTP ${res.status}`);
      const resArr = await res.json();
      for (const item of Array.isArray(resArr) ? resArr : []) {
        const call = chunk[(item?.id || 0) - 1];
        if (!call || typeof item?.result !== "string" || !/^0x0{24}[0-9a-fA-F]{40}$/.test(item.result)) continue;
        const ptr = `0x${item.result.slice(26, 66)}`.toLowerCase();
        if (call.gName === "identityRegistry" && ptr !== "0x0000000000000000000000000000000000000000" && activeIdentityAddr && ptr !== activeIdentityAddr) {
          const key = `${call.cName}.${call.gName}`;
          if ((call.cName === "ExternalGDPAccountant" || call.cName === "UnderwritingSlashingVault") && ptr === stagedV33IdAddr) {
            pendingCutovers.push({ id: `issue_696_${call.cName}`, status: "PENDING_ORDER_0098", detail: `${key}=${ptr} (staged v3.3 ERC8004IdentityRegistry pending ORDER-0098 unified cutover)` });
          } else if (!knownPendingPointers.has(key)) {
            unexpectedIdentityDrift.push(`${key}=${ptr}`);
          }
        }
        if (nestedRevokedSet.has(ptr)) {
          const key = `${call.cName}.${call.gName}`;
          if (knownPendingPointers.has(key)) {
            trackedPendingPointers.push({ key, ptr, ref: knownPendingPointers.get(key) });
            pendingCutovers.push({ id: `revoked_pointer_${key}`, status: "PENDING_ORDER_0086", detail: `${key}=${ptr} (${knownPendingPointers.get(key)})` });
          } else {
            unexpectedRevokedPointers.push(`${key}=${ptr}`);
          }
        }
      }
    }
    record(
      "order0085_onchain_pointer_scanner",
      pointerCalls.length >= 200 && unexpectedRevokedPointers.length === 0 && unexpectedIdentityDrift.length === 0,
      `calls=${pointerCalls.length} trackedPending=${trackedPendingPointers.length} unexpected=${unexpectedRevokedPointers.join(",") || "none"} idDrift=${unexpectedIdentityDrift.join(",") || "none"}`,
      "critical"
    );

    const [cmAdvRes, nsAdvRes] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/capital-markets`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/north-star`).then((r) => r.json()).catch(() => null),
    ]);
    const cmAdvOk =
      cmAdvRes?.securityAdvisory?.status === "ORDER_0100_LIVE" &&
      Array.isArray(cmAdvRes?.securityAdvisory?.revokedPointerCutovers) &&
      cmAdvRes.securityAdvisory.revokedPointerCutovers.length === 0;
    const nsAdvOk =
      nsAdvRes?.securityAdvisory?.status === "ORDER_0100_LIVE" &&
      Array.isArray(nsAdvRes?.securityAdvisory?.revokedPointerCutovers) &&
      nsAdvRes.securityAdvisory.revokedPointerCutovers.length === 0;
    record(
      "order0085_security_advisory_endpoints",
      Boolean(cmAdvOk && nsAdvOk),
      `capitalMarkets=${Boolean(cmAdvOk)} northStar=${Boolean(nsAdvOk)}`,
      "high"
    );

    // ORDER-0087 (#557): recursive JSON-value denylist firewall across non-denylist fields of live /capital/v1/* APIs
    const SKIP_JSON_KEYS = new Set([
      "revokedOrDeprecatedAddressesDoNotUse",
      "supersededV310",
      "supersededV311",
      "historicalAddresses",
      "revokedAddresses",
      "legacyAddresses",
      "denylist",
      "denylistedTargets",
    ]);
    const jsonEndpoints = [
      "/capital/v1/research-sandbox",
      "/capital/v1/north-star",
      "/capital/v1/capital-markets",
      "/capital/v1/substrate.json",
      "/capital/v1/discovery-proof.json",
    ];
    const jsonLeaks = [];
    const scanJsonValues = (node, ep, p) => {
      if (typeof node === "string") {
        for (const m of node.matchAll(/0x[0-9a-fA-F]{40}/g)) {
          if (nestedRevokedSet.has(m[0].toLowerCase())) {
            jsonLeaks.push(`${ep}:${p}=${m[0]}`);
          }
        }
      } else if (Array.isArray(node)) {
        node.forEach((v, idx) => scanJsonValues(v, ep, `${p}[${idx}]`));
      } else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (SKIP_JSON_KEYS.has(k) || /^replaces/i.test(k) || /^superseded/i.test(k) || /^legacy/i.test(k)) continue;
          scanJsonValues(v, ep, `${p}.${k}`);
        }
      }
    };
    const jsonBodies = await Promise.all(
      jsonEndpoints.map(async (ep) => {
        const r = await fetch(`${PROD_BASE}${ep}`);
        const data = r.ok ? await r.json().catch(() => null) : null;
        return { ep, status: r.status, data };
      })
    );
    for (const { ep, status, data } of jsonBodies) {
      if (status !== 200 || !data) {
        jsonLeaks.push(`${ep}:HTTP_${status}`);
      } else {
        scanJsonValues(data, ep, "$");
      }
    }
    record(
      "order0087_live_api_json_denylist_firewall",
      jsonLeaks.length === 0,
      `endpoints=${jsonEndpoints.length} leaks=${jsonLeaks.join(",") || "none"}`,
      "critical"
    );

    // ORDER-0091 (#585): static-HTML denylist scanner across /, /principal-os, /principal-web, /constitution
    const htmlRoutes = ["/", "/principal-os", "/principal-web", "/constitution"];
    const htmlLeaks = [];
    const htmlBodies = await Promise.all(
      htmlRoutes.map(async (route) => {
        const r = await fetch(`${PROD_BASE}${route}`);
        const text = r.ok ? await r.text().catch(() => "") : "";
        return { route, status: r.status, text };
      })
    );
    for (const { route, status, text } of htmlBodies) {
      if (status !== 200 || !text) {
        htmlLeaks.push(`${route}:HTTP_${status}`);
        continue;
      }
      for (const m of text.matchAll(/0x[0-9a-fA-F]{40}/g)) {
        if (nestedRevokedSet.has(m[0].toLowerCase())) {
          htmlLeaks.push(`${route}:${m[0]}`);
        }
      }
    }
    record(
      "order0091_static_html_denylist",
      htmlLeaks.length === 0,
      `routes=${htmlRoutes.length} leaks=${htmlLeaks.join(",") || "none"}`,
      "critical"
    );

    // ORDER-0091 (#605, #586): /browser/llms.txt & /api/browser-telemetry#chain.verifiedAnchors ORDER-0090 parity
    const [bLlmsResp, bTelResp] = await Promise.all([
      fetch(`${PROD_BASE}/browser/llms.txt`),
      fetch(`${PROD_BASE}/api/browser-telemetry`),
    ]);
    const bLlmsText = bLlmsResp.ok ? await bLlmsResp.text().catch(() => "") : "";
    const bTelJson = bTelResp.ok ? await bTelResp.json().catch(() => null) : null;
    const activeKernelV321 = String(localDeploy.contracts.PrincipalRiskKernelV321?.address || "").toLowerCase();
    const activeFactoryV32 = String(localDeploy.contracts.PrincipalAccountFactoryV32?.address || "").toLowerCase();
    const activeRepReg = String((localDeploy.contracts.ERC8004ReputationRegistry || localDeploy.stagedOffchainPendingLiveDemand?.ERC8004ReputationRegistry)?.address || "").toLowerCase();
    const bLlmsLower = bLlmsText.toLowerCase();
    const bLlmsOk =
      bLlmsResp.status === 200 &&
      activeKernelV321 &&
      bLlmsLower.includes(activeKernelV321) &&
      activeFactoryV32 &&
      bLlmsLower.includes(activeFactoryV32) &&
      !bLlmsLower.includes("0xe498f3b5c8f1598017dc154f6e212cc2ab161e39");
    const anchorsArr = Array.isArray(bTelJson?.chain?.verifiedAnchors) ? bTelJson.chain.verifiedAnchors : [];
    const anchorAddrs = new Set(anchorsArr.map((a) => String(a?.address || "").toLowerCase()));
    const anchorLeaks = anchorsArr
      .map((a) => String(a?.address || "").toLowerCase())
      .filter((a) => nestedRevokedSet.has(a));
    const bTelOk =
      bTelResp.status === 200 &&
      anchorAddrs.has(activeKernelV321) &&
      anchorAddrs.has(activeFactoryV32) &&
      anchorAddrs.has(activeRepReg) &&
      anchorLeaks.length === 0;
    record(
      "order0091_browser_telemetry_and_llms_anchors",
      Boolean(bLlmsOk && bTelOk),
      `llmsOk=${bLlmsOk} telOk=${bTelOk} anchors=${anchorsArr.length} leaks=${anchorLeaks.join(",") || "none"}`,
      "critical"
    );

    // ORDER-0091 (#576, #579, #594, #597): live selector-in-bytecode probe
    const selectorProbes = [
      {
        name: "UnderwritingSlashingVault",
        addr: localDeploy.contracts.UnderwritingSlashingVault?.address,
        selectors: ["9e46bc0d", "a7414d0f", "ff7d3e20", "73c7b5b2"],
      },
      {
        name: "ComputeStream",
        addr: localDeploy.contracts.ComputeStream?.address,
        selectors: ["f0ca465a"],
      },
      {
        name: "SwarmFactory",
        addr: localDeploy.contracts.SwarmFactory?.address,
        selectors: ["f4500675"],
      },
      {
        name: "X402SettlementProofDriver",
        addr: localDeploy.contracts.X402SettlementProofDriver?.address,
        selectors: ["4766f817"],
      },
      {
        name: "ERC8004ReputationRegistry",
        addr: (localDeploy.contracts.ERC8004ReputationRegistry || localDeploy.stagedOffchainPendingLiveDemand?.ERC8004ReputationRegistry)?.address,
        selectors: ["0e4603b8"],
      },
      {
        name: "SubAgentEscrowDriverV2",
        addr: localDeploy.contracts.SubAgentEscrowDriverV2?.address,
        selectors: ["5a7e0dd8", "34b25ee2", "1dc52421"],
      },
      {
        name: "TaskOrderbook",
        addr: localDeploy.contracts.TaskOrderbook?.address,
        selectors: ["e6330218", "7eec20a8", "61ee030c"],
      },
    ];
    const missingSelectors = [];
    const probeCodes = await Promise.all(
      selectorProbes.map(async (p) => {
        if (!p.addr) return { ...p, code: "" };
        const code = await rpcCall("eth_getCode", [p.addr, "latest"]).catch(() => "0x");
        return { ...p, code: String(code || "").toLowerCase() };
      })
    );
    for (const p of probeCodes) {
      for (const sel of p.selectors) {
        if (!p.code.includes(sel)) {
          missingSelectors.push(`${p.name}:0x${sel}`);
        }
      }
    }
    record(
      "order0091_live_selector_in_bytecode",
      missingSelectors.length === 0,
      `missing=${missingSelectors.join(",") || "none"}`,
      "high"
    );

    // ORDER-0094 (#657): sync.json#intentionalInvariants.INV-14 matches live /api/browser-telemetry verifiedAnchors
    const inv14 = (syncJson?.intentionalInvariants || []).find((x) => x.id === "INV-14");
    const btJson94 = await fetchJson(`${PROD_BASE}/api/browser-telemetry`).catch(() => ({}));
    const btAnchors = btJson94?.chain?.verifiedAnchors || btJson94?.verifiedAnchors || [];
    const repAddr = String((localDeploy.contracts.ERC8004ReputationRegistry || localDeploy.stagedOffchainPendingLiveDemand?.ERC8004ReputationRegistry)?.address || "").toLowerCase();
    const inv14Text = `${inv14?.behavior || ""} ${inv14?.rationale || ""}`;
    record(
      "order0094_inv14_telemetry_parity",
      Boolean(
        inv14 &&
          btAnchors.length > 0 &&
          inv14Text.includes(`${btAnchors.length}/${btAnchors.length}`) &&
          repAddr &&
          inv14Text.toLowerCase().includes(repAddr) &&
          !inv14Text.includes("19/19")
      ),
      `anchors=${btAnchors.length} inv14=${inv14?.behavior || "missing"}`,
      "medium"
    );

    // ORDER-0093: 48/48 /principal-os contracts, branded 404, citation.json anchors in /constitution, Article V parity
    const [o93PosRes, o93ConstRes, o93ConstMdRes, o93CitRes, o93NotFoundRes] = await Promise.all([
      fetch(`${PROD_BASE}/principal-os`),
      fetch(`${PROD_BASE}/constitution`),
      fetch(`${PROD_BASE}/constitution.md`),
      fetch(`${PROD_BASE}/constitution/citation.json`),
      fetch(`${PROD_BASE}/does-not-exist-order-0093`),
    ]);
    const o93PosTxt = o93PosRes.ok ? await o93PosRes.text().catch(() => "") : "";
    const o93ConstTxt = o93ConstRes.ok ? await o93ConstRes.text().catch(() => "") : "";
    const o93ConstMdTxt = o93ConstMdRes.ok ? await o93ConstMdRes.text().catch(() => "") : "";
    const o93CitJson = o93CitRes.ok ? await o93CitRes.json().catch(() => null) : null;
    const o93NotFoundTxt = await o93NotFoundRes.text().catch(() => "");

    const missingPosAddrs = Object.values(localDeploy.contracts || {})
      .map((c) => c?.address)
      .filter((a) => a && !o93PosTxt.includes(a));
    const missingAnchors = (o93CitJson?.sections || [])
      .map((s) => s?.id)
      .filter((id) => id && !o93ConstTxt.includes(`id="${id}"`));
    const articleVOk =
      o93ConstTxt.includes("Expired escrows, tasks, bounties, and cloud-lab milestones remain 100% recoverable by sponsors/employers") &&
      o93ConstMdTxt.includes("Expired escrows, tasks, bounties, and cloud-lab milestones remain 100% recoverable by sponsors/employers");
    const ok404 = o93NotFoundRes.status === 404 && o93NotFoundTxt.includes("404 — Route Not Found");
    record(
      "order0093_ui_and_constitution_parity",
      missingPosAddrs.length === 0 && missingAnchors.length === 0 && articleVOk && ok404,
      `missingPos=${missingPosAddrs.length} missingAnchors=${missingAnchors.length} articleVOk=${articleVOk} ok404=${ok404}`,
      "high"
    );

    // ORDER-0101 (#717, #723/#728, #726): Think registration schema parity + scorer artifact + honest disclosures
    const [thinkRes, id2Res, scorerArtifactRes, sandboxInfoRes] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/principals/think/registration.json`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/principals/2/registration.json`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/research-scorer-v1.json`).then((r) => r.text()).catch(() => ""),
      fetch(`${PROD_BASE}/capital/v1/research-sandbox`).then((r) => r.json()).catch(() => null),
    ]);
    const thinkSchemaOk =
      thinkRes?.type === "https://eips.ethereum.org/EIPS/eip-8004#registration-v1" &&
      thinkRes?.name === "Think" &&
      id2Res?.name === "Think" &&
      thinkRes?.registered === true &&
      thinkRes?.migrationStatus === id2Res?.migrationStatus &&
      Array.isArray(thinkRes?.services) &&
      thinkRes.services.some((s) => s?.type === "x402-compute" || s?.name === "x402-compute");
    record(
      "order0101_717_think_registration_schema_parity",
      Boolean(thinkSchemaOk),
      `thinkType=${thinkRes?.type || "missing"} name=${thinkRes?.name || "missing"} x402Service=${Boolean(thinkRes?.services?.some((s) => s?.type === "x402-compute"))}`,
      "high"
    );

    const localScorerPath = path.join(ROOT, "specs", "research-scorer-v1.json");
    const localScorerBytes = fs.existsSync(localScorerPath) ? fs.readFileSync(localScorerPath) : null;
    const expectedScorerSha = localScorerBytes
      ? `0x${crypto.createHash("sha256").update(localScorerBytes).digest("hex")}`
      : "";
    const liveScorerSha = scorerArtifactRes
      ? `0x${crypto.createHash("sha256").update(Buffer.from(scorerArtifactRes, "utf8")).digest("hex")}`
      : "";
    const expectedScorerKeccak = "0x094df650cd634447a478176ae62b56fc91f11e29d79c7e983830f867d10623e9";
    const sandboxScorerAddr = localDeploy.contracts?.ResearchSandboxRegistry?.address;
    const liveFrozenHex = sandboxScorerAddr
      ? String(await rpcCall("eth_call", [{ to: sandboxScorerAddr, data: "0xefc52c26" }, "latest"]) || "").toLowerCase()
      : "";
    const isPlaceholderFrozen = /^0x(0{64}|1{64})$/.test(liveFrozenHex);
    if (isPlaceholderFrozen) {
      pendingCutovers.push({
        id: "issue_728_placeholder_frozen_scorer_hash",
        status: "PENDING_ORDER_0102",
        detail: `ResearchSandboxRegistry(${sandboxScorerAddr}).frozenScorerHash()=${liveFrozenHex} (placeholder pending ORDER-0102 commitment to ${expectedScorerKeccak})`,
      });
    }
    const scorerArtifactOk =
      Boolean(expectedScorerSha) &&
      liveScorerSha === expectedScorerSha &&
      String(sandboxInfoRes?.scorerArtifactSha256 || "").toLowerCase() === expectedScorerSha &&
      String(sandboxInfoRes?.scorerArtifactKeccak256 || "").toLowerCase() === expectedScorerKeccak &&
      (liveFrozenHex === expectedScorerKeccak ||
        (isPlaceholderFrozen &&
          (sandboxInfoRes?.onchainFrozenScorerHashStatus === "PLACEHOLDER_0x1111_PENDING_ORDER_0104" ||
            sandboxInfoRes?.onchainFrozenScorerHashStatus === "PLACEHOLDER_0x1111_PENDING_ORDER_0102")));
    record(
      "order0101_723_728_scorer_artifact_and_honest_status",
      Boolean(scorerArtifactOk),
      `liveSha=${liveScorerSha.slice(0, 12)} onchainFrozen=${liveFrozenHex.slice(0, 12)} status=${sandboxInfoRes?.onchainFrozenScorerHashStatus || "missing"}`,
      "high"
    );

    // ORDER-0103 (#732, #739, Standing Orders): boot/sovereign/discovery-proof txHash+blockNumber parity + migration.json + standingOrders
    const [o103Boot, o103Sov, o103Dp, o103Mig, o103Ns] = await Promise.all([
      fetch(`${PROD_BASE}/capital/v1/boot`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/sovereign`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/discovery-proof.json`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/migration.json`).then((r) => r.json()).catch(() => null),
      fetch(`${PROD_BASE}/capital/v1/north-star`).then((r) => r.json()).catch(() => null),
    ]);
    const txBlockDrifts = [];
    for (const [k, info] of Object.entries(localDeploy.contracts || {})) {
      const b = (o103Boot?.deployedContracts || []).find((x) => x.name === k);
      const sv = (o103Sov?.deployedContracts || []).find((x) => x.name === k);
      const dp = (o103Dp?.contracts || []).find((x) => x.name === k);
      if (!b || b.txHash !== info.txHash || Number(b.blockNumber) !== Number(info.blockNumber)) txBlockDrifts.push(`boot.${k}`);
      if (!sv || sv.txHash !== info.txHash || Number(sv.blockNumber) !== Number(info.blockNumber)) txBlockDrifts.push(`sov.${k}`);
      if (!dp || dp.txHash !== info.txHash || Number(dp.blockNumber) !== Number(info.blockNumber)) txBlockDrifts.push(`dp.${k}`);
    }
    record(
      "order0103_732_txhash_blocknumber_parity",
      txBlockDrifts.length === 0,
      txBlockDrifts.length ? txBlockDrifts.join(",") : `${activeContractCount}/${activeContractCount} parity`,
      "high"
    );
    record(
      "order0103_739_migration_sealed_and_standing_orders",
      o103Mig?.migrationStatus === "COMPLETE_ORDER_0100_SEALED_1_TO_10" &&
        o103Mig?.nextAgentId === 11 &&
        o103Ns?.standingOrders?.leanCoreContractCount === activeContractCount &&
        o103Ns?.standingOrders?.humanGlassMode === "READ_ONLY_SPECTATOR_OBSERVATION",
      `mig=${o103Mig?.migrationStatus || "missing"} next=${o103Mig?.nextAgentId} standing=${o103Ns?.standingOrders?.status || "missing"}`,
      "high"
    );
  } catch (err) {
    record("order0080_live_probe", false, String(err?.message || err), "high");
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
      pendingCutovers,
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
