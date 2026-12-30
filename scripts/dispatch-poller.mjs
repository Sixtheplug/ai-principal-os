import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");
export const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, ".antigravity-dispatch.json");
export const DEFAULT_STATE_PATH = path.join(ROOT_DIR, ".antigravity-dispatch-state.json");
export const DEFAULT_PENDING_MD_PATH = path.join(ROOT_DIR, ".antigravity-pending-order.md");
export const DEFAULT_MANIFEST_PATH = path.join(ROOT_DIR, "deployments", "robinhood-mainnet-4663-v3.1.0.json");
export const TARGET_REPO = "Sixtheplug/ai-principal-os";

// Explicit canonical runtime allowlist supplementing deployments/robinhood-mainnet-4663-v3.1.0.json
const EXTRA_CANONICAL_ADDRESSES = [
  "0x5fFD27d236441190a93D7E8435bb21000b56b7be", // Principal #1
  "0xE253C76116fdc48DC49c7D84aA9B9dD3dE5B06ba", // Principal #2
  "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5", // Bootstrap deployer
  "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", // USDG
  "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", // WETH
  "0xCaf681a66D020601342297493863E78C959E5cb2", // SwapRouter02
  "0x94bAB9693Ba2f6358507eFfcbd372b0660AFfF9d", // Lighter RH domain
  "0x21a1c841CC0E7dA4dB82b8d5B18eE740ec5B04BD", // Principal #3
  "0xBf6ac47AAF0Eb63883911e9d7A3cc14eDca125e8", // DriverPackageStore v3.1.2
  "0x09F43b33d0C6b582ea94AD91499ae1FeeaA990e7", // X402SettlementProofDriver v3.1.2
  "0x0850C88626E37c1cCC08d4E228cBBCf54a4A4227", // ERC8004ReputationRegistry ORDER-0082
  "0xA29d757cBAf4f31CD1F8328b23fc63354Af3Cb07", // UnderwritingSlashingVault ORDER-0082
  "0xC81009ADC9BeB103EC653eD25Ee6d50664D5e125", // PrincipalAccountFactory v3.1.2 sidecar
  "0x0000000000000000000000000000000000000000", // Zero address
];

const TIER2_BLOCKED_PATTERNS = [
  /^contracts\//,
  /^\.github\/workflows\//,
  /(^|\/)signer-worker\.mjs$/,
  /(^|\/)_crypto\.mjs$/,
  /(^|\/)package\.json$/,
];

const ORDER_BLOCK_RE = /=== BEGIN_ORDER:\s*(ORDER-[A-Za-z0-9_-]+)\s*===([\s\S]*?)=== END_ORDER:\s*\1\s*===/g;
const ADDR_RE = /0x[a-fA-F0-9]{40}\b/g;

export function normalizeDocExportUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) throw new Error("DISPATCH_DOC_URL_EMPTY");
  const m = s.match(/https:\/\/docs\.google\.com\/document\/d\/([A-Za-z0-9_-]+)/);
  if (!m) {
    throw new Error(`INVALID_GOOGLE_DOC_URL:${s}`);
  }
  return `https://docs.google.com/document/d/${m[1]}/export?format=txt`;
}

export function parseOrders(plainText) {
  const text = String(plainText || "").replace(/\r\n/g, "\n");
  const orders = [];
  ORDER_BLOCK_RE.lastIndex = 0;
  let match;
  while ((match = ORDER_BLOCK_RE.exec(text)) !== null) {
    const orderId = match[1].trim();
    const rawContent = match[2].trim();
    const lines = rawContent.split("\n");
    const headers = {};
    let bodyStartIdx = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) {
        bodyStartIdx = i + 1;
        break;
      }
      const hm = line.match(/^([A-Z_]+):\s*(.*)$/);
      if (hm) {
        headers[hm[1]] = hm[2].trim();
        bodyStartIdx = i + 1;
      } else {
        bodyStartIdx = i;
        break;
      }
    }

    const body = lines.slice(bodyStartIdx).join("\n").trim();
    const sha256 = crypto.createHash("sha256").update(rawContent).digest("hex");
    orders.push({
      orderId,
      status: headers.STATUS || "PENDING",
      tier: headers.TIER || "1_SAFE_AUTOFIX",
      createdAt: headers.CREATED_AT || null,
      issues: headers.ISSUES || "",
      repos: headers.REPOS || "",
      title: headers.TITLE || orderId,
      headers,
      body,
      sha256,
    });
  }
  return orders;
}

