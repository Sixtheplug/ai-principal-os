import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");

test("ORDER-0039: input validation returns structured 400 errors on stage0/eligibility, survival & reputation (#196, #201, #203)", async (t) => {
  const s0Path = path.join(WEB_ROOT, "api", "_stage0-eligibility.mjs");
  if (!fs.existsSync(s0Path)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { validateWorkerAddress } = await import(s0Path);
  const { validatePrincipalAddress } = await import(path.join(WEB_ROOT, "api", "_survival.mjs"));
  const { validateAgentId } = await import(path.join(WEB_ROOT, "api", "_reputation.mjs"));

  const revoked = new Set(["0x61ad3fd6f593f9df987fda7e110e20d952475cf8"]);
  assert.equal(validateWorkerAddress("", revoked).error, "INVALID_ADDRESS");
  assert.equal(validateWorkerAddress("0x0000000000000000000000000000000000000000", revoked).error, "INVALID_ADDRESS");
  assert.equal(validateWorkerAddress("0x61AD3fd6F593f9dF987Fda7e110E20d952475cF8", revoked).error, "INVALID_ADDRESS");
  assert.equal(validateWorkerAddress("0x5fFD27d236441190a93D7E8435bb21000b56b7be", revoked).ok, true);

  assert.equal(validatePrincipalAddress("not-an-address").error, "INVALID_ADDRESS");
  assert.equal(validatePrincipalAddress("0x5fFD27d236441190a93D7E8435bb21000b56b7be").ok, true);

  assert.equal(validateAgentId("0").error, "INVALID_AGENT_ID");
  assert.equal(validateAgentId("-5").error, "INVALID_AGENT_ID");
  assert.equal(validateAgentId("abc").error, "INVALID_AGENT_ID");
  assert.equal(validateAgentId("1").agentId, 1);
  assert.equal(validateAgentId("3").agentId, 3);
});

test("ORDER-0039: vercel.json & openapi.json expose all 4 new read-only endpoints (#195, #196, #201, #203)", (t) => {
  const vjPath = path.join(WEB_ROOT, "vercel.json");
  if (!fs.existsSync(vjPath)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const vj = JSON.parse(fs.readFileSync(vjPath, "utf8"));
  const sources = new Set(vj.rewrites.map((r) => r.source));
  for (const s of [
    "/capital/v1/discovery-proof.json",
    "/capital/v1/stage0/eligibility",
    "/capital/v1/survival",
    "/capital/v1/reputation/:agentId",
  ]) {
    assert.ok(sources.has(s), `Missing rewrite ${s}`);
  }
  const oapi = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "v1", "openapi.json"), "utf8"));
  for (const p of [
    "/capital/v1/discovery-proof.json",
    "/capital/v1/stage0/eligibility",
    "/capital/v1/survival",
    "/capital/v1/reputation/{agentId}",
  ]) {
    assert.ok(oapi.paths[p], `Missing OpenAPI path ${p}`);
  }
});
