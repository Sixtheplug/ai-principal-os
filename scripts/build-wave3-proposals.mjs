import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, keccak256, toUtf8Bytes } from "ethers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const CHAIN_ID = 4663;
const GOVERNOR_ADDR = "0xdaE8D306bcc2586a8735ab5577E972Dc4AfcbAa7";
const DRIVER_PACKAGE_STORE_ADDR = "0x8D64D7A35F042752c10cA9C9E3F65761d1e060D4";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";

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

const proposerAgentId = BigInt(process.env.PROPOSER_AGENT_ID || "1");
const pip01Impl = process.env.PIP01_IMPL_ADDR || ZERO_ADDR;
const pip01BondUsdg6 = BigInt(process.env.PIP01_BOND_USDG6 || "100000000"); // 100 USDG default template
const pip02Target = process.env.PIP02_TARGET_ADDR || ZERO_ADDR;
const pip02Cutoff = BigInt(process.env.PIP02_CUTOFF_TS || Math.floor(Date.now() / 1000) + 90 * 86400);
const pip03Target = process.env.PIP03_TARGET_ADDR || ZERO_ADDR;
const pip03DstChainId = BigInt(process.env.PIP03_DST_CHAIN_ID || "42161"); // Arbitrum One example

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
    innerTarget: pip02Target === ZERO_ADDR ? "0x0000000000000000000000000000000000000002" : pip02Target,
    innerCallData: teeV2Iface.encodeFunctionData("setLegacyQuoteCutoff", [pip02Cutoff]),
  }),
  buildProposal({
    pipId: "PIP-03",
    description: "PIP-03: Allowlist outbound destination chain on ExternalLiquidityBridgeDriver",
    innerTarget: pip03Target === ZERO_ADDR ? "0x0000000000000000000000000000000000000003" : pip03Target,
    innerCallData: bridgeIface.encodeFunctionData("setAllowedDstChain", [pip03DstChainId, true]),
  }),
];

console.log(JSON.stringify({ chainId: CHAIN_ID, governor: GOVERNOR_ADDR, unsigned: true, proposals }, null, 2));