export function loadState(statePath = DEFAULT_STATE_PATH) {
  if (!fs.existsSync(statePath)) return { completed: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return { completed: parsed?.completed && typeof parsed.completed === "object" ? parsed.completed : {} };
  } catch {
    return { completed: {} };
  }
}

export function saveState(state, statePath = DEFAULT_STATE_PATH) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

export function filterPendingOrders(orders, state = { completed: {} }) {
  const completed = state?.completed || {};
  return orders.filter((o) => {
    if (String(o.status).toUpperCase() !== "PENDING") return false;
    return !Object.prototype.hasOwnProperty.call(completed, o.orderId);
  });
}

function collectAddresses(obj, out) {
  if (!obj) return;
  if (typeof obj === "string") {
    const found = obj.match(ADDR_RE);
    if (found) for (const a of found) out.add(a.toLowerCase());
    return;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectAddresses(item, out);
    return;
  }
  if (typeof obj === "object") {
    for (const v of Object.values(obj)) collectAddresses(v, out);
  }
}

export function loadCanonicalAllowlist(manifestPath = DEFAULT_MANIFEST_PATH) {
  const allowlist = new Set(EXTRA_CANONICAL_ADDRESSES.map((a) => a.toLowerCase()));
  const candidates = [
    manifestPath,
    path.join(ROOT_DIR, "deployments", "robinhood-mainnet-4663-v3.1.1.json"),
    path.join(ROOT_DIR, "deployments", "robinhood-mainnet-4663-active.json"),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      const manifest = JSON.parse(fs.readFileSync(p, "utf8"));
      collectAddresses(manifest, allowlist);
    }
  }
  const syncPath = path.resolve(ROOT_DIR, "..", "Autonomous-Principal-", "public", "capital", "v1", "sync.json");
  if (fs.existsSync(syncPath)) {
    const syncJson = JSON.parse(fs.readFileSync(syncPath, "utf8"));
    collectAddresses(syncJson?.revokedOrDeprecatedAddressesDoNotUse, allowlist);
  }
  const capitalSyncPath = path.resolve(ROOT_DIR, "..", "Autonomous-Principal-", "api", "capital-sync.mjs");
  if (fs.existsSync(capitalSyncPath)) {
    const txt = fs.readFileSync(capitalSyncPath, "utf8");
    const m = txt.match(/const REVOKED_OR_DEPRECATED_DO_NOT_USE\s*=\s*\{[\s\S]*?\n\};/);
    if (m) collectAddresses(m[0], allowlist);
  }
  const contractsPath = path.resolve(ROOT_DIR, "..", "Autonomous-Principal-", "api", "_contracts.mjs");
  if (fs.existsSync(contractsPath)) {
    const txt = fs.readFileSync(contractsPath, "utf8");
    const m = txt.match(/export const REVOKED_[\s\S]*?\n\};/);
    if (m) collectAddresses(m[0], allowlist);
    const m2 = txt.match(/export const SUPERSEDED_[\s\S]*?\n\};/);
    if (m2) collectAddresses(m2[0], allowlist);
  }
  return allowlist;
}

