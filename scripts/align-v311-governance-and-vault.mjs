import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { enforceBroadcastGuard } from "./_broadcast-guard.mjs";
enforceBroadcastGuard(import.meta.url, { historical: true });
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RPC_URL = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";

// Selectors
const SEL = {
  owner: "0x8da5cb5b",
  governance: "0x5aa6e675",
  pendingGovernance: "0xf39c38a0",
  pendingOwner: "0xe30c3978",
  transferGovernance: "0xd38bfff4", // transferGovernance(address)
  transferOwnership: "0xf2fde38b", // transferOwnership(address)
  escrowV1: "0x2708f65d",
  escrowV2: "0x2a7a14f6",
};

function encodeAddrArg(selector, addr) {
  return `${selector}${addr.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
}

async function rpcCall(method, params) {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || JSON.stringify(body.error));
  return body.result;
}

async function readAddr(to, data) {
  try {
    const h = await rpcCall("eth_call", [{ to, data }, "latest"]);
    return h && h.length >= 66 ? `0x${h.slice(26, 66)}`.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function main() {
  const broadcast = process.argv.includes("--broadcast");
  if (broadcast) {
    throw new Error("OVERSIGHT_REQUIRED: --broadcast is blocked until ORDER-0024 receives explicit human approval.");
  }

  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8"));
  const C = dep.contracts;
  const activeGov = C.PrincipalEvolutionGovernor.address;
  const activeGovLower = activeGov.toLowerCase();
  const supersededV310Gov = "0xdff1b887181f516e4994464b3397daf7f730d989";
  const activeEscrowV2 = C.SubAgentEscrowDriverV2.address;
  const activeVault = (C.Stage0StipendVault || dep.retiredCounterPurpose?.Stage0StipendVault).address;

  const coreNames = [
    "NotarizedRegistry",
    "OSTreasuryRouter",
    "TEEAttestationValidator",
    "ERC8004IdentityRegistry",
    "ERC8004ValidationRegistry",
    "DriverPackageStore",
  ];

  const graduationPlan = [];
  for (const name of coreNames) {
    const addr = (C[name] || dep.stagedOffchainPendingLiveDemand?.[name] || dep.decommissionedLegacyDuplicates?.[name] || dep.retiredCounterPurpose?.[name]).address;
    const [owner, gov, pGov] = await Promise.all([
      readAddr(addr, SEL.owner),
      readAddr(addr, SEL.governance),
      readAddr(addr, SEL.pendingGovernance),
    ]);
    const currentAuthority = gov || owner;
    let status = "ALIGNED";
    let action = null;
    if (currentAuthority === activeGovLower) {
      status = "ALIGNED";
    } else if (pGov === activeGovLower) {
      status = name === "ERC8004IdentityRegistry" ? "PENDING_GRADUATION_ACCEPTANCE" : "STAGED_PENDING_ACCEPTANCE";
      action = {
        type: "ACCEPT_GOVERNANCE_REQUIRED",
        currentAuthority,
        pendingGovernance: pGov,
        note: name === "ERC8004IdentityRegistry"
          ? "PrincipalEvolutionGovernor.graduateToFullSovereignty() does not call identityRegistry.acceptGovernance() (#126)"
          : "Auto-accepted during PrincipalEvolutionGovernor.graduateToFullSovereignty()",
      };
    } else {
      if (currentAuthority === supersededV310Gov) {
        status = "LOCKED_UNDER_SUPERSEDED_V310_GOVERNOR";
        action = {
          type: "REQUIRES_V310_GOVERNOR_PROPOSAL_OR_REDEPLOY",
          currentAuthority,
          targetGovernor: activeGov,
        };
      } else {
        status = "NEEDS_TRANSFER_GOVERNANCE_TX";
        action = {
          type: "UNSIGNED_CALLDATA",
          fromRequired: currentAuthority,
          to: addr,
          value: "0",
          data: encodeAddrArg(SEL.transferGovernance, activeGov),
          signature: "transferGovernance(address)",
          arg: activeGov,
        };
      }
    }
    graduationPlan.push({
      contract: name,
      address: addr,
      owner,
      governance: gov,
      pendingGovernance: pGov,
      status,
      action,
    });
  }

  const [vaultOwner, vaultPendingOwner] = await Promise.all([
    readAddr(activeVault, SEL.owner),
    readAddr(activeVault, SEL.pendingOwner),
  ]);

  const vaultPlan = {
    contract: "Stage0StipendVault",
    currentAddress: activeVault,
    owner: vaultOwner,
    pendingOwner: vaultPendingOwner,
    issue: "#109",
    finding: "escrowV1 and escrowV2 are immutable in Stage0StipendVault.sol, and claimableUsdgOf() only queries escrowV1. Current owner is superseded v3.1.0 Governor (0xdff1...D989). Fixing #109 requires deploying a new Stage0StipendVault that reads SubAgentEscrowDriverV2 (0xBC6b...e679) and sets owner to active v3.1.1 Governor (0xF5cF...016b).",
    recommendedDeployArgs: {
      escrowV1: (C.SubAgentEscrowDriver || dep.decommissionedLegacyDuplicates.SubAgentEscrowDriver).address,
      escrowV2: activeEscrowV2,
      owner: activeGov,
    },
  };

  console.log(JSON.stringify({
    mode: "dry-run",
    chainId: 4663,
    rpcUrl: RPC_URL,
    activeGovernor: activeGov,
    activeEscrowV2,
    graduationContractsAligned: graduationPlan.filter((x) => x.status === "ALIGNED").length,
    graduationContractsTotal: graduationPlan.length,
    graduationPlan,
    vaultPlan,
  }, null, 2));
}

main().catch((err) => {
  console.error("ALIGN_ERROR:", err?.message || err);
  process.exit(1);
});
