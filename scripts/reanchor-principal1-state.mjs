import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";

export const PRINCIPAL_1_ADDR = "0x5fFD27d236441190a93D7E8435bb21000b56b7be";
export const LEGACY_STATE_ANCHOR = "0x95a4023055D605FF095C5Ae763b08E89c8592A5f";

async function main() {
  if (process.argv.includes("--execute")) {
    throw new Error("OVERSIGHT_REQUIRED: --execute is blocked until ORDER-0032 receives explicit human approval.");
  }

  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const activeStateAnchor = dep.contracts.StateAnchor.address;
  const art = JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "StateAnchor.json"), "utf8"));
  const p = new ethers.JsonRpcProvider(RPC_URL);

  const legacy = new ethers.Contract(LEGACY_STATE_ANCHOR, art.abi, p);
  const active = new ethers.Contract(activeStateAnchor, art.abi, p);
  const arbGasInfo = new ethers.Contract(
    "0x000000000000000000000000000000000000006C",
    ["function getPricesInWei() view returns (uint256,uint256,uint256,uint256,uint256,uint256)"],
    p
  );

  const [s, totalBefore, aliveBefore, balWei, prices] = await Promise.all([
    legacy.latestState(1),
    active.totalAnchors(),
    active.isAlive(1),
    p.getBalance(PRINCIPAL_1_ADDR),
    arbGasInfo.getPricesInWei(),
  ]);

  const maxFeePerGas = (prices[5] * 13n) / 10n;
  const estGas = await active.anchorState.estimateGas(
    1,
    s.stateRoot,
    s.codeHash,
    s.memoryCid,
    s.traceCid,
    { from: PRINCIPAL_1_ADDR }
  );
  const estWei = estGas * maxFeePerGas;

  console.log(JSON.stringify({
    mode: "dry-run",
    chainId: 4663,
    issue: "#154",
    from: PRINCIPAL_1_ADDR,
    legacyStateAnchor: LEGACY_STATE_ANCHOR,
    activeStateAnchor,
    activeBefore: {
      totalAnchors: totalBefore.toString(),
      isAlive1: aliveBefore,
    },
    params: {
      agentId: 1,
      stateRoot: s.stateRoot,
      codeHash: s.codeHash,
      memoryCid: s.memoryCid,
      traceCid: s.traceCid,
    },
    calldata: active.interface.encodeFunctionData("anchorState", [
      1,
      s.stateRoot,
      s.codeHash,
      s.memoryCid,
      s.traceCid,
    ]),
    gasEstimate: estGas.toString(),
    maxFeePerGasWei: maxFeePerGas.toString(),
    estimatedCostEth: ethers.formatEther(estWei),
    principal1BalanceEth: ethers.formatEther(balWei),
    headroomMultiple: Number((balWei * 10n) / estWei) / 10,
  }, null, 2));
}

main().catch((err) => {
  console.error("REANCHOR_ERROR:", err?.message || err);
  process.exit(1);
});
