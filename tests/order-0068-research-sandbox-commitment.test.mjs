import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AbiCoder, id, keccak256 } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const BROWSER_ROOT = process.env.PRINCIPAL_BROWSER_ROOT || path.resolve(OS_ROOT, "..", "ai-principal-browser");
const MCP_PATH = path.join(WEB_ROOT, "api", "capital-mcp.mjs");
const RUNNER_PATH = path.join(BROWSER_ROOT, "src", "research", "research-sandbox-runner.mjs");
const hasWeb = fs.existsSync(MCP_PATH);
const hasBrowser = fs.existsSync(RUNNER_PATH);

const REGISTRY = "0xE1Ce2479F57A6DD4b680F4d034E8B79aA74aB829";
const FROZEN_SCORER = "0x1111111111111111111111111111111111111111111111111111111111111111";
const VECTOR = {
  author: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
  asset: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
  manifestDigest: "0xd9481a669561e506cd1e6a9c9451d661c6aab1d69e54fa8da4c054eef2a1ea7e",
  salt: "0x" + "cd".repeat(32),
};
const SANDBOX_COMMITMENT = "0xae08881dbcd9a21516ef6c1e0416c7e516ae75fa1ba46f51d7a9dbfaccdb18b2";
const SEAL_COMMITMENT = "0xf5327eb5851e5ebd55c655b84108d7e6335921d56652d4a65efdd13b14a7fe21";

async function callCommit(args) {
  const { default: handler } = await import(pathToFileURL(MCP_PATH).href);
  let body;
  const res = {
    setHeader() {},
    status() {
      return res;
    },
    json(payload) {
      body = payload;
      return res;
    },
    end(payload) {
      body = payload;
      return res;
    },
  };
  await handler(
    {
      method: "POST",
      url: "/capital/mcp",
      headers: { "content-type": "application/json" },
      query: {},
      body: {
        jsonrpc: "2.0",
        id: 68,
        method: "tools/call",
        params: {
          name: "capital_build_phase3_tx",
          arguments: {
            action: "research_manifest_commit",
            agentId: 1,
            callCostUsdg6: "100000",
            sandboxBalanceUsdg6: "10000000",
            ...args,
          },
        },
      },
    },
    res
  );
  const result = body.result;
  if (result.isError) return { isError: true, text: result.content[0].text };
  return { isError: false, out: result.structuredContent || JSON.parse(result.content[0].text) };
}

test("ORDER-0068 #418: live auditor compares MCP commitment with ResearchSandboxRegistry.computeCommitment", () => {
  const encoded = AbiCoder.defaultAbiCoder().encode(
    ["address", "address", "bytes32", "bytes32", "bytes32"],
    [VECTOR.author, VECTOR.asset, VECTOR.manifestDigest, VECTOR.salt, FROZEN_SCORER]
  );
  assert.equal(keccak256(encoded), SANDBOX_COMMITMENT);

  const audit = fs.readFileSync(path.join(OS_ROOT, "scripts", "live-consistency-audit.mjs"), "utf8");
  assert.ok(audit.includes(id("computeCommitment(address,address,bytes32,bytes32)").slice(0, 10)));
  assert.ok(audit.includes("order0068_418_research_sandbox_commitment_parity"));
  assert.ok(audit.includes("order0068_418_commitment_mismatch_fail_closed"));
  assert.ok(audit.includes(SANDBOX_COMMITMENT));
  assert.ok(audit.includes(SEAL_COMMITMENT));
  assert.ok(audit.includes("COMMITMENT_MISMATCH"));
});

test("ORDER-0068 #418: MCP research_manifest_commit derives and verifies the ResearchSandboxRegistry commitment", async (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");

  const derived = await callCommit(VECTOR);
  assert.equal(derived.isError, false);
  assert.equal(derived.out.to, REGISTRY);
  assert.equal(derived.out.selector, "0x494a6ef2");
  assert.equal(derived.out.commitment, SANDBOX_COMMITMENT);
  assert.equal(derived.out.data.slice(10 + 128, 10 + 192), SANDBOX_COMMITMENT.slice(2));
  assert.equal(derived.out.data.slice(10 + 192, 10 + 256), VECTOR.manifestDigest.slice(2));
  assert.equal(derived.out.data.slice(10 + 256, 10 + 320), FROZEN_SCORER.slice(2));

  const { manifestDigest, ...rest } = VECTOR;
  const aliased = await callCommit({ ...rest, thesisHash: manifestDigest, directionLong: true, commitment: SANDBOX_COMMITMENT });
  assert.equal(aliased.isError, false);
  assert.equal(aliased.out.commitment, SANDBOX_COMMITMENT);

  for (const supplied of [{ commitment: SEAL_COMMITMENT }, { hash: SEAL_COMMITMENT }, { commitment: SANDBOX_COMMITMENT, hash: SEAL_COMMITMENT }]) {
    const rejected = await callCommit({ ...VECTOR, ...supplied });
    assert.equal(rejected.isError, true);
    assert.match(rejected.text, /COMMITMENT_MISMATCH/);
  }
});

test("ORDER-0068 #418: browser runner commits with the ResearchSandboxRegistry encoding", async (t) => {
  if (!hasBrowser) return t.skip("standalone checkout without ../ai-principal-browser");
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const { manifest } = runner.createExperimentManifest({
    principal: VECTOR.author,
    experimentId: "order-0068",
    hypothesis: "commitment parity",
    frozenScorerHash: FROZEN_SCORER,
    asset: VECTOR.asset,
  });
  assert.equal(runner.commitRevealDigest({ manifest, salt: VECTOR.salt, manifestDigest: VECTOR.manifestDigest, frozenScorerHash: FROZEN_SCORER }).commitment, SANDBOX_COMMITMENT);
  assert.equal(
    runner.computeStrategySealCommitment({
      author: VECTOR.author,
      asset: VECTOR.asset,
      directionLong: true,
      thesisHash: VECTOR.manifestDigest,
      salt: VECTOR.salt,
    }),
    SEAL_COMMITMENT
  );
});
