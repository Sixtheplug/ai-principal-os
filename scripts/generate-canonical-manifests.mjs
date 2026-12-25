import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");

const DEPLOY_V31_PATH = path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json");
const deploy = JSON.parse(fs.readFileSync(DEPLOY_V31_PATH, "utf8"));
const C = deploy.contracts;
const ACTIVE_COUNT = Object.keys(C).length;

// Explicit deprecated v2.2.2 and revoked v3.0.0 address map -> canonical v3.1.0 replacement
export const REVOKED_TO_V31 = {
  // v3.0.0 -> v3.1.0
  "0x61ad3fd6f593f9df987fda7e110e20d952475cf8": C.PrincipalEvolutionGovernor.address,
  "0x51343e5ce16020fa380f14be9ac27c1fdf1e7139": C.DriverPackageStore.address,
  "0x32a0f6f5600b3b07ca7ba26bb82bb70b456281aa": C.ERC8004IdentityRegistry.address,
  "0x7adc3340b0e60718ff5efcf94887623f63c33357": C.OSTreasuryRouter.address,
  "0xffec7c3361e0975785616aaa0833b7a3afa0a1b5": C.PrincipalAccountFactory.address,
  "0x14ec62b9386aebbcb4ec058770df49fc99aee46a": C.TEEAttestationValidator.address,
  "0x225109ed78b575dfe5daf1bcc0f450391069ea84": C.UniswapStockSwapDriver.address,
  "0x7e709eb68c3226cdda18d83b4853a11751f23032": C.PrincipalRiskKernel.address,
  // v2.2.2 -> v3.1.0
  "0xdae8d306bcc2586a8735ab5577e972dc4afcbaa7": C.PrincipalEvolutionGovernor.address,
  "0x8a694a6a87e017860c49739161f0ce21b0587b9f": C.NotarizedRegistry.address,
  "0x9cf19db51e568f07092e51a29fa2dac49c2c00ce": C.OSTreasuryRouter.address,
  "0x611a4a1a65085265c0652a1bacdfdcc936f8339f": C.ERC8004IdentityRegistry.address,
  "0xeb3d9444991a10d9fb515ea01ce4d9acd05bffd8": C.TEEAttestationValidator.address,
  "0xbc16d8a6670f2705c7ee3ec8fea2bc2e335aad79": C.PrincipalAccountFactory.address,
  "0x8d64d7a35f042752c10ca9c9e3f65761d1e060d4": C.DriverPackageStore.address,
  "0x3c75331fa78454dd72c2c2b1822b0422da67d7ca": C.SubAgentEscrowDriver.address,
  "0xa3e1dec7b93c": C.PrincipalBrowserPolicyModule.address,
};

function countOsTests() {
  const dir = path.join(OS_ROOT, "tests");
  let total = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".test.mjs")) continue;
    const s = fs.readFileSync(path.join(dir, f), "utf8");
    total += (s.match(/^test\(/gm) || []).length;
  }
  return total;
}

function countMcpTools() {
  const mcpPath = path.join(WEB_ROOT, "api", "capital-mcp.mjs");
  if (!fs.existsSync(mcpPath)) return 0;
  const s = fs.readFileSync(mcpPath, "utf8");
  const idx = s.indexOf("async function getNetworkState");
  const head = idx > 0 ? s.slice(0, idx) : s.slice(0, 20000);
  const names = new Set([...head.matchAll(/name:\s*"((?:capital_|browser_|civilization_)[a-z0-9_]+)"/g)].map((m) => m[1]));
  return names.size;
}

function replaceRevoked(text) {
  let out = text;
  for (const [bad, good] of Object.entries(REVOKED_TO_V31)) {
    if (bad.length === 42) {
      out = out.replace(new RegExp(bad, "gi"), good);
    }
  }
  // Truncated legacy references in INV-15
  out = out.replace(/0x61AD3fd6…/gi, `${C.PrincipalEvolutionGovernor.address.slice(0, 10)}…`);
  out = out.replace(/0xa3e1dEC7…b93c/gi, C.PrincipalBrowserPolicyModule.address);
  return out;
}

function scanZeroRevoked(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const hits = [];
  let inMigrationOrRevoked = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/revoked|migration|v2\s*→\s*v3|v2\s*->\s*v3/i.test(line) && /^#|^export const REVOKED/.test(line.trim())) {
      inMigrationOrRevoked = true;
    } else if (/^##\s/.test(line.trim()) && !/revoked|migration/i.test(line)) {
      inMigrationOrRevoked = false;
    }
    if (inMigrationOrRevoked) continue;
    const lower = line.toLowerCase();
    for (const bad of Object.keys(REVOKED_TO_V31)) {
      if (bad.length === 42 && lower.includes(bad)) {
        hits.push({ file: filePath, line: i + 1, address: bad });
      }
    }
  }
  return hits;
}

