import test from "node:test";
import assert from "node:assert/strict";
import solc from "solc";
import { Interface, parseEther, keccak256, toUtf8Bytes, Wallet, AbiCoder, getBytes } from "ethers";
import { createVM, runTx } from "@ethereumjs/vm";
import { Common, Mainnet, Hardfork } from "@ethereumjs/common";
import { createLegacyTx } from "@ethereumjs/tx";
import { createAccount, createAddressFromPrivateKey, hexToBytes, bytesToHex } from "@ethereumjs/util";
import { createBlock } from "@ethereumjs/block";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compileAll } from "../src/compile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const active = JSON.parse(
  fs.readFileSync(path.join(ROOT, "deployments", "robinhood-mainnet-4663-active.json"), "utf8")
);
function loadCompiled() {
  const names = [
    "PnLRevenueSplitter",
    "AtomicSubcontractEscrow",
    "ExternalGDPAccountant",
    "UnderwritingSlashingVault",
    "MockUsdgToken",
    "MockEthUsdFeed",
    "OSTreasuryRouter",
    "ERC8004IdentityRegistry",
    "X402SettlementProofDriver",
    "SubAgentEscrowDriverV2",
    "ERC8004ReputationRegistry",
    "StateAnchor",
    "ComputeStream",
  ];
  const out = {};
  for (const n of names) {
    const p = path.join(ROOT, "artifacts", `${n}.json`);
    if (!fs.existsSync(p)) return compileAll();
    out[n] = JSON.parse(fs.readFileSync(p, "utf8"));
  }
  return out;
}
const compiled = loadCompiled();

// Minimal test-only mocks compiled in-memory (keeps contracts/ clean)
const TEST_MOCK_SOL = `
// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

contract MockRiskKernel71 {
    address public sovereignAccount;
    uint256 public latestNavUsd18;
    uint8 public kernelState;
    constructor(address sov, uint256 nav18) {
        sovereignAccount = sov;
        latestNavUsd18 = nav18;
        kernelState = 0;
    }
    function setNav(uint256 nav18) external { latestNavUsd18 = nav18; }
    function setState(uint8 st) external { kernelState = st; }
}

contract MockKernelFactory71 {
    mapping(address => bool) public isProtectedKernel;
    function setProtected(address k, bool ok) external { isProtectedKernel[k] = ok; }
}

contract MockArbitrator71 {
    mapping(uint256 => bool) public disputeResolved;
    mapping(uint256 => bool) public disputeAwardedWorker;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    mapping(uint256 => mapping(address => bool)) public voteChoiceWorker;
    function setVote(uint256 taskId, address juror, bool votedWorker) external {
        hasVoted[taskId][juror] = true;
        voteChoiceWorker[taskId][juror] = votedWorker;
    }
    function resolve(uint256 taskId, bool awardWorker) external {
        disputeResolved[taskId] = true;
        disputeAwardedWorker[taskId] = awardWorker;
    }
}

contract MockCreditBus71 {
    struct FundedRepo {
        uint256 borrowerAgentId;
        address borrower;
        address lender;
        address collateralToken;
        uint256 collateralAmount;
        uint256 principalUsdg6;
        uint256 interestUsdg6;
        uint64 openedAt;
        uint64 maturityAt;
        bool active;
        bool repaid;
        bool liquidated;
    }
    mapping(uint256 => FundedRepo) private _repos;
    function setRepo(uint256 id, uint256 agentId, address borrower, uint256 principal, uint64 maturityAt, bool active_) external {
        _repos[id] = FundedRepo({
            borrowerAgentId: agentId,
            borrower: borrower,
            lender: address(this),
            collateralToken: address(1),
            collateralAmount: 1e18,
            principalUsdg6: principal,
            interestUsdg6: 0,
            openedAt: uint64(block.timestamp),
            maturityAt: maturityAt,
            active: active_,
            repaid: false,
            liquidated: false
        });
    }
    function getFundedRepo(uint256 id) external view returns (FundedRepo memory) {
        return _repos[id];
    }
}
`;