export function verifyDiff({
  diffText = "",
  changedFiles = [],
  tier = "1_SAFE_AUTOFIX",
  allowlist = loadCanonicalAllowlist(),
  allowContractsCleanup = false,
} = {}) {
  const unauthorizedAddresses = [];
  const addedLines = String(diffText || "")
    .split(/\r?\n/)
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"));

  for (const line of addedLines) {
    const matches = line.match(ADDR_RE) || [];
    for (const addr of matches) {
      if (!allowlist.has(addr.toLowerCase()) && !unauthorizedAddresses.includes(addr)) {
        unauthorizedAddresses.push(addr);
      }
    }
  }

  if (unauthorizedAddresses.length > 0) {
    return {
      ok: false,
      exitCode: 2,
      error: "ADDRESS_FIREWALL_BLOCKED",
      unauthorizedAddresses,
      blockedPaths: [],
    };
  }

  const blockedPaths = [];
  if (String(tier).toUpperCase() === "1_SAFE_AUTOFIX") {
    for (const file of changedFiles) {
      const norm = String(file || "").replaceAll("\\", "/").trim();
      if (!norm) continue;
      if (allowContractsCleanup && norm === "contracts/sovereign/StateAnchor.sol") continue;
      if (TIER2_BLOCKED_PATTERNS.some((re) => re.test(norm))) {
        blockedPaths.push(norm);
      }
    }
  }

  if (blockedPaths.length > 0) {
    return {
      ok: false,
      exitCode: 3,
      error: "TIER2_PATH_BLOCKED",
      unauthorizedAddresses: [],
      blockedPaths,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    error: null,
    unauthorizedAddresses: [],
    blockedPaths: [],
  };
}

function getExportUrl(configPath = DEFAULT_CONFIG_PATH) {
  if (process.env.DISPATCH_DOC_URL) {
    return normalizeDocExportUrl(process.env.DISPATCH_DOC_URL);
  }
  if (!fs.existsSync(configPath)) {
    throw new Error(`MISSING_DISPATCH_CONFIG:${configPath}`);
  }
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return normalizeDocExportUrl(cfg.exportUrl || cfg.docUrl);
}

function formatPendingMarkdown(pending) {
  const parts = [`# Pending Dispatch Orders (${pending.length})`, ""];
  for (const o of pending) {
    parts.push(`## ${o.orderId} — ${o.title}`);
    parts.push(`- **STATUS:** \`${o.status}\``);
    parts.push(`- **TIER:** \`${o.tier}\``);
    if (o.createdAt) parts.push(`- **CREATED_AT:** \`${o.createdAt}\``);
    if (o.repos) parts.push(`- **REPOS:** \`${o.repos}\``);
    if (o.issues) parts.push(`- **ISSUES:** \`${o.issues}\``);
    parts.push(`- **SHA256:** \`${o.sha256}\``);
    parts.push("", o.body, "");
  }
  return parts.join("\n");
}

async function pullOrders({ exportUrl, statePath = DEFAULT_STATE_PATH }) {
  const res = await fetch(exportUrl, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`DISPATCH_FETCH_FAILED:HTTP_${res.status}`);
  }
  const txt = await res.text();
  const allOrders = parseOrders(txt);
  const state = loadState(statePath);
  const pending = filterPendingOrders(allOrders, state);
  return { totalParsed: allOrders.length, pendingCount: pending.length, pending };
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes("--pull")) {
    const exportUrl = getExportUrl();
    const result = await pullOrders({ exportUrl });
    console.log(JSON.stringify(result, null, 2));
    if (result.pending.length > 0) {
      console.log("\n" + formatPendingMarkdown(result.pending));
    }
    return;
  }

  if (args.includes("--verify-diff")) {
    const repoPath = path.resolve(getArgValue(args, "--verify-diff") || ".");
    const tier = getArgValue(args, "--tier") || "1_SAFE_AUTOFIX";
    const allowContractsCleanup = args.includes("--allow-contracts-cleanup");
    const unstagedDiff = execFileSync("git", ["diff"], { cwd: repoPath, encoding: "utf8" });
    const stagedDiff = execFileSync("git", ["diff", "--cached"], { cwd: repoPath, encoding: "utf8" });
    const unstagedFiles = execFileSync("git", ["diff", "--name-only"], { cwd: repoPath, encoding: "utf8" });
    const stagedFiles = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repoPath, encoding: "utf8" });
    const changedFiles = Array.from(
      new Set(
        `${unstagedFiles}\n${stagedFiles}`
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );
    const check = verifyDiff({
      diffText: `${unstagedDiff}\n${stagedDiff}`,
      changedFiles,
      tier,
      allowContractsCleanup,
    });
    console.log(JSON.stringify({ repoPath, tier, ...check }, null, 2));
    if (!check.ok) process.exit(check.exitCode);
    return;
  }

  if (args.includes("--complete")) {
    const orderId = getArgValue(args, "--complete");
    if (!orderId) throw new Error("MISSING_ORDER_ID");
    const receipt = getArgValue(args, "--receipt") || "completed";
    const issuesRaw = getArgValue(args, "--issues") || "";
    const notifyIssue = args.includes("--notify-issue");
    const sha256 = getArgValue(args, "--sha256") || null;
    const vercelDeploymentId = getArgValue(args, "--vercel-id") || null;
    const commitsRaw = getArgValue(args, "--commits") || null;

    const state = loadState();
    state.completed[orderId] = {
      sha256,
      completedAt: new Date().toISOString(),
      receipt,
      commits: commitsRaw ? commitsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [],
      vercelDeploymentId,
    };
    saveState(state);

    const issues = issuesRaw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s));
    for (const num of issues) {
      execFileSync("gh", ["issue", "comment", num, "--repo", TARGET_REPO, "--body", `[RECEIPT] ${orderId}\n\n${receipt}`], { stdio: "inherit" });
      execFileSync("gh", ["issue", "close", num, "--repo", TARGET_REPO], { stdio: "inherit" });
    }
    if (notifyIssue && issues.length === 0) {
      const createdUrl = execFileSync(
        "gh",
        ["issue", "create", "--repo", TARGET_REPO, "--title", `[RECEIPT] ${orderId}`, "--body", receipt],
        { encoding: "utf8" }
      ).trim();
      const numMatch = createdUrl.match(/\/issues\/(\d+)/);
      if (numMatch) {
        execFileSync("gh", ["issue", "close", numMatch[1], "--repo", TARGET_REPO], { stdio: "inherit" });
      }
    }
    console.log(JSON.stringify({ ok: true, completed: orderId, statePath: DEFAULT_STATE_PATH }));
    return;
  }

  if (args.includes("--watch")) {
    const intervalArg = getArgValue(args, "--watch");
    const intervalSec = Math.max(15, Number(intervalArg) || 120);
    const exportUrl = getExportUrl();
    console.log(`Watching ${exportUrl} every ${intervalSec}s...`);
    const tick = async () => {
      try {
        const result = await pullOrders({ exportUrl });
        if (result.pending.length > 0) {
          fs.writeFileSync(DEFAULT_PENDING_MD_PATH, formatPendingMarkdown(result.pending));
          console.log(`[DISPATCH_WAKE] ${result.pending.length} pending order(s) written to ${DEFAULT_PENDING_MD_PATH}`);
        } else {
          console.log(`[DISPATCH_IDLE] ${new Date().toISOString()} no pending orders`);
        }
      } catch (err) {
        console.error(`[DISPATCH_ERR] ${err?.message || err}`);
      }
    };
    await tick();
    setInterval(tick, intervalSec * 1000);
    return;
  }

  console.error("Usage: node scripts/dispatch-poller.mjs --pull | --verify-diff <repoPath> [--tier <tier>] | --complete <ORDER_ID> --receipt <text> [--issues 1,2] [--notify-issue] | --watch [intervalSec]");
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("DISPATCH_POLLER_ERROR:", err?.message || err);
    process.exit(1);
  });
}
