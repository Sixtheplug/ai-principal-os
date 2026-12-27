import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";

async function main() {
  const execute = process.argv.includes("--execute");
  if (execute) {
    throw new Error("OVERSIGHT_REQUIRED: --execute is blocked until ORDER-0028 receives explicit human approval.");
  }

  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const C = dep.contracts;
  const p = new ethers.JsonRpcProvider(RPC_URL);

  const activeIdReg = C.ERC8004IdentityRegistry.address;
  const activeTee = C.TEEAttestationValidator.address;
  const activeGov = C.PrincipalEvolutionGovernor.address;
  const activeTreasury = C.OSTreasuryRouter.address;
  const usdg = dep.externalAnchors.usdg;

  const [p1Bal, depBal, feeData, arbGasPrices] = await Promise.all([
    p.getBalance("0x5fFD27d236441190a93D7E8435bb21000b56b7be"),
    p.getBalance("0xc69F9A91150A69fB8bac28A44898f0AA43529Da5"),
    p.getFeeData(),
    new ethers.Contract(
      "0x000000000000000000000000000000000000006C",
      ["function getPricesInWei() view returns (uint256,uint256,uint256,uint256,uint256,uint256)"],
      p
    ).getPricesInWei(),
  ]);

  const maxFeePerGas = (arbGasPrices[5] * 13n) / 10n;

  const txPlan = [
    {
      step: 1,
      issue: "#126",
      action: "ERC8004IdentityRegistry.transferOwnership(activeGovernor) — Path A ZERO-REDEPLOY fix",
      from: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      to: activeIdReg,
      signature: "transferOwnership(address)",
      args: [activeGov],
      selector: "0xf2fde38b",
      estimatedGas: 35000,
    },
    {
      step: 2,
      issue: "#136",
      action: "Deploy fresh StateAnchor wired to active ERC8004IdentityRegistry",
      from: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      contract: "StateAnchor",
      constructorArgs: [activeIdReg, activeTee],
      replaces: C.StateAnchor.address,
      estimatedGas: 950000,
    },
    {
      step: 3,
      issue: "#136",
      action: "Deploy fresh ServiceDirectory wired to active ERC8004IdentityRegistry",
      from: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      contract: "ServiceDirectory",
      constructorArgs: [activeIdReg],
      replaces: C.ServiceDirectory.address,
      estimatedGas: 900000,
    },
    {
      step: 4,
      issue: "#136",
      action: "Deploy fresh PrincipalCreditBus wired to active ERC8004IdentityRegistry",
      from: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      contract: "PrincipalCreditBus",
      constructorArgs: [activeIdReg, activeTee, C.NotarizedRegistry.address, usdg, activeTreasury],
      replaces: C.PrincipalCreditBus.address,
      estimatedGas: 2600000,
    },
    {
      step: 5,
      issue: "#136",
      action: "Re-register Principal #1 canonical ServiceDirectory listing on new ServiceDirectory",
      from: "0x5fFD27d236441190a93D7E8435bb21000b56b7be",
      signature: "registerService(uint256,string,string,string,bytes32)",
      agentId: 1,
      estimatedGas: 160000,
    },
  ];

  const totalEstGas = txPlan.reduce((acc, t) => acc + BigInt(t.estimatedGas), 0n);
  const totalEstWei = totalEstGas * maxFeePerGas;

  console.log(JSON.stringify({
    mode: "dry-run",
    chainId: 4663,
    activeIdentityRegistry: activeIdReg,
    activeGovernor: activeGov,
    maxFeePerGasWei: maxFeePerGas.toString(),
    totalEstimatedGas: totalEstGas.toString(),
    totalEstimatedEth: ethers.formatEther(totalEstWei),
    balances: {
      deployerEth: ethers.formatEther(depBal),
      principal1Eth: ethers.formatEther(p1Bal),
      sufficientOnPrincipal1: p1Bal > totalEstWei * 2n,
    },
    legacyGasFeeDataWei: feeData.maxFeePerGas?.toString() ?? null,
    txPlan,
  }, null, 2));
}

main().catch((err) => {
  console.error("WAVE_D_CUTOVER_ERROR:", err?.message || err);
  process.exit(1);
});
