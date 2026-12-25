import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, keccak256, toUtf8Bytes, getAddress } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const CHAIN_ID = 4663;
const DEPLOY_V31 = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments/robinhood-mainnet-4663-v3.1.0.json"), "utf8")
);
const GOVERNOR_ADDR = DEPLOY_V31.contracts.PrincipalEvolutionGovernor.address;
const DRIVER_PACKAGE_STORE_ADDR = DEPLOY_V31.contracts.DriverPackageStore.address;

const governorAbi = JSON.parse(
  fs.readFileSync(path.join(ROOT, "artifacts/PrincipalEvolutionGovernor.json"), "utf8")
).abi;
const driverStoreAbi = JSON.parse(
  fs.readFileSync(path.join(ROOT, "artifacts/DriverPackageStore.json"), "utf8")
).abi;

const governorIface = new Interface(governorAbi);
const driverStoreIface = new Interface(driverStoreAbi);
const teeV2Iface = new Interface([
  "function setLegacyQuoteCutoff(uint64 cutoffTimestamp)",
]);
const bridgeIface = new Interface([
  "function setAllowedDstChain(uint256 dstChainId, bool allowed)",
]);

function requireAddress(envName, description) {
  const raw = process.env[envName];
  if (!raw || !/^0x[0-9a-fA-F]{40}$/.test(raw.trim()) || /^0x0{40}$/.test(raw.trim())) {
    throw new Error(`MISSING_REQUIRED_TARGET: set ${envName} (${description}) — silent zero-address defaults are disabled in v3.0.0.`);
  }
  return getAddress(raw.trim());
}

const proposerAgentId = BigInt(process.env.PROPOSER_AGENT_ID || "1");
const pip01Impl = requireAddress("PIP01_IMPL_ADDR", "deployed SubAgentEscrowDriverV2 implementation");
const pip01BondUsdg6 = BigInt(process.env.PIP01_BOND_USDG6 || "100000000");
const pip02Target = requireAddress("PIP02_TARGET_ADDR", "deployed TEEAttestationValidatorV2 address");
const pip02Cutoff = BigInt(process.env.PIP02_CUTOFF_TS || Math.floor(Date.now() / 1000) + 90 * 86400);
const pip03Target = requireAddress("PIP03_TARGET_ADDR", "deployed ExternalLiquidityBridgeDriver address");
const pip03DstChainId = BigInt(process.env.PIP03_DST_CHAIN_ID || "42161");

function buildProposal({ pipId, description, innerTarget, innerCallData }) {
  const descriptionHash = keccak256(toUtf8Bytes(description));
  const data = governorIface.encodeFunctionData("propose", [
    proposerAgentId,
    innerTarget,
    innerCallData,
    descriptionHash,
  ]);
  const decoded = governorIface.decodeFunctionData("propose", data);
  if (decoded[1].toLowerCase() !== innerTarget.toLowerCase()) {
    throw new Error(`ROUNDTRIP_MISMATCH:${pipId}`);
  }
  return {
    chainId: CHAIN_ID,
    to: GOVERNOR_ADDR,
    data,
    value: "0",
    unsigned: true,
    pipId,
    selector: data.slice(0, 10),
    innerTarget,
    innerSelector: innerCallData.slice(0, 10),
    descriptionHash,
    description,
  };
}

const proposals = [
  buildProposal({
    pipId: "PIP-01",
    description: "PIP-01: Submit SubAgentEscrowDriverV2 package to DriverPackageStore (97/3 ceiling split, dispute arbitration)",
    innerTarget: DRIVER_PACKAGE_STORE_ADDR,
    innerCallData: driverStoreIface.encodeFunctionData("submitPackage", [
      pip01Impl,
      keccak256(toUtf8Bytes("PIP-01:SubAgentEscrowDriverV2")),
      "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/pip-01.json",
      pip01BondUsdg6,
    ]),
  }),
  buildProposal({
    pipId: "PIP-02",
    description: "PIP-02: Set legacy commodity-runtime quote cutoff on TEEAttestationValidatorV2 (TDX/SEV-SNP upgrade path)",
    innerTarget: pip02Target,
    innerCallData: teeV2Iface.encodeFunctionData("setLegacyQuoteCutoff", [pip02Cutoff]),
  }),
  buildProposal({
    pipId: "PIP-03",
    description: "PIP-03: Allowlist outbound destination chain on ExternalLiquidityBridgeDriver",
    innerTarget: pip03Target,
    innerCallData: bridgeIface.encodeFunctionData("setAllowedDstChain", [pip03DstChainId, true]),
  }),
];

console.log(JSON.stringify({ chainId: CHAIN_ID, governor: GOVERNOR_ADDR, driverPackageStore: DRIVER_PACKAGE_STORE_ADDR, unsigned: true, proposals }, null, 2));
