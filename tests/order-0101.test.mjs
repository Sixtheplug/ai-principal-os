import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256 } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OS_ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT || path.resolve(OS_ROOT, "..", "Autonomous-Principal-");
const hasWeb = fs.existsSync(path.join(WEB_ROOT, "public", "shared", "ap-system.css"));

test("ORDER-0101 (#719): mobile <=1023px scroll-margin-top: 164px is not overridden by later rules or inline styles", (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const css = fs.readFileSync(path.join(WEB_ROOT, "public", "shared", "ap-system.css"), "utf8");
  const html = fs.readFileSync(path.join(WEB_ROOT, "public", "constitution", "index.html"), "utf8");

  const mediaIdx = css.indexOf("@media (max-width: 1023px)");
  assert.ok(mediaIdx >= 0, "expected @media (max-width: 1023px) block");
  const mobileBlock = css.slice(mediaIdx, css.indexOf("}", css.indexOf("scroll-margin-top: 164px", mediaIdx)) + 1);
  assert.match(mobileBlock, /\.ap-founding-body h3/);
  assert.match(mobileBlock, /\.ap-founding-body h4/);
  assert.match(mobileBlock, /#table-1/);
  assert.match(mobileBlock, /#declaration/);
  assert.match(mobileBlock, /scroll-margin-top:\s*164px/);

  // No later scroll-margin-top rule after the @media (max-width: 1023px) 164px rule may override it
  const afterMedia = css.slice(mediaIdx + mobileBlock.length);
  assert.equal(/scroll-margin-top\s*:/.test(afterMedia), false, "no scroll-margin-top rule may appear after @media (max-width: 1023px)");

  // Inline styles on #table-1 and #declaration must not pin scroll-margin-top:110px
  assert.equal(/id="(table-1|declaration)"[^>]*scroll-margin-top/.test(html), false, "inline scroll-margin-top must not override mobile 164px");
});

test("ORDER-0101 (#723/#728): specs/research-scorer-v1.json matches public/capital/v1/research-scorer-v1.json 1:1", (t) => {
  const osSpec = fs.readFileSync(path.join(OS_ROOT, "specs", "research-scorer-v1.json"));
  const osKeccak = keccak256(osSpec).toLowerCase();
  const osSha = "0x" + crypto.createHash("sha256").update(osSpec).digest("hex");
  assert.equal(osKeccak, "0x094df650cd634447a478176ae62b56fc91f11e29d79c7e983830f867d10623e9");
  assert.equal(osSha, "0xa4f994dad33b6381417075a646d6e1437a10c56110eb35d6397da70cf3bb1fb9");
  if (!hasWeb) return;
  const webSpec = fs.readFileSync(path.join(WEB_ROOT, "public", "capital", "v1", "research-scorer-v1.json"));
  assert.equal(Buffer.compare(osSpec, webSpec), 0);
});

test("ORDER-0101 (#717): static think/registration.json override is removed so dynamic eip-8004 handler serves it", (t) => {
  if (!hasWeb) return t.skip("standalone checkout without ../Autonomous-Principal-");
  assert.equal(fs.existsSync(path.join(WEB_ROOT, "public", "capital", "v1", "principals", "think", "registration.json")), false);
});