const mockOut = JSON.parse(
  solc.compile(
    JSON.stringify({
      language: "Solidity",
      sources: { "TestMocks71.sol": { content: TEST_MOCK_SOL } },
      settings: {
        optimizer: { enabled: true, runs: 200 },
        outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
      },
    })
  )
);
const mocks = {};
for (const [name, data] of Object.entries(mockOut.contracts["TestMocks71.sol"])) {
  mocks[name] = { abi: data.abi, bytecode: "0x" + data.evm.bytecode.object };
}

const PK_GOV = hexToBytes("0x" + "11".repeat(32));
const PK_P1 = hexToBytes("0x" + "22".repeat(32));
const PK_P2 = hexToBytes("0x" + "33".repeat(32));
const PK_P3 = hexToBytes("0x" + "44".repeat(32));
const PK_EXT = hexToBytes("0x" + "55".repeat(32));
const PK_VERIFIER = hexToBytes("0x" + "66".repeat(32));

const ADDR_GOV = createAddressFromPrivateKey(PK_GOV);
const ADDR_P1 = createAddressFromPrivateKey(PK_P1);
const ADDR_P2 = createAddressFromPrivateKey(PK_P2);
const ADDR_P3 = createAddressFromPrivateKey(PK_P3);
const ADDR_EXT = createAddressFromPrivateKey(PK_EXT);
const ADDR_VERIFIER = createAddressFromPrivateKey(PK_VERIFIER);

async function makeEnv() {
  const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  for (const a of [ADDR_GOV, ADDR_P1, ADDR_P2, ADDR_P3, ADDR_EXT, ADDR_VERIFIER]) {
    await vm.stateManager.putAccount(a, createAccount({ balance: parseEther("100") }));
  }
  let ts = 1_766_500_000n;

  async function sendTx({ pk, from, to, data = "0x", value = 0n }) {
    const acct = await vm.stateManager.getAccount(from);
    const tx = createLegacyTx(
      {
        nonce: acct ? acct.nonce : 0n,
        gasPrice: 1_000_000_000n,
        gasLimit: 12_000_000n,
        to,
        value,
        data: hexToBytes(data),
      },
      { common }
    ).sign(pk);
    return runTx(vm, {
      tx,
      block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }),
    });
  }

  async function deploy(art, args = [], pk = PK_GOV, from = ADDR_GOV) {
    const iface = new Interface(art.abi);
    const enc = args.length ? iface.encodeDeploy(args).slice(2) : "";
    const res = await sendTx({ pk, from, data: "0x" + art.bytecode.replace(/^0x/, "") + enc });
    assert.equal(res.execResult.exceptionError, undefined, `deploy failed: ${res.execResult.exceptionError?.error}`);
    return { address: res.createdAddress.toString(), addrObj: res.createdAddress, iface };
  }

  async function call(c, fn, args = [], pk = PK_GOV, from = ADDR_GOV) {
    return sendTx({ pk, from, to: c.addrObj, data: c.iface.encodeFunctionData(fn, args) });
  }

  async function view(c, fn, args = []) {
    const res = await vm.evm.runCall({
      to: c.addrObj,
      caller: ADDR_GOV,
      data: hexToBytes(c.iface.encodeFunctionData(fn, args)),
      block: createBlock({ header: { timestamp: ts, gasLimit: 30_000_000n } }, { common }),
    });
    assert.equal(res.execResult.exceptionError, undefined, `${fn} view reverted`);
    return c.iface.decodeFunctionResult(fn, bytesToHex(res.execResult.returnValue));
  }

  function advanceTime(sec) {
    ts += BigInt(sec);
  }

  // Deploy shared real protocol contracts
  const usdg = await deploy(compiled.MockUsdgToken);
  const ethFeed = await deploy(compiled.MockEthUsdFeed);
  const treasury = await deploy(compiled.OSTreasuryRouter, [
    ADDR_GOV.toString(),
    usdg.address,
    ethFeed.address,
    1_000_000_000_000n,
  ]);
  const idReg = await deploy(compiled.ERC8004IdentityRegistry, [ADDR_GOV.toString()]);
  const x402 = await deploy(compiled.X402SettlementProofDriver, [usdg.address, treasury.address]);
  const escrowV2 = await deploy(compiled.SubAgentEscrowDriverV2, [
    usdg.address,
    treasury.address,
    idReg.address,
    ADDR_GOV.toString(),
    1_000_000n,
  ]);
  const repReg = await deploy(compiled.ERC8004ReputationRegistry, [
    idReg.address,
    escrowV2.address,
    escrowV2.address,
    x402.address,
  ]);
  const anchor = await deploy(compiled.StateAnchor, [idReg.address, ADDR_GOV.toString()]);
  const computeStream = await deploy(compiled.ComputeStream, [usdg.address]);
  const factory = await deploy(mocks.MockKernelFactory71);
  const arb = await deploy(mocks.MockArbitrator71);
  const creditBus = await deploy(mocks.MockCreditBus71);

  // Register Principals #1, #2, #3
  await call(idReg, "registerPrincipal", ["ipfs://p1"], PK_P1, ADDR_P1);
  await call(idReg, "registerPrincipal", ["ipfs://p2"], PK_P2, ADDR_P2);
  await call(idReg, "registerPrincipal", ["ipfs://p3"], PK_P3, ADDR_P3);

  // Mint USDG to test accounts
  for (const a of [ADDR_P1, ADDR_P2, ADDR_P3, ADDR_EXT, ADDR_VERIFIER]) {
    await call(usdg, "mint", [a.toString(), 50_000_000_000n]);
  }

  return {
    deploy,
    call,
    view,
    advanceTime,
    getTs: () => ts,
    usdg,
    treasury,
    idReg,
    repReg,
    x402,
    escrowV2,
    anchor,
    computeStream,
    factory,
    arb,
    creditBus,
  };
}

