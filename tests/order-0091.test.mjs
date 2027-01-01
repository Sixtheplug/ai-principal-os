import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bootPrincipal } from "../src/sdk/bootloader.mjs";

const OS_ROOT = path.resolve(import.meta.dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const HAS_WEB_ROOT = fs.existsSync(path.join(WEB_ROOT, "api", "capital-mcp.mjs"));

test("ORDER-0091 (#599): bootPrincipal does not default omitted agentId to 1", async () => {
  const booted = await bootPrincipal({
    fetchImpl: async (url) => {
      if (url.endsWith("/llms.txt")) return new Response("ok", { status: 200 });
      if (url.endsWith("/agent-card.json")) return Response.json({ name: "AP" });
      if (url.endsWith("/boot")) return Response.json({ chainId: 4663, mcpEndpoint: "https://example/mcp" });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{}" }] } });
    },
  });
  assert.equal(booted.status, "BOOTED");
  assert.equal(booted.agentId, null);
});

test("ORDER-0091 (#585, #588, #595, #605): web surfaces, feedback enum, jobs route, and MCP builders", async (t) => {
  if (!HAS_WEB_ROOT) {
    t.skip("Standalone mode without Autonomous-Principal- sibling checkout");
    return;
  }
  const active = JSON.parse(
    fs.readFileSync(path.join(OS_ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
  );
  const revokedSet = new Set(
    (active.revokedOrDeprecatedAddressesDoNotUse || []).map((x) =>
      String(typeof x === "string" ? x : x.address).toLowerCase()
    )
  );

  // #585 static HTML denylist check
  for (const rel of [
    "public/index.html",
    "public/principal-os/index.html",
    "public/principal-web/index.html",
    "public/constitution/index.html",
  ]) {
    const html = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
    for (const m of html.matchAll(/0x[0-9a-fA-F]{40}/g)) {
      assert.equal(revokedSet.has(m[0].toLowerCase()), false, `${rel} leaked revoked ${m[0]}`);
    }
  }

  // #605 /browser/llms.txt
  const bLlms = fs.readFileSync(path.join(WEB_ROOT, "public", "browser", "llms.txt"), "utf8").toLowerCase();
  assert.ok(bLlms.includes(active.contracts.PrincipalRiskKernelV321.address.toLowerCase()));
  assert.ok(bLlms.includes(active.contracts.PrincipalAccountFactoryV32.address.toLowerCase()));
  assert.equal(bLlms.includes("0xe498f3b5c8f1598017dc154f6e212cc2ab161e39"), false);

  // #595 vercel.json /api/jobs
  const vercelJson = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"));
  const jobsRule = (vercelJson.rewrites || []).find((r) => r.source === "/api/jobs");
  assert.equal(jobsRule?.destination, "/api/capital-v1?route=jobs");

  // #588 fail-closed feedback enums
  const fbMod = await import(pathToFileURL(path.join(WEB_ROOT, "api", "capital-feedback.mjs")).href);
  const badSurface = await fbMod.submitFeedbackReport({
    surface: "invalid_surface",
    severity: "low",
    endpointOrContract: "/test",
    expected: "a",
    actual: "b",
  });
  assert.equal(badSurface.statusCode, 400);
  assert.equal(badSurface.body.error, "INVALID_SURFACE");

  const badSev = await fbMod.submitFeedbackReport({
    surface: "mcp",
    severity: "bogus",
    endpointOrContract: "/test",
    expected: "a",
    actual: "b",
  });
  assert.equal(badSev.statusCode, 400);
  assert.equal(badSev.body.error, "INVALID_SEVERITY");
});
