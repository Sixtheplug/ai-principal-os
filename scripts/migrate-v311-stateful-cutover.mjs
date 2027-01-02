#!/usr/bin/env node
/**
 * ORDER-0019 — Deterministic v3.1.0 -> v3.1.1 Stateful Cutover Script (Dry-Run Default).
 *
 * Usage:
 *   node scripts/migrate-v311-stateful-cutover.mjs --dry-run
 *   node scripts/migrate-v311-stateful-cutover.mjs --execute --confirm-oversight-approved
 *
 * ZERO mainnet transactions are ever broadcast unless BOTH --execute and
 * --confirm-oversight-approved are explicitly supplied after human sign-off.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const executeMode = args.includes("--execute");
const oversightApproved = args.includes("--confirm-oversight-approved");

if (executeMode && !oversightApproved) {
  console.error("REFUSED: --execute requires explicit --confirm-oversight-approved flag after [OVERSIGHT] ORDER-0019 approval.");
  process.exit(1);
}

const loadJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const loadAbi = (name) => loadJson(`artifacts/${name}.json`).abi;

const v311 = loadJson("deployments/robinhood-mainnet-4663-v3.1.1.json").contracts;
const activeDoc = loadJson("deployments/robinhood-mainnet-4663-active.json");
const active = {
  ...activeDoc.retiredCounterPurpose,
  ...activeDoc.decommissionedLegacyDuplicates,
  ...activeDoc.stagedOffchainPendingLiveDemand,
  ...activeDoc.contracts,
};

const CANONICAL = {
  principal1: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
  principal2: "0xE253C76116fdc48DC49c7D84aA9B9dD3dE5B06ba",
  deployer: "0xc69F9A91150A69fB8bac28A44898f0AA43529Da5",
  p1AgentUri: "https://www.autonomousprincipal.com/capital/v1/principals/reason.json",
  p2AgentUri: "https://www.autonomousprincipal.com/capital/v1/principals/think/registration.json",
  mrtdV2: "0xb9770b748f44a9c8c8132043d46fefd0d1c7baa5b0485b010ac99518cdbc23ee",
  factoryV311: v311.PrincipalAccountFactory.address,
  kernelTplV311: v311.PrincipalRiskKernel.address,
  identityV311: v311.ERC8004IdentityRegistry.address,
  curveV311: v311.PrincipalOSBondingCurve.address,
  governorV311: v311.PrincipalEvolutionGovernor.address,
  teeValidator: active.TEEAttestationValidator.address,
  treasuryRouter: active.OSTreasuryRouter.address,
  notarizedRegistry: active.NotarizedRegistry.address,
  escrowV2: active.SubAgentEscrowDriverV2.address,
  x402Driver: active.X402SettlementProofDriver.address,
  bridgeDriver: active.ExternalLiquidityBridgeDriver.address,
  usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
};

const facIface = new Interface(loadAbi("PrincipalAccountFactory"));
const teeIface = new Interface(loadAbi("TEEAttestationValidator"));
const routerIface = new Interface(loadAbi("OSTreasuryRouter"));
const repIface = new Interface(loadAbi("ERC8004ReputationRegistry"));
const govIface = new Interface(loadAbi("PrincipalEvolutionGovernor"));
const nowSec = BigInt(Math.floor(Date.now() / 1000));

const plan = [
  {
    step: 1,
    signer: "Principal #1 (0x5fFD...b7be)",
    action: "PrincipalAccountFactory(v3.1.1).spawnPrincipal(P1, 0, p1AgentUri)",
    to: CANONICAL.factoryV311,
    data: facIface.encodeFunctionData("spawnPrincipal", [CANONICAL.principal1, 0n, CANONICAL.p1AgentUri]),
    value: "0",
    estGas: 380000,
    notes: "Registers agentId #1 on v3.1.1 IdentityRegistry and auto-clones patched PrincipalRiskKernel from 0xe498...1e39",
  },
  {
    step: 2,
    signer: "Principal #2 (0xE253...06ba)",
    action: "PrincipalAccountFactory(v3.1.1).spawnPrincipal(P2, 0, p2AgentUri)",
    to: CANONICAL.factoryV311,
    data: facIface.encodeFunctionData("spawnPrincipal", [CANONICAL.principal2, 0n, CANONICAL.p2AgentUri]),
    value: "0",
    estGas: 380000,
    notes: "Registers agentId #2 on v3.1.1 IdentityRegistry and auto-clones patched PrincipalRiskKernel from 0xe498...1e39",
  },
  {
    step: 3,
    signer: "Principal #1 (0x5fFD...b7be)",
    action: "TEEAttestationValidator.submitVerifiedQuote(1, MRTD_V2, quoteHash, now)",
    to: CANONICAL.teeValidator,
    data: teeIface.encodeFunctionData("submitVerifiedQuote", [1n, CANONICAL.mrtdV2, "0x" + "11".repeat(32), nowSec]),
    value: "0",
    estGas: 120000,
    notes: "Self-attests v3.1.1 Principal #1 under PRINCIPAL_OS_MRTD_V2 (quoteHash derived on-chain)",
  },
  {
    step: 4,
    signer: "Principal #2 (0xE253...06ba)",
    action: "TEEAttestationValidator.submitVerifiedQuote(2, MRTD_V2, quoteHash, now)",
    to: CANONICAL.teeValidator,
    data: teeIface.encodeFunctionData("submitVerifiedQuote", [2n, CANONICAL.mrtdV2, "0x" + "22".repeat(32), nowSec]),
    value: "0",
    estGas: 120000,
    notes: "Self-attests v3.1.1 Principal #2 under PRINCIPAL_OS_MRTD_V2 (quoteHash derived on-chain)",
  },
  {
    step: 5,
    signer: "Deployer (0xc69F...9Da5)",
    action: "Deploy constructor-wired ERC8004ReputationRegistry(identityV311, escrowV1, escrowV2, x402Driver)",
    to: null,
    data: `<deploy ERC8004ReputationRegistry(${CANONICAL.identityV311}, ${active.SubAgentEscrowDriver.address}, ${CANONICAL.escrowV2}, ${CANONICAL.x402Driver})>`,
    value: "0",
    estGas: 1100000,
    notes: "Single-tx immutable constructor wiring — zero post-deploy setter calls required",
  },
  {
    step: 6,
    signer: "Deployer (0xc69F...9Da5)",
    action: "OSTreasuryRouter.transferGovernance(governorV311)",
    to: CANONICAL.treasuryRouter,
    data: routerIface.encodeFunctionData("transferGovernance", [CANONICAL.governorV311]),
    value: "0",
    estGas: 45000,
    notes: "Updates pendingGovernance from v3.1.0 Governor (0xdff1...D989) to v3.1.1 Governor (0xF5cF...016b)",
  },
  {
    step: 7,
    signer: "Principal #1 (0x5fFD...b7be)",
    action: "PrincipalEvolutionGovernor(v3.1.1).syncPrincipalTelemetry(1) & syncPrincipalTelemetry(2)",
    to: CANONICAL.governorV311,
    data: govIface.encodeFunctionData("syncPrincipalTelemetry", [1n]),
    value: "0",
    estGas: 180000,
    notes: "Syncs on-chain NAV / epoch weight for v3.1.1 Principal #1 (repeat for #2)",
  },
  {
    step: 8,
    signer: "Deployer (0xc69F...9Da5) [REQUIRES OVERSIGHT DECISION ON POS]",
    action: "POS Token Custody Decision: keep v3.1.0 POS immutable OR deploy fresh PrincipalOSToken v3.1.1 -> curveV311 (918,367,347) + governorV311 (81,632,653)",
    to: null,
    data: "<awaiting human decision in [OVERSIGHT] ORDER-0019>",
    value: "0",
    estGas: 1400000,
    notes: "v3.1.0 BondingCurve (0xedE5...109f) holds 918,367,347 POS & v3.1.0 Governor (0xdff1...D989) holds 81,632,653 POS with no sweep function; v3.1.1 curve (0x2e01...0586) has token() == 0x0 and balance == 0",
  },
];

const totalEstGas = plan.reduce((acc, s) => acc + s.estGas, 0);
const gasPriceWei = 13_000_000n; // ~0.013 gwei (1.3x zero-tip baseline on Robinhood Chain 4663)
const totalEstEthWei = BigInt(totalEstGas) * gasPriceWei;

console.log(JSON.stringify({
  mode: executeMode ? "EXECUTE" : "DRY_RUN",
  broadcasted: false,
  chainId: 4663,
  zeroTipLane: { maxPriorityFeePerGas: "0", assumedMaxFeeWei: gasPriceWei.toString() },
  canonical: CANONICAL,
  steps: plan,
  totalEstGas,
  totalEstEthWei: totalEstEthWei.toString(),
  totalEstEth: `${Number(totalEstEthWei) / 1e18} ETH`,
  repIfaceCheck: Boolean(repIface.getFunction("postFeedback")),
}, null, 2));

if (executeMode) {
  console.error("STOP: live broadcast handler intentionally gated behind manual key sign-off after [OVERSIGHT] ORDER-0019.");
  process.exit(1);
}