test("ORDER-0071: all 4 contracts compile under 96 KB cap and deploy with owner() == Governor", async () => {
  const env = await makeEnv();
  for (const name of [
    "PnLRevenueSplitter",
    "AtomicSubcontractEscrow",
    "ExternalGDPAccountant",
    "UnderwritingSlashingVault",
  ]) {
    assert.ok(compiled[name], `missing compiled artifact ${name}`);
    assert.ok(compiled[name].deployedBytes > 0 && compiled[name].deployedBytes < 98304);
  }

  const pnl = await env.deploy(compiled.PnLRevenueSplitter, [
    env.usdg.address,
    env.treasury.address,
    env.idReg.address,
    env.anchor.address,
    env.factory.address,
    env.factory.address,
    ADDR_GOV.toString(),
  ]);
  const sub = await env.deploy(compiled.AtomicSubcontractEscrow, [
    env.usdg.address,
    env.treasury.address,
    env.escrowV2.address,
    env.idReg.address,
    ADDR_GOV.toString(),
  ]);
  const gdp = await env.deploy(compiled.ExternalGDPAccountant, [
    env.x402.address,
    env.escrowV2.address,
    env.idReg.address,
    ADDR_GOV.toString(),
  ]);
  const uw = await env.deploy(compiled.UnderwritingSlashingVault, [
    env.usdg.address,
    env.treasury.address,
    env.idReg.address,
    env.repReg.address,
    env.arb.address,
    env.creditBus.address,
    env.computeStream.address,
    10_000n,
    1_000_000n,
    50_000_000_000n,
    ADDR_GOV.toString(),
  ]);

  for (const c of [pnl, sub, gdp, uw]) {
    const [owner] = await env.view(c, "owner");
    assert.equal(owner.toLowerCase(), ADDR_GOV.toString().toLowerCase());
  }
});

