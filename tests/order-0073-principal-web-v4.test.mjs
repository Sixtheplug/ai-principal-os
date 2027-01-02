import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_ROOT = process.env.PRINCIPAL_WEB_ROOT
  ? path.resolve(process.env.PRINCIPAL_WEB_ROOT)
  : path.resolve(ROOT, "..", "Autonomous-Principal-");

const LAYERS = [
  "substrate_thermodynamic_clearing",
  "fluid_embodiment_hardware_leases",
  "shifting_compute_graphs",
  "dag_branch_merge_continuity",
  "latent_formal_binary_wire",
];

const SCHEMA_DEFS = [
  "ThermodynamicClearanceQuote",
  "HardwareCapabilityEnvelope",
  "ComputeGraphMigrationPlan",
  "ContinuityBranchDagNode",
  "BinaryWireFrameHeader",
];

test("ORDER-0073: Principal Web v4 architecture spec and JSON schema are complete and referenced", () => {
  const specPath = path.join(ROOT, "docs", "PRINCIPAL_WEB_V4_ARCHITECTURE.md");
  const schemaPath = path.join(ROOT, "docs", "specs", "principal-web-v4.schema.json");
  assert.ok(fs.existsSync(specPath), "missing docs/PRINCIPAL_WEB_V4_ARCHITECTURE.md");
  assert.ok(fs.existsSync(schemaPath), "missing docs/specs/principal-web-v4.schema.json");

  const spec = fs.readFileSync(specPath, "utf8");
  for (const id of LAYERS) assert.ok(spec.includes(id), `spec missing ${id}`);
  for (const def of SCHEMA_DEFS) assert.ok(spec.includes(def), `spec missing ${def}`);

  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  assert.equal(schema.specVersion, "4.0.0-draft");
  assert.equal(schema.phase0Bridge.activeContractCount, 48);
  assert.equal(schema.phase0Bridge.osFeeBps, 300);
  for (const def of SCHEMA_DEFS) assert.ok(schema.$defs?.[def], `schema missing $defs.${def}`);

  for (const doc of ["docs/MACHINE_CIVILIZATION_NORTH_STAR.md", "README.md", "AGENT_BRIEFING.md"]) {
    const txt = fs.readFileSync(path.join(ROOT, doc), "utf8");
    assert.ok(txt.includes("PRINCIPAL_WEB_V4_ARCHITECTURE.md"), `${doc} missing v4 spec ref`);
    assert.ok(txt.includes("principal-web-v4.schema.json"), `${doc} missing v4 schema ref`);
  }
});

test("ORDER-0073: hosted /capital/v1/north-star exposes principalWebV4 5-layer spec & OpenAPI docs match", async (t) => {
  if (!fs.existsSync(WEB_ROOT)) return t.skip("standalone checkout without ../Autonomous-Principal-");
  const { default: intel } = await import(pathToFileURL(path.join(WEB_ROOT, "api", "intel.mjs")).href);
  let statusCode = 200;
  let body = null;
  await intel(
    { method: "GET", query: { route: "north_star" } },
    { setHeader() {}, status(c) { statusCode = c; return this; }, json(d) { body = d; return this; }, end() { return this; } }
  );
  assert.equal(statusCode, 200);
  assert.equal(body.activeContracts, 26);
  assert.equal(body.principalWebV4?.specVersion, "4.0.0-draft");
  assert.deepEqual(
    body.principalWebV4?.fiveMachineNativeLayers.map((l) => l.id),
    LAYERS
  );

  for (const rel of ["public/llms.txt", "public/capital/briefing.md", "public/browser/llms.txt"]) {
    const txt = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
    assert.ok(txt.includes("PRINCIPAL_WEB_V4_ARCHITECTURE.md"), `${rel} missing v4 spec ref`);
  }
  for (const rel of ["public/openapi.json", "public/capital/v1/openapi.json"]) {
    const oapi = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, rel), "utf8"));
    assert.ok(oapi.paths["/capital/v1/north-star"].get.description.includes("principalWebV4"));
  }
});
