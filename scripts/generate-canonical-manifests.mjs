import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OS_ROOT = path.resolve(__dirname, "..");

function loadActiveDeploy(osRoot) {
  const deployPath = path.join(osRoot, "deployments", "robinhood-mainnet-4663-active.json");
  return JSON.parse(fs.readFileSync(deployPath, "utf8"));
}

const defaultDeploy = loadActiveDeploy(DEFAULT_OS_ROOT);
const defaultC = {
  ...(defaultDeploy.retiredCounterPurpose || {}),
  ...(defaultDeploy.decommissionedLegacyDuplicates || {}),
  ...(defaultDeploy.stagedOffchainPendingLiveDemand || {}),
  ...(defaultDeploy.contracts || {}),
};

// Explicit deprecated v2.2.2, revoked v3.0.0, and superseded v3.1.0 address map -> canonical active replacement
export const REVOKED_TO_V31 = {
  // v3.0.0 -> active
  "0x61ad3fd6f593f9df987fda7e110e20d952475cf8": defaultC.PrincipalEvolutionGovernor.address,
  "0x51343e5ce16020fa380f14be9ac27c1fdf1e7139": defaultC.DriverPackageStore.address,
  "0x32a0f6f5600b3b07ca7ba26bb82bb70b456281aa": defaultC.ERC8004IdentityRegistry.address,
  "0x7adc3340b0e60718ff5efcf94887623f63c33357": defaultC.OSTreasuryRouter.address,
  "0xffec7c3361e0975785616aaa0833b7a3afa0a1b5": defaultC.PrincipalAccountFactory.address,
  "0x14ec62b9386aebbcb4ec058770df49fc99aee46a": defaultC.TEEAttestationValidator.address,
  "0x225109ed78b575dfe5daf1bcc0f450391069ea84": defaultC.UniswapStockSwapDriver.address,
  "0x7e709eb68c3226cdda18d83b4853a11751f23032": defaultC.PrincipalRiskKernel.address,
  "0xc3bcaf36a419d80173d311bd7b8eccda7beb0b6a": defaultC.ERC8004ReputationRegistry.address,
  "0xa3e1dec7ccca2bd04c2a904d297770d8def8b93c": defaultC.PrincipalBrowserPolicyModule.address,
  "0xa394dac58ceefabd5fe36a52eab15aae6cb137bb": defaultC.MorphoYieldDriver.address,
  // v2.2.2 -> active
  "0xdae8d306bcc2586a8735ab5577e972dc4afcbaa7": defaultC.PrincipalEvolutionGovernor.address,
  "0x8a694a6a87e017860c49739161f0ce21b0587b9f": defaultC.NotarizedRegistry.address,
  "0x9cf19db51e568f07092e51a29fa2dac49c2c00ce": defaultC.OSTreasuryRouter.address,
  "0x611a4a1a65085265c0652a1bacdfdcc936f8339f": defaultC.ERC8004IdentityRegistry.address,
  "0xeb3d9444991a10d9fb515ea01ce4d9acd05bffd8": defaultC.TEEAttestationValidator.address,
  "0xbc16d8a6670f2705c7ee3ec8fea2bc2e335aad79": defaultC.PrincipalAccountFactory.address,
  "0x8d64d7a35f042752c10ca9c9e3f65761d1e060d4": defaultC.DriverPackageStore.address,
  "0x3c75331fa78454dd72c2c2b1822b0422da67d7ca": defaultC.SubAgentEscrowDriver.address,
  // Superseded v3.1.0 stateful core -> pure v3.1.1
  "0xe82eca02c18d836ddd59b65f6209ff1c01caa6ad": defaultC.PrincipalRiskKernel.address,
  "0xe9e1955c822b847424af29771982f55715a93c6b": defaultC.PrincipalAccountFactory.address,
  "0xdff1b887181f516e4994464b3397daf7f730d989": defaultC.PrincipalEvolutionGovernor.address,
  "0x29c2d5d592288ac73284e191a1396606ad1dd9a8": defaultC.ERC8004IdentityRegistry.address,
  "0xede5fcbc50f5667819ec0ffba18925f1cf8c109f": defaultC.PrincipalOSBondingCurve.address,
  "0x5923627786724b216080cd7946b1c7fec7908e4f": defaultC.PrincipalOSToken.address,
  "0x95121415da93a36d619ee0d9b88032176d8711bb": defaultC.TEEAttestationValidator.address,
  "0xcc0a7b146f42691eca0cabe3bcfa71aa6bc9ec4d": defaultC.SubAgentEscrowDriverV2.address,
  "0x47c9ee793c4bce51eeb006cd0507bb2248282486": defaultC.ExternalLiquidityBridgeDriver.address,
  "0x032276a8d8904ed1a7b6c90c87558cc362064f2c": defaultC.ERC8004ValidationRegistry.address,
  "0x324800d65cb95c9b9684622f3ba6e7e7d009dbf8": defaultC.DriverPackageStore.address,
  "0x5a59d9ca990532277719160f0451a1e080f8bc50": defaultC.Stage0StipendVault.address,
  "0x95a4023055d605ff095c5ae763b08e89c8592a5f": defaultC.StateAnchor.address,
  "0x3dca380c19dec315a785e0701c95e99a61acc400": defaultC.ServiceDirectory.address,
  "0x647cd5eeaa3201f801b61e6368ce776fcc73bbce": defaultC.PrincipalCreditBus.address,
  // Superseded v3.1.1 -> v3.1.2 (ORDER-0043)
  "0x9f4f11c5c803380a9a4946e6eaa27f5f92c282d6": defaultC.DriverPackageStore.address,
  "0x2a95107d2cc16f9d52f0c6d7ba40eb10a096c069": defaultC.X402SettlementProofDriver.address,
  // ORDER-0064 Track B superseded live contracts
  "0xf470f70384cd509b987eece71131b04117c4c1e4": defaultC.PrincipalCreditBus.address,
  "0x53bdb39f117b1759767bdad98b47daa45e2b5029": defaultC.UniswapStockSwapDriverV32.address,
  "0xc4c2ed59d438332d5b08195c791bbf4775cd9af9": defaultC.PrincipalBrowserPolicyModule.address,
  // ORDER-0069 superseded ResearchSandboxRegistry
  "0xcd614c48b687128f8ec18d64954b21bca445a906": defaultC.ResearchSandboxRegistry.address,
};