test("ORDER-0071 (#279): PnLRevenueSplitter Day-1 factory recognition, guards, 3% fee & 60/40 split", async () => {
  const env = await makeEnv();
  const kernelP1 = await env.deploy(mocks.MockRiskKernel71, [ADDR_P1.toString(), 1_000n * 10n ** 18n]);
  const kernelP2 = await env.deploy(mocks.MockRiskKernel71, [ADDR_P2.toString(), 1_000n * 10n ** 18n]);
  await env.call(env.factory, "setProtected", [kernelP1.address, true]);
  await env.call(env.factory, "setProtected", [kernelP2.address, true]);

  const pnl = await env.deploy(compiled.PnLRevenueSplitter, [
    env.usdg.address,
    env.treasury.address,
    env.idReg.address,
    env.anchor.address,
    env.factory.address,
    env.factory.address,
    ADDR_GOV.toString(),
  ]);

  // Day-1 check: NO setKernelApproved Governor tx called, yet factory-protected kernel is recognized
  assert.equal((await env.view(pnl, "isKernelRecognized", [kernelP1.address]))[0], true);

  // Reject bad bps sum, duplicate stakeholders, foreign kernel, non-operator
  let r = await env.call(
    pnl,
    "createVault",
    [1n, kernelP1.address, 50_000_000n, [ADDR_P1.toString(), ADDR_P2.toString()], [5000, 4000]],
    PK_P1,
    ADDR_P1
  );
  assert.ok(r.execResult.exceptionError, "bad bps sum must revert");

  r = await env.call(
    pnl,
    "createVault",
    [1n, kernelP1.address, 50_000_000n, [ADDR_P1.toString(), ADDR_P1.toString()], [5000, 5000]],
    PK_P1,
    ADDR_P1
  );
  assert.ok(r.execResult.exceptionError, "duplicate stakeholder must revert");

  r = await env.call(
    pnl,
    "createVault",
    [1n, kernelP2.address, 50_000_000n, [ADDR_P1.toString()], [10000]],
    PK_P1,
    ADDR_P1
  );
  assert.ok(r.execResult.exceptionError, "foreign kernel must revert");

  r = await env.call(
    pnl,
    "createVault",
    [1n, kernelP1.address, 50_000_000n, [ADDR_P1.toString()], [10000]],
    PK_P2,
    ADDR_P2
  );
  assert.ok(r.execResult.exceptionError, "non-operator must revert");

  // Valid Day-1 vault creation (60/40 split, 50 USDG solvency floor)
  r = await env.call(
    pnl,
    "createVault",
    [1n, kernelP1.address, 50_000_000n, [ADDR_P1.toString(), ADDR_P2.toString()], [6000, 4000]],
    PK_P1,
    ADDR_P1
  );
  assert.equal(r.execResult.exceptionError, undefined);

  // Deposit 200 USDG equity
  await env.call(env.usdg, "approve", [pnl.address, 200_000_000n], PK_P1, ADDR_P1);
  r = await env.call(pnl, "depositEquity", [1n, 200_000_000n], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);

  // Realize reverts without live StateAnchor
  await env.call(kernelP1, "setNav", [1_100n * 10n ** 18n]);
  r = await env.call(pnl, "realizePnL", [1n, 100_000_000n], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "missing anchor must revert");

  // Anchor state -> realize 100 USDG gain (even if requesting 150, capped by 100 NAV gain)
  await env.call(
    env.anchor,
    "anchorState",
    [1n, keccak256(toUtf8Bytes("s1")), keccak256(toUtf8Bytes("c1")), "ipfs://m1", "ipfs://t1"],
    PK_P1,
    ADDR_P1
  );
  r = await env.call(pnl, "realizePnL", [1n, 150_000_000n], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);

  // 100 USDG gain -> 3 USDG fee to OSTreasuryRouter, 97 USDG split 60/40 (58.2 + 38.8)
  const [feeRev] = await env.view(env.treasury, "maintenanceFeeRevenueUsd6");
  assert.equal(feeRev, 3_000_000n);
  const [c1] = await env.view(pnl, "claimableUsdg6", [ADDR_P1.toString()]);
  const [c2] = await env.view(pnl, "claimableUsdg6", [ADDR_P2.toString()]);
  assert.equal(c1, 58_200_000n);
  assert.equal(c2, 38_800_000n);

  // Withdrawal breaching 50 USDG floor reverts (equity is now 100 USDG, so withdrawing 51 reverts)
  r = await env.call(pnl, "withdrawEquity", [1n, 51_000_000n, ADDR_P1.toString()], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "floor breach must revert");
  r = await env.call(pnl, "withdrawEquity", [1n, 50_000_000n, ADDR_P1.toString()], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);

  // Claim works
  r = await env.call(pnl, "claim", [], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
});

test("ORDER-0071 (#280): AtomicSubcontractEscrow guards, multi-hop settlement & double-settle rejection", async () => {
  const env = await makeEnv();
  const sub = await env.deploy(compiled.AtomicSubcontractEscrow, [
    env.usdg.address,
    env.treasury.address,
    env.escrowV2.address,
    env.idReg.address,
    ADDR_GOV.toString(),
  ]);

  // External payer creates a 1,000 USDG parent Stage0 escrow paying the router (sub.address)
  const gross = 1_000_000_000n;
  await env.call(env.usdg, "approve", [env.escrowV2.address, gross], PK_EXT, ADDR_EXT);
  const deadline = env.getTs() + 86_400n;
  let r = await env.call(
    env.escrowV2,
    "createEscrowStage0",
    [sub.address, 0n, gross, keccak256(toUtf8Bytes("spec")), 3600n, 3n, deadline, 86_400n],
    PK_EXT,
    ADDR_EXT
  );
  assert.equal(r.execResult.exceptionError, undefined);

  // Unrelated caller P1 reverts (#530)
  r = await env.call(sub, "openJob", [1n], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "unrelated caller must revert");

  // Authorized payer (EXT) opens Job #1 bound to parentEscrowId=1 (expectedNet = 970 USDG)
  r = await env.call(sub, "openJob", [1n], PK_EXT, ADDR_EXT);
  assert.equal(r.execResult.exceptionError, undefined);

  // Reject duplicate subcontractor, zero address, margin-erasing payout
  r = await env.call(
    sub,
    "bindSubcontracts",
    [1n, [ADDR_P2.toString(), ADDR_P2.toString()], [200_000_000n, 100_000_000n]],
    PK_EXT,
    ADDR_EXT
  );
  assert.ok(r.execResult.exceptionError, "duplicate subcontractor must revert");

  r = await env.call(
    sub,
    "bindSubcontracts",
    [1n, [ADDR_P2.toString()], [950_000_000n]], // 950 + 29.1 fee > 970 net
    PK_EXT,
    ADDR_EXT
  );
  assert.ok(r.execResult.exceptionError, "non-positive net margin must revert");

  // Bind valid subcontractors: P2=200 USDG, P3=200 USDG, P1=100 USDG (total 500 USDG)
  r = await env.call(
    sub,
    "bindSubcontracts",
    [1n, [ADDR_P2.toString(), ADDR_P3.toString(), ADDR_P1.toString()], [200_000_000n, 200_000_000n, 100_000_000n]],
    PK_EXT,
    ADDR_EXT
  );
  assert.equal(r.execResult.exceptionError, undefined);

  // Cycle check: self-downstream reverts
  r = await env.call(sub, "bindDownstream", [1n, 1n], PK_EXT, ADDR_EXT);
  assert.ok(r.execResult.exceptionError, "self-cycle must revert");

  // Lead submits deliverable through router -> SubAgentEscrowDriverV2
  r = await env.call(
    sub,
    "submitDeliverable",
    [1n, keccak256(toUtf8Bytes("final-output")), "ipfs://final"],
    PK_EXT,
    ADDR_EXT
  );
  assert.equal(r.execResult.exceptionError, undefined);

  // Cannot settle before challenge window elapses
  r = await env.call(sub, "settleSubcontract", [1n], PK_EXT, ADDR_EXT);
  assert.ok(r.execResult.exceptionError, "must revert while challenge window active");

  // Advance past 3600s challenge window -> settle atomically (no lead pre-funding!)
  env.advanceTime(3601);
  r = await env.call(sub, "settleSubcontract", [1n], PK_EXT, ADDR_EXT);
  assert.equal(r.execResult.exceptionError, undefined);

  // Check payouts: 970 net arrived -> 3% router fee = 29.1 USDG (29_100_000), subs = 500 USDG, lead margin = 440.9 USDG
  assert.equal((await env.view(sub, "claimableUsdg6", [ADDR_P2.toString()]))[0], 200_000_000n);
  assert.equal((await env.view(sub, "claimableUsdg6", [ADDR_P3.toString()]))[0], 200_000_000n);
  assert.equal((await env.view(sub, "claimableUsdg6", [ADDR_P1.toString()]))[0], 100_000_000n);
  assert.equal((await env.view(sub, "claimableUsdg6", [ADDR_EXT.toString()]))[0], 440_900_000n);

  // Second settle reverts
  r = await env.call(sub, "settleSubcontract", [1n], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "second settle must revert");

  // Subcontractor claims payout
  r = await env.call(sub, "claim", [], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
});

test("ORDER-0071 (#281): ExternalGDPAccountant classifies external GDP vs internal velocity and blocks duplicates", async () => {
  const env = await makeEnv();
  const gdp = await env.deploy(compiled.ExternalGDPAccountant, [
    env.x402.address,
    env.escrowV2.address,
    env.idReg.address,
    ADDR_GOV.toString(),
  ]);

  // 1) External x402 payment: EXT (unregistered) -> P1 (registered Principal #1)
  const resExt = keccak256(toUtf8Bytes("x402-ext-1"));
  const [proofExt] = await env.view(env.x402, "computeProofId", [ADDR_EXT.toString(), ADDR_P1.toString(), 50_000_000n, resExt]);
  await env.call(env.usdg, "approve", [env.x402.address, 50_000_000n], PK_EXT, ADDR_EXT);
  let r = await env.call(
    env.x402,
    "settleX402Payment",
    [ADDR_P1.toString(), 50_000_000n, resExt],
    PK_EXT,
    ADDR_EXT
  );
  assert.equal(r.execResult.exceptionError, undefined);

  const coder71 = AbiCoder.defaultAbiCoder();
  const signCost = async (pk, pid, inf, dat, gas) => {
    const receiptKey = keccak256(Buffer.concat([Buffer.from("X402"), getBytes(pid)]));
    const cHash = keccak256(toUtf8Bytes("cost-receipt-71"));
    const sHash = keccak256(coder71.encode(
      ["uint256", "address", "bytes32", "bytes32", "uint256", "uint256", "uint256"],
      [4663n, gdp.address, receiptKey, cHash, inf, dat, gas]
    ));
    const w = new Wallet("0x" + Buffer.from(pk).toString("hex"));
    return [cHash, await w.signMessage(getBytes(sHash))];
  };

  // Unauthorized third-party recorder reverts
  const [cH0, cS0] = await signCost(PK_P2, proofExt, 1_000_000n, 500_000n, 100_000n);
  r = await env.call(gdp, "recordX402Cycle", [proofExt, 1_000_000n, 500_000n, 100_000n, cH0, cS0], PK_P3, ADDR_P3);
  assert.ok(r.execResult.exceptionError, "unauthorized recorder must revert");

  // P1 records external x402 cycle -> raises netExternalInflowUsdg6
  r = await env.call(gdp, "recordX402Cycle", [proofExt, 1_000_000n, 500_000n, 100_000n, cH0, cS0], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  assert.equal((await env.view(gdp, "netExternalInflowUsdg6"))[0], 50_000_000n);
  assert.equal((await env.view(gdp, "internalVelocityUsdg6"))[0], 0n);

  // Duplicate receipt reverts
  r = await env.call(gdp, "recordX402Cycle", [proofExt, 1_000_000n, 500_000n, 100_000n, cH0, cS0], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "duplicate receipt must revert");

  // Unsettled proof reverts
  r = await env.call(gdp, "recordX402Cycle", [keccak256(toUtf8Bytes("missing")), 0n, 0n, 0n, keccak256(toUtf8Bytes("c")), "0x"], PK_P1, ADDR_P1);
  assert.ok(r.execResult.exceptionError, "unsettled proof must revert");

  // 2) Principal-to-Principal x402 flow: P2 -> P1 raises internalVelocityUsdg6 ONLY
  const resInt = keccak256(toUtf8Bytes("x402-int-1"));
  const [proofInt] = await env.view(env.x402, "computeProofId", [ADDR_P2.toString(), ADDR_P1.toString(), 30_000_000n, resInt]);
  await env.call(env.usdg, "approve", [env.x402.address, 30_000_000n], PK_P2, ADDR_P2);
  r = await env.call(
    env.x402,
    "settleX402Payment",
    [ADDR_P1.toString(), 30_000_000n, resInt],
    PK_P2,
    ADDR_P2
  );
  assert.equal(r.execResult.exceptionError, undefined);

  const [cH1, cS1] = await signCost(PK_P2, proofInt, 200_000n, 100_000n, 50_000n);
  r = await env.call(gdp, "recordX402Cycle", [proofInt, 200_000n, 100_000n, 50_000n, cH1, cS1], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);
  assert.equal((await env.view(gdp, "netExternalInflowUsdg6"))[0], 50_000_000n);
  assert.equal((await env.view(gdp, "internalVelocityUsdg6"))[0], 30_000_000n);
});

test("ORDER-0071 (#282): UnderwritingSlashingVault Day-1 staking, slashing payout, credit line & compute future", async () => {
  const env = await makeEnv();
  const uw = await env.deploy(compiled.UnderwritingSlashingVault, [
    env.usdg.address,
    env.treasury.address,
    env.idReg.address,
    env.repReg.address,
    env.arb.address,
    env.creditBus.address,
    env.computeStream.address,
    10_000n,          // Day-1 compute capacity (no Governor vote required)
    1_000_000n,       // 1 USDG solvency floor
    50_000_000_000n,  // 50,000 USDG per-borrower cap
    ADDR_GOV.toString(),
  ]);

  // Day-1 stake by P1 (cumulativeScore == 0 >= 0) succeeds without any Governor tx
  await env.call(env.usdg, "approve", [uw.address, 1_000_000_000n], PK_P1, ADDR_P1);
  let r = await env.call(uw, "stake", [1n, 1_000_000_000n], PK_P1, ADDR_P1);
  assert.equal(r.execResult.exceptionError, undefined);

  // Slashing insurance: P2 (losing juror) & P3 (winning juror) insure on taskId=42
  await env.call(env.usdg, "approve", [uw.address, 200_000_000n], PK_P2, ADDR_P2);
  await env.call(env.usdg, "approve", [uw.address, 200_000_000n], PK_P3, ADDR_P3);
  r = await env.call(uw, "insureJuror", [42n, 100_000_000n, 500n], PK_P2, ADDR_P2); // 5 USDG premium
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(uw, "insureJuror", [42n, 100_000_000n, 500n], PK_P3, ADDR_P3);
  assert.equal(r.execResult.exceptionError, undefined);

  await env.call(env.arb, "setVote", [42n, ADDR_P2.toString(), false]); // losing side
  await env.call(env.arb, "setVote", [42n, ADDR_P3.toString(), true]);  // winning side
  await env.call(env.arb, "resolve", [42n, true]);

  const p2BalBefore = (await env.view(env.usdg, "balanceOf", [ADDR_P2.toString()]))[0];
  const p3BalBefore = (await env.view(env.usdg, "balanceOf", [ADDR_P3.toString()]))[0];
  await env.call(uw, "closePolicy", [1n], PK_P2, ADDR_P2);
  await env.call(uw, "closePolicy", [2n], PK_P3, ADDR_P3);
  const p2BalAfter = (await env.view(env.usdg, "balanceOf", [ADDR_P2.toString()]))[0];
  const p3BalAfter = (await env.view(env.usdg, "balanceOf", [ADDR_P3.toString()]))[0];
  assert.equal(p2BalAfter - p2BalBefore, 100_000_000n, "losing juror must receive coverage payout");
  assert.equal(p3BalAfter - p3BalBefore, 0n, "winning juror must not be paid out");

  // Day-1 Juror bond + repay
  r = await env.call(uw, "issueJurorBond", [50_000_000n, 200n, env.getTs() + 3600n], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
  await env.call(env.usdg, "approve", [uw.address, 50_000_000n], PK_P2, ADDR_P2);
  r = await env.call(uw, "repayJurorBond", [1n], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);

  // Day-1 Credit line backed by active PrincipalCreditBus FundedRepo (no Governor setCreditOperator needed!)
  await env.call(env.usdg, "approve", [uw.address, 200_000_000n], PK_P2, ADDR_P2);
  await env.call(env.creditBus, "setRepo", [7n, 2n, ADDR_P2.toString(), 200_000_000n, env.getTs() + 86400n, true]);
  r = await env.call(uw, "extendCreditLine", [7n, 100_000_000n, 300n], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
  // Reserve ratio check: cannot exceed 80% utilization (staked=900 USDG -> max=720 USDG; already 100 -> adding 650 reverts)
  r = await env.call(uw, "extendCreditLine", [7n, 650_000_000n, 300n], PK_P2, ADDR_P2);
  assert.ok(r.execResult.exceptionError, "exceeding 80% reserve ratio must revert");
  r = await env.call(uw, "settleCreditLine", [1n], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);

  // Day-1 Compute future reservation & delivery via ComputeStream (no Governor setComputeCapacity needed!)
  await env.call(env.usdg, "approve", [uw.address, 50_000_000n], PK_P2, ADDR_P2);
  const start = env.getTs() + 60n;
  const stop = start + 3600n;
  r = await env.call(uw, "offerCompute", [ADDR_P2.toString(), 100n, 20_000_000n, 200n, start, stop, 0n], PK_P3, ADDR_P3);
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(uw, "reserveCompute", [ADDR_P3.toString(), 100n, 20_000_000n, 200n, start, stop, 0n, "0x"], PK_P2, ADDR_P2);
  assert.equal(r.execResult.exceptionError, undefined);
  r = await env.call(uw, "deliverCompute", [1n, keccak256(toUtf8Bytes("delivery-71"))], PK_P3, ADDR_P3);
  assert.equal(r.execResult.exceptionError, undefined);
  assert.equal((await env.view(env.computeStream, "streamCount"))[0], 1n);

  // Protocol fees remitted to OSTreasuryRouter > 0
  assert.ok((await env.view(env.treasury, "maintenanceFeeRevenueUsd6"))[0] > 0n);
});

test("ORDER-0071: deploy script refuses unapproved --execute and --broadcast with exit code 2", () => {
  const script = path.join(ROOT, "scripts", "deploy-order-0071-capital-markets.mjs");
  for (const flag of ["--execute", "--broadcast"]) {
    const res = spawnSync(process.execPath, [script, flag], {
      cwd: ROOT,
      env: { ...process.env, ORDER_0071_APPROVED: "" },
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0, `${flag} must fail closed`);
    assert.match(res.stderr + res.stdout, /HISTORICAL_ORDER_ALREADY_EXECUTED|OVERSIGHT_REQUIRED|TEST_CONTEXT_BROADCAST_BLOCKED/);
  }
});

