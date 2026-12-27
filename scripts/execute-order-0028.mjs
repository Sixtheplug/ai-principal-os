import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { alwaysLocked: true, historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RPC = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const KEY_CSV = "/home/antigravity/upload/0c35f200-b8a0-4e63-a43b-f7032ced1b5b/Resources_4.csv";

function loadWallet(addrLower, provider) {
  const csv = fs.readFileSync(KEY_CSV, "utf8");
  const keys = [...new Set(csv.match(/0x[0-9a-fA-F]{64}/g) || [])];
  for (const k of keys) {
    try {
      const w = new ethers.Wallet(k, provider);
      if (w.address.toLowerCase() === addrLower) return w;
    } catch {}
  }
  throw new Error(`WALLET_NOT_FOUND:${addrLower}`);
}

async function getFees(provider) {
  const arbGasInfo = new ethers.Contract(
    "0x000000000000000000000000000000000000006C",
    ["function getPricesInWei() view returns (uint256,uint256,uint256,uint256,uint256,uint256)"],
    provider
  );
  const prices = await arbGasInfo.getPricesInWei();
  return { maxPriorityFeePerGas: 0n, maxFeePerGas: (prices[5] * 13n) / 10n };
}

async function deployContract(name, args, wallet, fees) {
  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${name}.json`), "utf8"));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
  const deployTx = await factory.getDeployTransaction(...args);
  const est = await wallet.provider.estimateGas({ ...deployTx, from: wallet.address });
  const contract = await factory.deploy(...args, { ...fees, gasLimit: (est * 13n) / 10n });
  const rcpt = await contract.deploymentTransaction().wait();
  const address = await contract.getAddress();
  const code = await wallet.provider.getCode(address);
  return {
    name,
    address,
    txHash: rcpt.hash,
    blockNumber: rcpt.blockNumber,
    gasUsed: rcpt.gasUsed.toString(),
    deployedBytes: (code.length - 2) / 2,
  };
}

async function main() {
  const depPath = path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json");
  const dep = JSON.parse(fs.readFileSync(depPath, "utf8"));
  const C = dep.contracts;
  const p = new ethers.JsonRpcProvider(RPC);
  const p1 = loadWallet("0x5ffd27d236441190a93d7e8435bb21000b56b7be", p);
  const fees = await getFees(p);

  const activeIdReg = C.ERC8004IdentityRegistry.address;
  const activeTee = C.TEEAttestationValidator.address;
  const activeGov = C.PrincipalEvolutionGovernor.address;
  const activeGatekeeper = C.NotarizedRegistry.address;
  const activeTreasury = C.OSTreasuryRouter.address;
  const usdg = dep.externalAnchors.usdg;

  console.log("BALANCE_BEFORE_ETH:", ethers.formatEther(await p.getBalance(p1.address)));

  // Snapshot Principal #1 listing from old ServiceDirectory before replacing
  const oldSd = new ethers.Contract(
    C.ServiceDirectory.address,
    ["function getService(uint256) view returns (tuple(string mcpUrl,string agentCardUri,string x402SchemaUri,bytes32 capabilitiesHash,bool active))"],
    p
  );
  const oldSvc = await oldSd.getService(1);
  console.log("OLD_P1_SERVICE:", JSON.stringify({
    mcpUrl: oldSvc.mcpUrl,
    agentCardUri: oldSvc.agentCardUri,
    x402SchemaUri: oldSvc.x402SchemaUri,
    capabilitiesHash: oldSvc.capabilitiesHash,
    active: oldSvc.active,
  }));

  // 1. #126 Path A (zero-redeploy): ERC8004IdentityRegistry.transferOwnership(activeGovernor)
  const idReg = new ethers.Contract(
    activeIdReg,
    ["function transferOwnership(address newOwner)", "function owner() view returns (address)"],
    p1
  );
  const curOwner = await idReg.owner();
  if (curOwner.toLowerCase() !== activeGov.toLowerCase()) {
    const est1 = await idReg.transferOwnership.estimateGas(activeGov);
    const tx1 = await idReg.transferOwnership(activeGov, { ...fees, gasLimit: (est1 * 13n) / 10n });
    const rcpt1 = await tx1.wait();
    console.log("STEP1_IDENTITY_OWNER:", JSON.stringify({ txHash: rcpt1.hash, status: rcpt1.status, gasUsed: rcpt1.gasUsed.toString(), ownerAfter: await idReg.owner() }));
  } else {
    console.log("STEP1_IDENTITY_OWNER: ALREADY_ALIGNED");
  }

  // 2. Deploy fresh StateAnchor wired to active ERC8004IdentityRegistry
  const stateAnchor = await deployContract("StateAnchor", [activeIdReg, activeTee], p1, fees);
  console.log("STEP2_STATE_ANCHOR:", JSON.stringify(stateAnchor));

  // 3. Deploy fresh ServiceDirectory wired to active ERC8004IdentityRegistry
  const serviceDir = await deployContract("ServiceDirectory", [activeIdReg], p1, fees);
  console.log("STEP3_SERVICE_DIR:", JSON.stringify(serviceDir));

  // 4. Deploy fresh PrincipalCreditBus wired to active ERC8004IdentityRegistry
  const creditBus = await deployContract(
    "PrincipalCreditBus",
    [activeIdReg, activeTee, activeGatekeeper, usdg, activeTreasury],
    p1,
    fees
  );
  console.log("STEP4_CREDIT_BUS:", JSON.stringify(creditBus));

  // 5. Re-register Principal #1 listing on new ServiceDirectory
  const newSd = new ethers.Contract(
    serviceDir.address,
    [
      "function registerService(uint256 agentId, string mcpUrl, string agentCardUri, string x402SchemaUri, bytes32 capabilitiesHash)",
      "function identityRegistry() view returns (address)",
      "function totalRegistered() view returns (uint256)",
    ],
    p1
  );
  const est5 = await newSd.registerService.estimateGas(
    1,
    oldSvc.mcpUrl,
    oldSvc.agentCardUri,
    oldSvc.x402SchemaUri,
    oldSvc.capabilitiesHash
  );
  const tx5 = await newSd.registerService(
    1,
    oldSvc.mcpUrl,
    oldSvc.agentCardUri,
    oldSvc.x402SchemaUri,
    oldSvc.capabilitiesHash,
    { ...fees, gasLimit: (est5 * 13n) / 10n }
  );
  const rcpt5 = await tx5.wait();
  console.log("STEP5_REREGISTER_P1:", JSON.stringify({
    txHash: rcpt5.hash,
    status: rcpt5.status,
    gasUsed: rcpt5.gasUsed.toString(),
    totalRegistered: (await newSd.totalRegistered()).toString(),
  }));

  // Verify identityRegistry() on all 3 new Wave D contracts
  for (const [label, addr] of [
    ["StateAnchor", stateAnchor.address],
    ["ServiceDirectory", serviceDir.address],
    ["PrincipalCreditBus", creditBus.address],
  ]) {
    const c = new ethers.Contract(addr, ["function identityRegistry() view returns (address)"], p);
    const got = await c.identityRegistry();
    console.log("VERIFY_IDREG:", label, addr, got, got.toLowerCase() === activeIdReg.toLowerCase());
  }

  console.log("BALANCE_AFTER_ETH:", ethers.formatEther(await p.getBalance(p1.address)));
}

main().catch((err) => {
  console.error("ORDER_0028_EXEC_ERROR:", err?.message || err);
  process.exit(1);
});