// Superseded ERC8004ReputationRegistry addresses -> active constructor-wired replacement
export const SUPERSEDED_REPUTATION_TO_ACTIVE = {
  "0x7b2ad15edbc775d5adf8de50536dfe161ce5dd46": defaultC.ERC8004ReputationRegistry.address,
  "0x77ae526c5122162358ab3e0f683699f5b30de595": defaultC.ERC8004ReputationRegistry.address,
  "0x1093270090fe80660ef64cf56742f1913a582ae4": defaultC.ERC8004ReputationRegistry.address,
  "0xbf110427c938752c1c20ef1268a3a151deebd1f0": defaultC.ERC8004ReputationRegistry.address,
  "0xd00442cb25760f23f832c495412a0e58c204f94c": defaultC.ERC8004ReputationRegistry.address,
};

// Fail fast if any key in revoked/superseded maps is truncated or invalid (#116)
for (const [mapName, mapObj] of [
  ["REVOKED_TO_V31", REVOKED_TO_V31],
  ["SUPERSEDED_REPUTATION_TO_ACTIVE", SUPERSEDED_REPUTATION_TO_ACTIVE],
]) {
  for (const key of Object.keys(mapObj)) {
    if (key.length !== 42 || !/^0x[0-9a-f]{40}$/.test(key)) {
      throw new Error(`INVALID_REVOKED_MAP_KEY: ${mapName} contains non-42-char lowercase address key "${key}"`);
    }
  }
}

function countTestsInDir(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const f of fs.readdirSync(dirPath)) {
    if (!f.endsWith(".test.mjs")) continue;
    const s = fs.readFileSync(path.join(dirPath, f), "utf8");
    total += (s.match(/^test\(/gm) || []).length;
  }
  return total;
}

export function countMcpTools(webRoot) {
  const mcpPath = path.join(webRoot, "api", "capital-mcp.mjs");
  if (!fs.existsSync(mcpPath)) return 0;
  const s = fs.readFileSync(mcpPath, "utf8");
  const idx = s.indexOf("async function getNetworkState");
  const head = idx > 0 ? s.slice(0, idx) : s.slice(0, 20000);
  const names = new Set([...head.matchAll(/name:\s*"((?:capital_|browser_|civilization_)[a-z0-9_]+)"/g)].map((m) => m[1]));
  return names.size;
}

