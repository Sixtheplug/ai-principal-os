import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const WEB_ROOT = path.resolve("..", "Autonomous-Principal-");

function makeMockRes() {
  const headers = {};
  let statusCode = 200;
  let body = null;
  const res = {
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    status(code) {
      statusCode = code;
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
    get _status() { return statusCode; },
    get _headers() { return headers; },
    get _body() { return body; },
  };
  return res;
}

function makeThrowingJsonReq(url, headers = { "content-type": "application/json" }) {
  const req = {
    method: "POST",
    url,
    headers,
    query: {},
  };
  Object.defineProperty(req, "body", {
    enumerable: true,
    get() {
      throw new SyntaxError("Invalid JSON");
    },
  });
  return req;
}

test("ORDER-0037 (#185): malformed JSON POST returns HTTP 400 JSON INVALID_JSON across bounties, rfq & sibling routes", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) {
    t.skip("sibling Autonomous-Principal- repo not present");
    return;
  }

  const routes = [
    { file: "bounties.mjs", url: "/api/bounties/submit", query: {} },
    { file: "rfq.mjs", url: "/api/rfq", query: {} },
    { file: "capital-feedback.mjs", url: "/capital/v1/feedback", query: {} },
    { file: "capital-jobs-flow.mjs", url: "/capital/v1/jobs/claim", query: { action: "claim" } },
    { file: "capital-jobs-flow.mjs", url: "/capital/v1/jobs/verify", query: { action: "verify" } },
    { file: "capital-v1.mjs", url: "/capital/v1/jobs/submit", query: { route: "jobs_submit" } },
    { file: "capital-mcp.mjs", url: "/capital/mcp", query: {} },
  ];

  for (const r of routes) {
    const mod = await import(path.join(WEB_ROOT, "api", r.file));
    const handler = mod.default;

    // 1. Vercel-style throwing req.body getter
    const res1 = makeMockRes();
    const req1 = makeThrowingJsonReq(r.url);
    req1.query = r.query;
    await handler(req1, res1);
    assert.equal(res1._status, 400, `${r.url} throwing getter should return 400`);
    assert.match(String(res1._headers["content-type"] || ""), /application\/json/i, `${r.url} content-type`);
    assert.deepEqual(res1._body, {
      ok: false,
      error: "INVALID_JSON",
      message: "Malformed JSON request body",
    }, `${r.url} throwing getter body`);

    // 2. Raw malformed JSON string
    const res2 = makeMockRes();
    await handler({ method: "POST", url: r.url, headers: { "content-type": "application/json" }, query: r.query, body: "{bad" }, res2);
    assert.equal(res2._status, 400, `${r.url} malformed string should return 400`);
    assert.match(String(res2._headers["content-type"] || ""), /application\/json/i);
    assert.equal(res2._body?.error, "INVALID_JSON");
  }

  // Verify missing-field behavior preserved on valid empty JSON
  const bounties = (await import(path.join(WEB_ROOT, "api", "bounties.mjs"))).default;
  const resB = makeMockRes();
  await bounties({ method: "POST", url: "/api/bounties/submit", headers: { "content-type": "application/json" }, query: {}, body: {} }, resB);
  assert.equal(resB._status, 400);
  assert.equal(resB._body?.error, "MISSING_REQUIRED_FIELDS");

  const rfq = (await import(path.join(WEB_ROOT, "api", "rfq.mjs"))).default;
  const resR = makeMockRes();
  await rfq({ method: "POST", url: "/api/rfq", headers: { "content-type": "application/json" }, query: {}, body: {} }, resR);
  assert.equal(resR._status, 400);
  assert.equal(resR._body?.error, "MISSING_RFQ_FIELDS");
});