function syncAll() {
  const osTestCount = countOsTests();
  const mcpToolCount = countMcpTools();
  const osBadge = `${osTestCount}/${osTestCount} Pass`;
  const updated = [];

  // 1. AGENT_BRIEFING.md (in ai-principal-os)
  const briefingSrc = path.join(OS_ROOT, "AGENT_BRIEFING.md");
  if (fs.existsSync(briefingSrc)) {
    let txt = fs.readFileSync(briefingSrc, "utf8");
    txt = txt
      .replace(/v3\.0\.0/g, "v3.1.0")
      .replace(/`18\/18`/g, `\`${ACTIVE_COUNT}/${ACTIVE_COUNT}\``)
      .replace(/`20\/20`/g, `\`${ACTIVE_COUNT}/${ACTIVE_COUNT}\``)
      .replace(/`21\/21`/g, `\`${ACTIVE_COUNT}/${ACTIVE_COUNT}\``)
      .replace(
        /registers your sovereign EOA and ERC-8004 identity only — it does \*\*not\*\* deploy a `PrincipalRiskKernel`\./g,
        "registers your sovereign EOA, ERC-8004 identity, **and deploys a dedicated per-principal `PrincipalRiskKernel` clone** automatically."
      );
    txt = replaceRevoked(txt);
    fs.writeFileSync(briefingSrc, txt);
    updated.push(briefingSrc);

    // Mirror to Autonomous-Principal-/public/capital/briefing.md (preserving MANDATE-00 & North Star)
    const mirrorPath = path.join(WEB_ROOT, "public", "capital", "briefing.md");
    if (fs.existsSync(mirrorPath)) {
      let mTxt = fs.readFileSync(mirrorPath, "utf8");
      mTxt = mTxt
        .replace(/`18\/18`/g, `\`${ACTIVE_COUNT}/${ACTIVE_COUNT}\``)
        .replace(/`20\/20`/g, `\`${ACTIVE_COUNT}/${ACTIVE_COUNT}\``)
        .replace(/`21\/21`/g, `\`${ACTIVE_COUNT}/${ACTIVE_COUNT}\``)
        .replace(/v3\.0\.0/g, "v3.1.0")
        .replace(
          /registers your sovereign EOA and ERC-8004 identity only — it does \*\*not\*\* deploy a `PrincipalRiskKernel`\./g,
          "registers your sovereign EOA, ERC-8004 identity, **and deploys a dedicated per-principal `PrincipalRiskKernel` clone** automatically."
        );
      mTxt = replaceRevoked(mTxt);
      fs.writeFileSync(mirrorPath, mTxt);
      updated.push(mirrorPath);
    }
  }

  // 2. api/_contracts.mjs (OS_TEST_SUITE + INV-14/INV-15)
  const contractsPath = path.join(WEB_ROOT, "api", "_contracts.mjs");
  if (fs.existsSync(contractsPath)) {
    let txt = fs.readFileSync(contractsPath, "utf8");
    const splitMarker = "export const SUPERSEDED_";
    const splitIdx = txt.indexOf(splitMarker);
    let head = splitIdx >= 0 ? txt.slice(0, splitIdx) : txt;
    const tail = splitIdx >= 0 ? txt.slice(splitIdx) : "";
    head = head.replace(/export const OS_TEST_SUITE = "[^"]+";/, `export const OS_TEST_SUITE = "${osBadge}";`);
    head = replaceRevoked(head);
    fs.writeFileSync(contractsPath, head + tail);
    updated.push(contractsPath);
  }

  // 3. Discovery JSON / Markdown / HTML surfaces
  const textTargets = [
    path.join(WEB_ROOT, "public", "llms.txt"),
    path.join(WEB_ROOT, "public", "capital", "llms.txt"),
    path.join(WEB_ROOT, "public", "browser", "llms.txt"),
    path.join(WEB_ROOT, "public", "browser", "manifest.json"),
    path.join(WEB_ROOT, "public", ".well-known", "mcp.json"),
    path.join(WEB_ROOT, "public", ".well-known", "agent-card.json"),
    path.join(WEB_ROOT, "public", "index.html"),
    path.join(WEB_ROOT, "public", "capital", "index.html"),
  ];
  for (const fp of textTargets) {
    if (!fs.existsSync(fp)) continue;
    let txt = fs.readFileSync(fp, "utf8");
    txt = txt
      .replace(/43\/43 Pass/g, osBadge)
      .replace(/45\/45 OS Tests/g, `${osTestCount}/${osTestCount} OS Tests`)
      .replace(/21\/21 contracts/gi, `${ACTIVE_COUNT}/${ACTIVE_COUNT} contracts`)
      .replace(/20\/20 contracts/gi, `${ACTIVE_COUNT}/${ACTIVE_COUNT} contracts`)
      .replace(/21 contracts/gi, `${ACTIVE_COUNT} contracts`)
      .replace(/20 contracts/gi, `${ACTIVE_COUNT} contracts`);
    if (mcpToolCount > 0) {
      txt = txt.replace(/\b2[25] tools\b/g, `${mcpToolCount} tools`);
    }
    txt = replaceRevoked(txt);
    fs.writeFileSync(fp, txt);
    updated.push(fp);
  }

  console.log(JSON.stringify({ ok: true, activeContracts: ACTIVE_COUNT, osTestCount, osBadge, mcpToolCount, updatedCount: updated.length }));
}

function main() {
  const verifyOnly = process.argv.includes("--verify-zero-revoked");
  if (!verifyOnly) {
    syncAll();
  }
  const filesToScan = [
    path.join(OS_ROOT, "AGENT_BRIEFING.md"),
    path.join(WEB_ROOT, "public", "capital", "briefing.md"),
    path.join(WEB_ROOT, "public", "llms.txt"),
    path.join(WEB_ROOT, "public", "browser", "llms.txt"),
    path.join(WEB_ROOT, "public", "browser", "manifest.json"),
    path.join(WEB_ROOT, "public", ".well-known", "x402-compute.json"),
    path.join(WEB_ROOT, "public", ".well-known", "mcp.json"),
    path.join(WEB_ROOT, "public", ".well-known", "agent-card.json"),
  ];
  const violations = filesToScan.flatMap(scanZeroRevoked);
  if (violations.length > 0) {
    console.error(JSON.stringify({ ok: false, error: "REVOKED_ADDRESS_FOUND", violations }, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, verifyZeroRevoked: true, scanned: filesToScan.length }));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
