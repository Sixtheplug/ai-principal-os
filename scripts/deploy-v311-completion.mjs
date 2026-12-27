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
  const maxFeePerGas = (prices[5] * 13n) / 10n;
  return { maxPriorityFeePerGas: 0n, maxFeePerGas };
}

async function deployContract(name, args, wallet, fees) {
  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${name}.json`), "utf8"));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
  const deployTx = await factory.getDeployTransaction(...args);
  const est = await wallet.provider.estimateGas({ ...deployTx, from: wallet.address });
  const gasLimit = (est * 13n) / 10n;
  const contract = await factory.deploy(...args, { ...fees, gasLimit });
  const rcpt = await contract.deploymentTransaction().wait();
  const addr = await contract.getAddress();
  const code = await wallet.provider.getCode(addr);
  return {
    name,
    address: addr,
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

  const activeGov = C.PrincipalEvolutionGovernor.address;
  const notarized = C.NotarizedRegistry.address;
  const tee = C.TEEAttestationValidator.address;
  const escrowV1 = C.SubAgentEscrowDriver.address;
  const escrowV2 = C.SubAgentEscrowDriverV2.address;

  console.log("BALANCE_BEFORE_ETH:", ethers.formatEther(await p.getBalance(p1.address)));

  // 1. Deploy fresh ERC8004ValidationRegistry owned by active v3.1.1 Governor
  const valReg = await deployContract("ERC8004ValidationRegistry", [activeGov], p1, fees);
  console.log("DEPLOYED_VALREG:", JSON.stringify(valReg));

  // 2. Deploy fresh DriverPackageStore owned by active v3.1.1 Governor
  const pkgStore = await deployContract(
    "DriverPackageStore",
    [activeGov, valReg.address, notarized, tee, 100000000n, 86400n],
    p1,
    fees
  );
  console.log("DEPLOYED_PKGSTORE:", JSON.stringify(pkgStore));

  // 3. Deploy updated Stage0StipendVault supporting escrowV1 + escrowV2, owned by active v3.1.1 Governor
  const vault = await deployContract(
    "Stage0StipendVault",
    [escrowV1, escrowV2, activeGov],
    p1,
    fees
  );
  console.log("DEPLOYED_VAULT:", JSON.stringify(vault));

  // 4. Seed Stage0StipendVault with 0.0002 ETH (matching old vault balance)
  const seedVal = ethers.parseEther("0.0002");
  const seedEst = await p.estimateGas({ from: p1.address, to: vault.address, value: seedVal });
  const seedTx = await p1.sendTransaction({
    to: vault.address,
    value: seedVal,
    ...fees,
    gasLimit: (seedEst * 13n) / 10n,
  });
  const seedRcpt = await seedTx.wait();
  vault.seedTxHash = seedRcpt.hash;
  vault.seedBlock = seedRcpt.blockNumber;
  vault.seedEth = "0.0002";
  console.log("SEEDED_VAULT:", JSON.stringify({ txHash: seedRcpt.hash, block: seedRcpt.blockNumber, eth: "0.0002" }));

  // 5. Wire new validationRegistry + driverPackageStore on active v3.1.1 Governor via bootstrapGuardian
  const gov = new ethers.Contract(
    activeGov,
    [
      "function setGraduationTargets(address validationRegistry_, address driverPackageStore_)",
      "function validationRegistry() view returns (address)",
      "function driverPackageStore() view returns (address)",
    ],
    p1
  );
  const wireEst = await gov.setGraduationTargets.estimateGas(valReg.address, pkgStore.address);
  const wireTx = await gov.setGraduationTargets(valReg.address, pkgStore.address, {
    ...fees,
    gasLimit: (wireEst * 13n) / 10n,
  });
  const wireRcpt = await wireTx.wait();
  console.log("WIRED_GOV:", JSON.stringify({
    txHash: wireRcpt.hash,
    status: wireRcpt.status,
    validationRegistry: await gov.validationRegistry(),
    driverPackageStore: await gov.driverPackageStore(),
  }));

  // 6. Verify Stage0StipendVault state
  const vc = new ethers.Contract(
    vault.address,
    [
      "function escrowV1() view returns (address)",
      "function escrowV2() view returns (address)",
      "function owner() view returns (address)",
      "function isEligible(address) view returns (bool,uint256,string)",
    ],
    p
  );
  console.log("VAULT_VERIFY:", JSON.stringify({
    escrowV1: await vc.escrowV1(),
    escrowV2: await vc.escrowV2(),
    owner: await vc.owner(),
    balanceEth: ethers.formatEther(await p.getBalance(vault.address)),
  }));

  console.log("BALANCE_AFTER_ETH:", ethers.formatEther(await p.getBalance(p1.address)));
}

main().catch((err) => {
  console.error("DEPLOY_ERROR:", err?.message || err);
  process.exit(1);
});
