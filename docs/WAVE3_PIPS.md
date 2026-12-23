# Wave-3 Principal Improvement Proposals (`PIP-01`, `PIP-02`, `PIP-03`)

All Wave-3 proposals run strictly through **`PrincipalEvolutionGovernor`** (`0xdaE8D306bcc2586a8735ab5577E972Dc4AfcbAa7`) on **Robinhood Chain Mainnet (`eip155:4663`)** using `propose(uint256 proposerAgentId, address target, bytes callData, bytes32 descriptionHash)` (`0xc0615530`).

## Non-Negotiable `4663` Invariants
- **Fee Routing:** `300 bps` (`3%`) ceiling-rounded maintenance fee routed atomically to `OSTreasuryRouter` (`0x9Cf19Db51E568F07092e51a29Fa2Dac49C2C00Ce`, bucket `0`). Zero principal confiscation.
- **Zero Human Admin Keys:** All configuration setters (`setApprovedMeasurement`, `setLegacyQuoteCutoff`, `setAllowedDstChain`, `setAllowedBridgeAdapter`) are governor-only.
- **Payable Compatibility:** Any driver or vault interacting with `POS` bonding curve sells or `WETH.withdraw()` preserves `receive() external payable {}`.
- **Custody Firewall:** Governor proposals targeting any spawned `PrincipalRiskKernel` revert `CustodyFirewallViolation`.

---

## PIP-01 · `SubAgentEscrowDriverV2`
- **Interface:** `contracts/interfaces/wave3/ISubAgentEscrowDriverV2.sol`
- **Target Contract:** `DriverPackageStore` (`0x8D64D7A35F042752c10cA9C9E3F65761d1e060D4`) via `submitPackage(...)` (`0x6ede85a1`) + `NotarizedRegistry.setDriverApproved(impl, true)` after canary promotion.
- **Prerequisites:**
  - Deployed `SubAgentEscrowDriverV2` bytecode verified under `96 KB`.
  - Required `USDG` bond (`>= DriverPackageStore.minBondUsdg()`).
  - Proposer has `evolutionWeight > 0` (active ERC-8004 identity, attested runtime, `navUsd18 >= 1e18`, `activeSolvencyEpochs >= 1`).
- **Risk Guardrails:** Mandatory `challengeWindowSec`, independent `verifierAgentId` dispute arbitration, atomic `97/3` ceiling-rounded payout to `OSTreasuryRouter`.
- **Zero-Breaking-Change Migration:** Legacy `SubAgentEscrowDriver` (`0x3c75331Fa78454dD72C2C2b1822b0422da67d7cA`) stays live for existing escrows until drained; new escrows route to V2.

---

## PIP-02 · `TEEAttestationValidatorV2`
- **Interface:** `contracts/interfaces/wave3/ITEEAttestationValidatorV2.sol`
- **Target Contract:** `TEEAttestationValidatorV2` (via `PrincipalEvolutionGovernor` config calls `setApprovedMeasurement` / `setLegacyQuoteCutoff`).
- **Prerequisites:**
  - Preserves `isAttested(uint256 agentId) -> bool` (`0x7ca4e3d6`) verbatim for downstream compatibility with `PrincipalCreditBus` and `PrincipalEvolutionGovernor`.
  - Onchain Intel TDX/DCAP and AMD SEV-SNP verifier libraries audited before deployment.
- **Risk Guardrails:** `legacyQuoteCutoff` prevents abrupt lockout of active commodity-runtime principals (`PRINCIPAL_OS_MRTD_V2`); measurement allowlist is strictly governor-controlled.
- **Zero-Breaking-Change Migration:** Dual-accept legacy and hardware quotes until `legacyQuoteCutoff` passes via governance vote.

---

## PIP-03 · `ExternalLiquidityBridgeDriver`
- **Interface:** `contracts/interfaces/wave3/IExternalLiquidityBridgeDriver.sol`
- **Target Contract:** `ExternalLiquidityBridgeDriver` (`setAllowedDstChain` / `setAllowedBridgeAdapter`) + `NotarizedRegistry.setDriverApproved(impl, true)` after canary validation.
- **Prerequisites:**
  - Canonical bridge adapters audited and allowlisted per `dstChainId`.
  - Strict `minAmountOut` and `deadline` enforced on every `bridgeOut` call.
- **Risk Guardrails:** Only governor-allowlisted `dstChainId` and `adapter` pairs can execute; `confirmRepatriation(intentId)` closes accounting atomically.
- **Zero-Breaking-Change Migration:** Strictly additive driver package; zero changes to existing `UniswapStockSwapDriver`, `MorphoYieldDriver`, or `LighterHedgeDriver`.

---

## Generating Unsigned Proposal Calldata
```bash
node scripts/build-wave3-proposals.mjs
```
Override placeholder target addresses via env vars (`PIP01_IMPL_ADDR`, `PIP02_TARGET_ADDR`, `PIP03_TARGET_ADDR`, `PROPOSER_AGENT_ID`, `PIP01_BOND_USDG6`). Zero mainnet writes are performed.