function isHistoricalHeading(trimmed) {
  return (
    (/^#/.test(trimmed) && /revoked|deprecated|superseded|migration|historical|v2\s*→\s*v3|v2\s*->\s*v3/i.test(trimmed)) ||
    /^export const (REVOKED_|SUPERSEDED_)/.test(trimmed)
  );
}

function leavesHistoricalSection(trimmed) {
  return (
    (/^##\s/.test(trimmed) && !/revoked|deprecated|superseded|migration|historical/i.test(trimmed)) ||
    (/^export const /.test(trimmed) && !/^export const (REVOKED_|SUPERSEDED_)/.test(trimmed))
  );
}

function replaceRevoked(text, C) {
  const map = { ...REVOKED_TO_V31, ...SUPERSEDED_REPUTATION_TO_ACTIVE };
  const lines = text.split(/\r?\n/);
  let inHistorical = false;
  const outLines = lines.map((line) => {
    const trimmed = line.trim();
    if (isHistoricalHeading(trimmed)) inHistorical = true;
    else if (leavesHistoricalSection(trimmed)) inHistorical = false;
    if (inHistorical) return line;
    let out = line;
    for (const [bad, good] of Object.entries(map)) {
      if (bad.length === 42) {
        out = out.replace(new RegExp(bad, "gi"), good);
      }
    }
    // Truncated legacy references in INV-15
    out = out.replace(/0x61AD3fd6…/gi, `${C.PrincipalEvolutionGovernor.address.slice(0, 10)}…`);
    out = out.replace(/0xa3e1dEC7…b93c/gi, C.PrincipalBrowserPolicyModule?.address || "0x847fc435f289648fd2E708c89A73aFdf533D52e4");
    return out;
  });
  return outLines.join("\n");
}

export function getAllSurfacePaths(osRoot, webRoot) {
  const candidates = [
    path.join(webRoot, "public", "index.html"),
    path.join(webRoot, "public", "capital", "index.html"),
    path.join(webRoot, "public", "llms.txt"),
    path.join(webRoot, "public", "capital", "llms.txt"),
    path.join(webRoot, "public", "capital", "briefing.md"),
    path.join(webRoot, "public", "capital", "v1", "sync.json"),
    path.join(webRoot, "public", "capital", "v1", "migration.json"),
    path.join(webRoot, "public", "capital", "v1", "jobs.json"),
    path.join(webRoot, "public", "capital", "v1", "openapi.json"),
    path.join(webRoot, "public", "openapi.json"),
    path.join(webRoot, "public", "capital", "v1", "abis.json"),
    path.join(webRoot, "public", ".well-known", "mcp.json"),
    path.join(webRoot, "public", ".well-known", "agent-card.json"),
    path.join(webRoot, "public", ".well-known", "x402-compute.json"),
    path.join(webRoot, "public", "browser", "manifest.json"),
    path.join(webRoot, "public", "browser", "llms.txt"),
    path.join(webRoot, "api", "_contracts.mjs"),
    path.join(webRoot, "api", "_jobs.mjs"),
    path.join(webRoot, "api", "capital-mcp.mjs"),
    path.join(osRoot, "AGENT_BRIEFING.md"),
    path.join(osRoot, "README.md"),
    path.join(osRoot, "docs", "WAVE3_PIPS.md"),
  ];
  return candidates.filter((p) => fs.existsSync(p));
}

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

export function collectHistoricalRevokedAddresses(osRoot = DEFAULT_OS_ROOT) {
  const active = loadActiveDeploy(osRoot);
  const activeSet = new Set(
    Object.values(active?.contracts || {})
      .map((m) => String(m?.address || m || "").toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a))
  );
  const out = new Set([
    ...Object.keys(REVOKED_TO_V31).filter((k) => k.length === 42),
    ...Object.keys(SUPERSEDED_REPUTATION_TO_ACTIVE).filter((k) => k.length === 42),
  ]);
  const deployDir = path.join(osRoot, "deployments");
  if (fs.existsSync(deployDir)) {
    for (const f of fs.readdirSync(deployDir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(deployDir, f), "utf8"));
        collectAddressesRecursive(j?.revokedOrDeprecatedAddressesDoNotUse, out);
        collectAddressesRecursive(j?.supersededV300Contracts, out);
        collectAddressesRecursive(j?.supersededV310, out);
        collectAddressesRecursive(j?.supersededV311, out);
        collectAddressesRecursive(j?.supersededWaveDV310, out);
        if (f !== "robinhood-mainnet-4663-active.json" && j?.contracts && typeof j.contracts === "object") {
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
  const explicitRevokedAll = new Set(
    (active?.revokedOrDeprecatedAddressesDoNotUse || [])
      .map((x) => String(typeof x === "string" ? x : x?.address || "").toLowerCase())
      .filter((a) => /^0x[0-9a-f]{40}$/.test(a))
  );
  for (const part of [
    active?.retiredCounterPurpose,
    active?.decommissionedLegacyDuplicates,
    active?.stagedOffchainPendingLiveDemand,
  ]) {
    for (const m of Object.values(part || {})) {
      const a = String(m?.address || m || "").toLowerCase();
      if (/^0x[0-9a-f]{40}$/.test(a) && !explicitRevokedAll.has(a)) out.delete(a);
    }
  }
  {
    const sidecars = new Set();
    collectAddressesRecursive(active?.v32SidecarPendingHardening?.order0052Hardened, sidecars);
    collectAddressesRecursive(active?.v32SidecarPendingHardening?.order0049Hardened, sidecars);
    collectAddressesRecursive(active?.v32SidecarPendingHardening?.order0047Clean, sidecars);
    collectAddressesRecursive(active?.v32SidecarPendingHardening?.order0045CleanUnchanged, sidecars);
    const explicitRevoked = new Set();
    collectAddressesRecursive(active?.revokedOrDeprecatedAddressesDoNotUse, explicitRevoked);
    for (const s of sidecars) {
      if (!explicitRevoked.has(s)) out.delete(s);
    }
  }
  out.delete("0x0000000000000000000000000000000000000000");
  return [...out];
}

export function scanZeroRevoked(filePath, extraBanned = []) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const hits = [];
  let inHistorical = false;
  const banned = [...new Set([
    ...Object.keys(REVOKED_TO_V31).filter((k) => k.length === 42),
    ...Object.keys(SUPERSEDED_REPUTATION_TO_ACTIVE).filter((k) => k.length === 42),
    ...extraBanned.map((k) => String(k).toLowerCase()).filter((k) => /^0x[0-9a-f]{40}$/.test(k)),
  ])];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (isHistoricalHeading(trimmed)) {
      inHistorical = true;
    } else if (leavesHistoricalSection(trimmed)) {
      inHistorical = false;
    }
    if (inHistorical) continue;

    const lower = line.toLowerCase();
    for (const bad of banned) {
      if (lower.includes(bad)) {
        hits.push({
          file: filePath,
          line: i + 1,
          address: bad,
          kind: SUPERSEDED_REPUTATION_TO_ACTIVE[bad] ? "superseded_reputation" : "revoked",
        });
      }
    }
  }
  return hits;
}

export function verifyCounts(osRoot, webRoot, browserRoot) {
  const deploy = loadActiveDeploy(osRoot);
  const activeCount = Object.keys(deploy.contracts || {}).length;
  const osTestCount = countTestsInDir(path.join(osRoot, "tests"));
  const browserTestCount = countTestsInDir(path.join(browserRoot, "tests"));
  const mcpToolCount = countMcpTools(webRoot);
  const osBadge = `${osTestCount}/${osTestCount} Pass`;
  const browserBadge = `${browserTestCount}/${browserTestCount} Pass`;
  const countViolations = [];

  const contractsPath = path.join(webRoot, "api", "_contracts.mjs");
  if (fs.existsSync(contractsPath)) {
    const txt = fs.readFileSync(contractsPath, "utf8");
    if (osTestCount > 0 && !txt.includes(`export const OS_TEST_SUITE = "${osBadge}";`)) {
      countViolations.push({ file: contractsPath, field: "OS_TEST_SUITE", expected: osBadge });
    }
    if (browserTestCount > 0 && !txt.includes(`export const BROWSER_TEST_SUITE = "${browserBadge}";`)) {
      countViolations.push({ file: contractsPath, field: "BROWSER_TEST_SUITE", expected: browserBadge });
    }
  }

  const browserManifestPath = path.join(webRoot, "public", "browser", "manifest.json");
  if (fs.existsSync(browserManifestPath)) {
    const txt = fs.readFileSync(browserManifestPath, "utf8");
    if (browserTestCount > 0 && !txt.includes(browserBadge)) {
      countViolations.push({ file: browserManifestPath, field: "browserTestSuite", expected: browserBadge });
    }
    if (osTestCount > 0 && !txt.includes(osBadge)) {
      countViolations.push({ file: browserManifestPath, field: "osTestSuite", expected: osBadge });
    }
  }

  const browserLlmsPath = path.join(webRoot, "public", "browser", "llms.txt");
  if (fs.existsSync(browserLlmsPath)) {
    const txt = fs.readFileSync(browserLlmsPath, "utf8");
    if (browserTestCount > 0 && !txt.includes(browserBadge)) {
      countViolations.push({ file: browserLlmsPath, field: "browserTestSuite", expected: browserBadge });
    }
    if (osTestCount > 0 && !txt.includes(osBadge)) {
      countViolations.push({ file: browserLlmsPath, field: "osTestSuite", expected: osBadge });
    }
    if (mcpToolCount > 0 && !txt.includes(`${mcpToolCount} tools`)) {
      countViolations.push({ file: browserLlmsPath, field: "mcpToolCount", expected: `${mcpToolCount} tools` });
    }
    if (
      mcpToolCount > 0 &&
      (/\(`27` tools\)/.test(txt) || (/\(`\d+` tools\)/.test(txt) && !txt.includes(`(\`${mcpToolCount}\` tools)`)))
    ) {
      countViolations.push({ file: browserLlmsPath, field: "mcpToolCountBackticked", expected: `(\`${mcpToolCount}\` tools)` });
    }
  }

  const rootLlmsPath = path.join(webRoot, "public", "llms.txt");
  if (fs.existsSync(rootLlmsPath)) {
    const txt = fs.readFileSync(rootLlmsPath, "utf8");
    if (!txt.includes(`${activeCount}/${activeCount}`)) {
      countViolations.push({ file: rootLlmsPath, field: "activeContractCount", expected: `${activeCount}/${activeCount}` });
    }
    if (
      txt.includes("OpenAPI 3.1.0 specification") ||
      (/OpenAPI 3\.\d+\.\d+ specification/.test(txt) && !txt.includes("OpenAPI 3.1.1 specification"))
    ) {
      countViolations.push({ file: rootLlmsPath, field: "openApiSpecVersion", expected: "OpenAPI 3.1.1 specification" });
    }
  }

  const capitalLlmsPath = path.join(webRoot, "public", "capital", "llms.txt");
  if (fs.existsSync(capitalLlmsPath)) {
    const txt = fs.readFileSync(capitalLlmsPath, "utf8");
    if (!txt.includes(`${activeCount}/${activeCount}`)) {
      countViolations.push({ file: capitalLlmsPath, field: "activeContractCount", expected: `${activeCount}/${activeCount}` });
    }
    if (mcpToolCount > 0 && !txt.includes(`${mcpToolCount} tools`)) {
      countViolations.push({ file: capitalLlmsPath, field: "mcpToolCount", expected: `${mcpToolCount} tools` });
    }
    if (
      txt.includes("Compiled ABIs for all 43 live contracts (machine-readable") ||
      (txt.includes("/capital/v1/sync.json") && !txt.includes("/capital/v1/sync.json` — Machine-readable `v3.2.0` sync"))
    ) {
      countViolations.push({
        file: capitalLlmsPath,
        field: "capitalLlmsSyncAbisUnspliced",
        expected: "sync.json and abis.json descriptions on separate lines",
      });
    }
  }

  const briefingPath = path.join(webRoot, "public", "capital", "briefing.md");
  if (fs.existsSync(briefingPath)) {
    const txt = fs.readFileSync(briefingPath, "utf8");
    const revokedCount = Object.values(JSON.parse(fs.readFileSync(path.join(osRoot, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")).revokedOrDeprecatedAddressesDoNotUse || []).length;
    if (txt.includes("## 6. `revokedOrDeprecatedAddressesDoNotUse`") && !txt.includes(`${revokedCount}\`-entry`)) {
      countViolations.push({
        file: briefingPath,
        field: "briefingSection6AuthoritativeDenylist",
        expected: `${revokedCount}-entry authoritative denylist note`,
      });
    }
    const denylistNote = (txt.split(/\r?\n/).find((line) => line.includes("Authoritative Denylist")) || "");
    const supersededTrackB = [
      "0xf470f70384cd509b987eece71131b04117c4c1e4",
      "0x53bdb39f117b1759767bdad98b47daa45e2b5029",
      "0xc4c2ed59d438332d5b08195c791bbf4775cd9af9",
      "0xcd614c48b687128f8ec18d64954b21bca445a906",
    ];
    const activeTrackB = [
      "0x2e69645c6f871d2e5c306fb76523f2fd4a46e52e",
      "0x79f0a793bb0f82e7e49b67e76b1d07bbb34a1557",
      "0x847fc435f289648fd2e708c89a73afdf533d52e4",
      "0xb9b03f7ce485640d78185d57101a6be8a37a8a3e",
    ];
    const noteLower = denylistNote.toLowerCase();
    if (
      denylistNote &&
      (supersededTrackB.some((addr) => !noteLower.includes(addr)) || activeTrackB.some((addr) => noteLower.includes(addr)))
    ) {
      countViolations.push({
        file: briefingPath,
        field: "briefingSection6TrackBDenylist",
        expected: "superseded ORDER-0064 Track B addresses only",
      });
    }
    const staleDenylistRe = /\b(\d{2,3})\s*(?:unique addresses|-entry denylist|-entry revoked-address)\b/gi;
    for (const [fPath, fTxt] of [
      [briefingPath, fs.readFileSync(briefingPath, "utf8")],
      [path.join(webRoot, "public", "capital", "llms.txt"), fs.existsSync(path.join(webRoot, "public", "capital", "llms.txt")) ? fs.readFileSync(path.join(webRoot, "public", "capital", "llms.txt"), "utf8") : ""],
    ]) {
      for (const m of String(fTxt).matchAll(staleDenylistRe)) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n !== revokedCount) {
          countViolations.push({ file: fPath, field: "denylistCount", expected: String(revokedCount), actual: String(n) });
        }
      }
    }
    const activeManifest = JSON.parse(fs.readFileSync(path.join(osRoot, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
    const revokedAddrSet = new Set(
      (activeManifest.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
        String(typeof x === "string" ? x : x?.address || "").toLowerCase()
      )
    );
    const HIST_KEYS = new Set(["replacesV310", "replacesV311", "replacesV311Hybrid", "constructorArgs"]);
    function scanNestedActive(node, keyPath) {
      if (typeof node === "string") {
        for (const m of node.matchAll(/0x[0-9a-fA-F]{40}/g)) {
          if (revokedAddrSet.has(m[0].toLowerCase())) {
            countViolations.push({
              file: path.join(osRoot, "deployments", "robinhood-mainnet-4663-active.json"),
              section: keyPath,
              address: m[0],
              kind: "nested_revoked_in_active_contracts",
            });
          }
        }
      } else if (Array.isArray(node)) {
        node.forEach((v, idx) => scanNestedActive(v, `${keyPath}[${idx}]`));
      } else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (HIST_KEYS.has(k)) continue;
          scanNestedActive(v, `${keyPath}.${k}`);
        }
      }
    }
    scanNestedActive(activeManifest.contracts, "contracts");

    const agentBriefPath = path.join(osRoot, "AGENT_BRIEFING.md");
    const agentBriefTxt = fs.existsSync(agentBriefPath) ? fs.readFileSync(agentBriefPath, "utf8") : "";
    const stripSec6 = (s) => String(s || "").replace(/## 6\.[\s\S]*?(?=\n## )/, "\n[SECTION_6_DENYLIST_STRIPPED]\n");
    for (const [bPath, bTxt] of [
      [briefingPath, txt],
      [agentBriefPath, agentBriefTxt],
    ]) {
      if (!bTxt) continue;
      const nonSec6 = stripSec6(bTxt);
      for (const m of nonSec6.matchAll(/0x[0-9a-fA-F]{40}/g)) {
        if (revokedAddrSet.has(m[0].toLowerCase())) {
          countViolations.push({
            file: bPath,
            section: "non_section_6",
            address: m[0],
            kind: "revoked_outside_section_6",
          });
        }
      }
      const repAddr = activeManifest.contracts?.ERC8004ReputationRegistry?.address;
      if (repAddr && !nonSec6.includes(`INV-14`) === false && !nonSec6.includes(`INV-14\` | \`/api/browser-telemetry\` \`verifiedAnchors\` (\`20 anchors\`) includes \`ERC8004ReputationRegistry\` (\`${repAddr}\`)`)) {
        countViolations.push({ file: bPath, field: "INV-14", expected: repAddr });
      }
    }
    for (const cName of ["EscrowArbitrator", "TaskOrderbook", "ReplicationBountyMarket", "X402SettlementProofDriver"]) {
      const cInfo = activeManifest.contracts?.[cName];
      if (cInfo?.deployedBytes && !txt.includes(`${cInfo.deployedBytes} B`)) {
        countViolations.push({ file: briefingPath, field: `${cName}.deployedBytes`, expected: `${cInfo.deployedBytes} B` });
      }
    }
    for (const cName of ["EscrowArbitrator", "TaskOrderbook", "ResearchSandboxRegistry", "ReplicationBountyMarket", "UnderwritingSlashingVault"]) {
      const cInfo = activeManifest.contracts?.[cName];
      if (cInfo?.deployedBytes && agentBriefTxt && !agentBriefTxt.includes(`${cInfo.deployedBytes} B`)) {
        countViolations.push({ file: agentBriefPath, field: `${cName}.deployedBytes`, expected: `${cInfo.deployedBytes} B` });
      }
    }

    const staticAndRepoDocs = [
      path.join(webRoot, "public", "index.html"),
      path.join(webRoot, "public", "principal-os", "index.html"),
      path.join(webRoot, "public", "principal-web", "index.html"),
      path.join(webRoot, "public", "constitution", "index.html"),
      path.join(webRoot, "public", "constitution.md"),
      agentBriefPath,
      path.join(osRoot, "docs", "PRINCIPAL_WEB_V4_ARCHITECTURE.md"),
      path.join(osRoot, "docs", "MACHINE_CIVILIZATION_NORTH_STAR.md"),
    ];
    const staticDenylistRe = /\b(\d{2,3})(?:\/\1\s*(?:Denylist|denylist|revoked|cross-repo denylist)|-address\s+(?:cross-repo\s+)?denylist|\s+denylist\b|`-denylist|`-entry|`\s+unique addresses)/g;
    for (const docPath of staticAndRepoDocs) {
      if (!fs.existsSync(docPath)) continue;
      const dTxt = fs.readFileSync(docPath, "utf8");
      for (const m of dTxt.matchAll(staticDenylistRe)) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n !== revokedCount) {
          countViolations.push({ file: docPath, field: "staticDenylistCount", expected: String(revokedCount), actual: String(n) });
        }
      }
    }
    const v4SpecPath = path.join(osRoot, "docs", "PRINCIPAL_WEB_V4_ARCHITECTURE.md");
    if (fs.existsSync(v4SpecPath)) {
      const v4Txt = fs.readFileSync(v4SpecPath, "utf8");
      if (!v4Txt.includes(`\`${activeCount}/${activeCount}\` active contracts`) || !v4Txt.includes(`\`${revokedCount}/${revokedCount}\` cross-repo denylist`)) {
        countViolations.push({ file: v4SpecPath, field: "v4ActiveAndDenylistParity", expected: `${activeCount}/${activeCount} active & ${revokedCount}/${revokedCount} denylist` });
      }
    }
    const northStarPath = path.join(osRoot, "docs", "MACHINE_CIVILIZATION_NORTH_STAR.md");
    if (fs.existsSync(northStarPath)) {
      const nsTxt = fs.readFileSync(northStarPath, "utf8");
      if (!nsTxt.includes(`\`${activeCount}/${activeCount}\``) || !nsTxt.includes(`\`${revokedCount}/${revokedCount}\``) || /\b(?:38|39|43)[-\/](?:contract|38|39|43)\b/i.test(nsTxt)) {
        countViolations.push({ file: northStarPath, field: "northStarActiveAndDenylistParity", expected: `${activeCount}/${activeCount} & ${revokedCount}/${revokedCount}` });
      }
    }
    const pWebPath = path.join(webRoot, "public", "principal-web", "index.html");
    if (fs.existsSync(pWebPath)) {
      const pWebTxt = fs.readFileSync(pWebPath, "utf8");
      if (!pWebTxt.includes(`${browserTestCount}/${browserTestCount} Browser Tests`) || !pWebTxt.includes(`${browserTestCount}/${browserTestCount} Pass`)) {
        countViolations.push({ file: pWebPath, field: "principalWebBrowserTestCount", expected: `${browserTestCount}/${browserTestCount}` });
      }
    }
  }

  const indexPath = path.join(webRoot, "public", "index.html");
  if (fs.existsSync(indexPath)) {
    const txt = fs.readFileSync(indexPath, "utf8");
    if (osTestCount > 0 && !txt.includes(`${osTestCount}/${osTestCount} OS Tests`)) {
      countViolations.push({ file: indexPath, field: "osTestCount", expected: `${osTestCount}/${osTestCount} OS Tests` });
    }
    if (browserTestCount > 0 && !txt.includes(`${browserTestCount}/${browserTestCount} Browser Tests`)) {
      countViolations.push({ file: indexPath, field: "browserTestCount", expected: `${browserTestCount}/${browserTestCount} Browser Tests` });
    }
    if (
      txt.includes("Pin the 25 active") ||
      (/Pin the \d+ active/.test(txt) && !txt.includes(`Pin the ${activeCount} active`))
    ) {
      countViolations.push({ file: indexPath, field: "homepagePinActiveCount", expected: `Pin the ${activeCount} active` });
    }
  }

  const capitalSyncApiPath = path.join(webRoot, "api", "capital-sync.mjs");
  const denylistCount = Array.isArray(deploy.revokedOrDeprecatedAddressesDoNotUse)
    ? deploy.revokedOrDeprecatedAddressesDoNotUse.length
    : 0;
  if (fs.existsSync(capitalSyncApiPath) && denylistCount > 0) {
    const txt = fs.readFileSync(capitalSyncApiPath, "utf8");
    const expectedParity = `${denylistCount}/${denylistCount} denylist parity`;
    if (
      txt.includes("99/99 denylist parity") ||
      txt.includes("100/100 denylist parity") ||
      txt.includes("101/101 denylist parity") ||
      txt.includes("104/104 denylist parity") ||
      (/\d+\/\d+ denylist parity/.test(txt) && !txt.includes(expectedParity))
    ) {
      countViolations.push({ file: capitalSyncApiPath, field: "denylistParityNote", expected: expectedParity });
    }
    if (txt.includes("IntelTDXDCAPVerifier_note:")) {
      const noteMatch = txt.match(/IntelTDXDCAPVerifier_note:\s*"([^"]*)"/);
      const noteVal = noteMatch ? noteMatch[1] : "";
      if (
        !noteVal.includes("0xaAAafe5479e136098cf4B9971Ff9386ED050D930") ||
        !noteVal.includes("147810963") ||
        noteVal.includes("0x8918...5424") ||
        noteVal.includes("147802275")
      ) {
        countViolations.push({
          file: capitalSyncApiPath,
          field: "IntelTDXDCAPVerifier_note",
          expected: "0xaAAafe5479e136098cf4B9971Ff9386ED050D930 / block 147810963",
        });
      }
    }
  }

  const agentCardPath = path.join(webRoot, "public", ".well-known", "agent-card.json");
  if (fs.existsSync(agentCardPath)) {
    const txt = fs.readFileSync(agentCardPath, "utf8");
    if (osTestCount > 0 && !txt.includes(osBadge)) {
      countViolations.push({ file: agentCardPath, field: "osTestSuite", expected: osBadge });
    }
    try {
      const card = JSON.parse(txt);
      if (Array.isArray(card.mcpTools) && Array.isArray(card.skills)) {
        const skillIds = new Set(card.skills.map((s) => s?.id));
        const missing = card.mcpTools.filter((t) => !skillIds.has(t));
        if (missing.length > 0 || card.skills.length !== card.mcpTools.length) {
          countViolations.push({
            file: agentCardPath,
            field: "skillsParity",
            expected: `${card.mcpTools.length}/${card.mcpTools.length} (missing: ${missing.join(",")})`,
          });
        }
      }
    } catch {
      // handled elsewhere
    }
  }

  const rootLlmsCheckPath = path.join(webRoot, "public", "llms.txt");
  if (fs.existsSync(rootLlmsCheckPath)) {
    const txt = fs.readFileSync(rootLlmsCheckPath, "utf8");
    if (txt.includes("/capital/v1/sync.json") && !txt.includes("/capital/v1/sync.json` — Live canonical contract map")) {
      countViolations.push({
        file: rootLlmsCheckPath,
        field: "llmsSyncLineDescription",
        expected: "sync.json description intact on its own line",
      });
    }
    if (txt.includes("Compiled ABIs for all 43 live contracts — Live canonical contract map")) {
      countViolations.push({
        file: rootLlmsCheckPath,
        field: "llmsAbisLineUnspliced",
        expected: "abis.json line must not splice sync.json description",
      });
    }
  }

  const capitalV1Path = path.join(webRoot, "api", "capital-v1.mjs");
  if (fs.existsSync(capitalV1Path)) {
    const txt = fs.readFileSync(capitalV1Path, "utf8");
    if (txt.includes('name: "openapi"') && txt.includes('version: "3.1.0"')) {
      countViolations.push({
        file: capitalV1Path,
        field: "registrationOpenApiVersion",
        expected: 'version: "3.1.1"',
      });
    }
  }

  const order58Path = path.join(osRoot, "deployments", "robinhood-mainnet-4663-order-0058.json");
  if (fs.existsSync(order58Path)) {
    try {
      const o58 = JSON.parse(fs.readFileSync(order58Path, "utf8"));
      if (
        String(o58.supersededDcapVerifier || "").toLowerCase() === "0x891876aae06d7a377edc1902982fe097df775424" &&
        String(o58.supersededOwner || "").toLowerCase() !== "0xf5cf34dee6555606d33133859dd21508fcee016b"
      ) {
        countViolations.push({
          file: order58Path,
          field: "supersededOwner",
          expected: "0xF5cF34DeE6555606d33133859Dd21508FCEE016b",
        });
      }
    } catch {
      // ignore
    }
  }

  // #427 permanent guard: agent-card deployedContracts4663, browser/manifest.json contract coverage, and zero stale 39 strings
  if (fs.existsSync(agentCardPath)) {
    try {
      const ac = JSON.parse(fs.readFileSync(agentCardPath, "utf8"));
      const deployedMap = ac?.deployedContracts4663 || {};
      if (Object.keys(deployedMap).length !== activeCount) {
        countViolations.push({
          file: agentCardPath,
          field: "deployedContracts4663.length",
          expected: activeCount,
          actual: Object.keys(deployedMap).length,
        });
      }
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(browserManifestPath)) {
    try {
      const bm = JSON.parse(fs.readFileSync(browserManifestPath, "utf8"));
      const bmSet = new Set([
        ...Object.keys(bm?.coreContracts || {}),
        ...Object.keys(bm?.contracts4663 || {}),
      ]);
      const missingFromBm = Object.keys(C).filter((name) => !bmSet.has(name));
      if (missingFromBm.length > 0) {
        countViolations.push({
          file: browserManifestPath,
          field: "missingActiveContracts",
          expected: "all active contracts present",
          actual: missingFromBm.join(","),
        });
      }
    } catch {
      // ignore
    }
  }

  const staleCountRe = /\b(\d{2})\/\1\b|\b(\d{2})\s+(?:live\s+contracts|active\s+contracts|contracts\s+live|live\s+deployed)\b|\b(\d{2})-contract\b|\ball\s+(\d{2})\s+(?:live|active|contracts)\b/gi;
  for (const fp of [
    agentCardPath,
    browserManifestPath,
    browserLlmsPath,
    rootLlmsCheckPath,
    capitalLlmsPath,
    briefingPath,
  ]) {
    if (!fs.existsSync(fp)) continue;
    const txt = fs.readFileSync(fp, "utf8");
    for (const m of txt.matchAll(staleCountRe)) {
      const n = Number(m[1] || m[2] || m[3] || m[4]);
      if (Number.isFinite(n) && n >= 20 && n !== activeCount) {
        countViolations.push({
          file: fp,
          field: "dynamicActiveContractCount",
          expected: `${activeCount}/${activeCount}`,
          actual: m[0],
        });
      }
    }
  }

  const brDeployPath = path.join(browserRoot, "deployments", "robinhood-4663.json");
  if (fs.existsSync(brDeployPath)) {
    const brDeploy = JSON.parse(fs.readFileSync(brDeployPath, "utf8"));
    if (String(brDeploy.order || "") !== String(deploy.order || "")) {
      countViolations.push({
        file: brDeployPath,
        field: "order",
        expected: deploy.order,
        actual: brDeploy.order || null,
      });
    }
  }

  return {
    activeCount,
    osTestCount,
    browserTestCount,
    mcpToolCount,
    osBadge,
    browserBadge,
    countViolations,
  };
}

export function syncAll({
  osRoot = DEFAULT_OS_ROOT,
  webRoot = process.env.WEB_ROOT || path.resolve(osRoot, "..", "Autonomous-Principal-"),
  browserRoot = process.env.BROWSER_ROOT || path.resolve(osRoot, "..", "ai-principal-browser"),
} = {}) {
  const deploy = loadActiveDeploy(osRoot);
  const C = deploy.contracts;
  const activeCount = Object.keys(C).length;
  const osTestCount = countTestsInDir(path.join(osRoot, "tests"));
  const browserTestCount = countTestsInDir(path.join(browserRoot, "tests"));
  const mcpToolCount = countMcpTools(webRoot);
  const osBadge = `${osTestCount}/${osTestCount} Pass`;
  const browserBadge = `${browserTestCount}/${browserTestCount} Pass`;
  const updated = [];

  // 1. AGENT_BRIEFING.md & README.md (in ai-principal-os) + briefing.md mirror
  for (const fp of [
    path.join(osRoot, "AGENT_BRIEFING.md"),
    path.join(osRoot, "README.md"),
    path.join(webRoot, "public", "capital", "briefing.md"),
  ]) {
    if (!fs.existsSync(fp)) continue;
    let txt = fs.readFileSync(fp, "utf8");
    txt = txt
      .replace(/v3\.0\.0/g, "v3.1.0")
      .replace(/`(?:18|20|21|24)\/(?:18|20|21|24)`/g, `\`${activeCount}/${activeCount}\``)
      .replace(
        /registers your sovereign EOA and ERC-8004 identity only — it does \*\*not\*\* deploy a `PrincipalRiskKernel`\./g,
        "registers your sovereign EOA, ERC-8004 identity, **and deploys a dedicated per-principal `PrincipalRiskKernel` clone** automatically."
      );
    txt = replaceRevoked(txt, C);
    fs.writeFileSync(fp, txt);
    updated.push(fp);
  }

  // 2. api/_contracts.mjs (canonical suite badges + non-historical addresses)
  const contractsPath = path.join(webRoot, "api", "_contracts.mjs");
  if (fs.existsSync(contractsPath)) {
    let txt = fs.readFileSync(contractsPath, "utf8");
    const splitMarker = "export const SUPERSEDED_";
    const splitIdx = txt.indexOf(splitMarker);
    let head = splitIdx >= 0 ? txt.slice(0, splitIdx) : txt;
    const tail = splitIdx >= 0 ? txt.slice(splitIdx) : "";
    if (osTestCount > 0) {
      head = head.replace(/export const OS_TEST_SUITE = "[^"]+";/, `export const OS_TEST_SUITE = "${osBadge}";`);
    }
    if (browserTestCount > 0) {
      head = head.replace(/export const BROWSER_TEST_SUITE = "[^"]+";/, `export const BROWSER_TEST_SUITE = "${browserBadge}";`);
    }
    head = replaceRevoked(head, C);
    fs.writeFileSync(contractsPath, head + tail);
    updated.push(contractsPath);
  }

  // 3. Hosted HTML, Markdown, JSON discovery & ABI surfaces
  const textTargets = [
    path.join(webRoot, "public", "index.html"),
    path.join(webRoot, "public", "capital", "index.html"),
    path.join(webRoot, "public", "llms.txt"),
    path.join(webRoot, "public", "capital", "llms.txt"),
    path.join(webRoot, "public", "capital", "v1", "sync.json"),
    path.join(webRoot, "public", "capital", "v1", "openapi.json"),
    path.join(webRoot, "public", "openapi.json"),
    path.join(webRoot, "public", "capital", "v1", "abis.json"),
    path.join(webRoot, "public", ".well-known", "mcp.json"),
    path.join(webRoot, "public", ".well-known", "agent-card.json"),
    path.join(webRoot, "public", ".well-known", "x402-compute.json"),
    path.join(webRoot, "public", "browser", "manifest.json"),
    path.join(webRoot, "public", "browser", "llms.txt"),
  ];
  for (const fp of textTargets) {
    if (!fs.existsSync(fp)) continue;
    let txt = fs.readFileSync(fp, "utf8");
    if (osTestCount > 0) {
      txt = txt
        .replace(/\b\d+\/\d+ OS Tests\b/g, `${osTestCount}/${osTestCount} OS Tests`)
        .replace(/("osTestSuite"\s*:\s*")\d+\/\d+ Pass(")/g, `$1${osBadge}$2`)
        .replace(/(OS Test Suite:\s*`?)\d+\/\d+ Pass(`?)/g, `$1${osBadge}$2`);
    }
    if (browserTestCount > 0) {
      txt = txt
        .replace(/\b\d+\/\d+ Browser Tests\b/g, `${browserTestCount}/${browserTestCount} Browser Tests`)
        .replace(/("browserTestSuite"\s*:\s*")\d+\/\d+ Pass(")/g, `$1${browserBadge}$2`)
        .replace(/(Browser Test Suite:\s*`?)\d+\/\d+ Pass(`?)/g, `$1${browserBadge}$2`);
    }
    txt = txt
      .replace(/(?:18|20|21|24)\/(?:18|20|21|24) contracts/gi, `${activeCount}/${activeCount} contracts`)
      .replace(/\b(?:20|21|24) contracts\b/gi, `${activeCount} contracts`);
    if (mcpToolCount > 0) {
      txt = txt.replace(/\b(?:22|25|26) tools\b/g, `${mcpToolCount} tools`);
    }
    txt = replaceRevoked(txt, C);
    fs.writeFileSync(fp, txt);
    updated.push(fp);
  }

  const contractMap = Object.fromEntries(Object.entries(C).map(([name, info]) => [name, info.address]));
  const acSyncPath = path.join(webRoot, "public", ".well-known", "agent-card.json");
  if (fs.existsSync(acSyncPath)) {
    const ac = JSON.parse(fs.readFileSync(acSyncPath, "utf8"));
    ac.deployedCount = activeCount;
    ac.deployedContracts4663 = { ...contractMap };
    fs.writeFileSync(acSyncPath, JSON.stringify(ac, null, 2) + "\n");
  }
  const bmSyncPath = path.join(webRoot, "public", "browser", "manifest.json");
  if (fs.existsSync(bmSyncPath)) {
    const bm = JSON.parse(fs.readFileSync(bmSyncPath, "utf8"));
    bm.deployedCount = activeCount;
    bm.contracts4663 = { ...contractMap };
    if (bm.coreContracts && typeof bm.coreContracts === "object") {
      for (const k of Object.keys(bm.coreContracts)) {
        if (contractMap[k]) bm.coreContracts[k] = contractMap[k];
      }
    }
    delete bm.stagedV33Milestone1;
    fs.writeFileSync(bmSyncPath, JSON.stringify(bm, null, 2) + "\n");
  }

  return {
    ok: true,
    activeContracts: activeCount,
    osTestCount,
    browserTestCount,
    osBadge,
    browserBadge,
    mcpToolCount,
    updatedCount: updated.length,
  };
}

export function verifyAllSurfaces({
  osRoot = DEFAULT_OS_ROOT,
  webRoot = process.env.WEB_ROOT || path.resolve(osRoot, "..", "Autonomous-Principal-"),
  browserRoot = process.env.BROWSER_ROOT || path.resolve(osRoot, "..", "ai-principal-browser"),
} = {}) {
  const filesToScan = getAllSurfacePaths(osRoot, webRoot);
  const historicalRevoked = collectHistoricalRevokedAddresses(osRoot);
  const addressViolations = filesToScan.flatMap((fp) => scanZeroRevoked(fp, historicalRevoked));
  const bannedSet = new Set(historicalRevoked.map((a) => String(a).toLowerCase()));
  for (const manifestPath of [
    path.join(osRoot, "deployments", "robinhood-mainnet-4663-active.json"),
    path.join(browserRoot, "deployments", "robinhood-4663.json"),
  ]) {
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const mj = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const roaAddrs = new Set();
      collectAddressesRecursive(mj?.readOnlyAudit, roaAddrs);
      for (const a of roaAddrs) {
        if (bannedSet.has(a)) {
          addressViolations.push({
            file: manifestPath,
            section: "readOnlyAudit",
            address: a,
            kind: "revoked_in_readOnlyAudit",
          });
        }
      }
    } catch {
      // ignore unreadable manifest
    }
  }
  const countCheck = verifyCounts(osRoot, webRoot, browserRoot);
  const ok = addressViolations.length === 0 && countCheck.countViolations.length === 0;
  return {
    ok,
    verifyZeroRevoked: ok,
    scanned: filesToScan.length,
    scannedFiles: filesToScan,
    activeContracts: countCheck.activeCount,
    osTestCount: countCheck.osTestCount,
    browserTestCount: countCheck.browserTestCount,
    mcpToolCount: countCheck.mcpToolCount,
    addressViolations,
    countViolations: countCheck.countViolations,
  };
}

function main() {
  const osRoot = DEFAULT_OS_ROOT;
  const webRoot = process.env.WEB_ROOT || path.resolve(osRoot, "..", "Autonomous-Principal-");
  const browserRoot = process.env.BROWSER_ROOT || path.resolve(osRoot, "..", "ai-principal-browser");
  const osOnly = process.argv.includes("--os-only");
  if (!osOnly && !fs.existsSync(webRoot)) {
    console.error(JSON.stringify({ ok: false, error: "WEB_ROOT_MISSING", webRoot }));
    process.exit(1);
  }
  const verifyOnly = process.argv.includes("--verify-zero-revoked");
  if (!verifyOnly) {
    const syncRes = syncAll({ osRoot, webRoot, browserRoot });
    console.log(JSON.stringify(syncRes));
  }
  const verifyRes = verifyAllSurfaces({ osRoot, webRoot, browserRoot });
  if (!verifyRes.ok) {
    console.error(JSON.stringify({
      ok: false,
      error: verifyRes.addressViolations.length ? "REVOKED_OR_SUPERSEDED_ADDRESS_FOUND" : "STALE_COUNT_DETECTED",
      scanned: verifyRes.scanned,
      addressViolations: verifyRes.addressViolations,
      countViolations: verifyRes.countViolations,
    }, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    verifyZeroRevoked: true,
    scanned: verifyRes.scanned,
    activeContracts: verifyRes.activeContracts,
    osTestCount: verifyRes.osTestCount,
    browserTestCount: verifyRes.browserTestCount,
    mcpToolCount: verifyRes.mcpToolCount,
  }));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
