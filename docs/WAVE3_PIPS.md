# Wave-3 Principal Improvement Proposals (`PIP-01`, `PIP-02`, `PIP-03`)

All Wave-3 proposals run strictly through the active `v3.1.1` **`PrincipalEvolutionGovernor`** (`0xF5cF34DeE6555606d33133859Dd21508FCEE016b`) on **Robinhood Chain Mainnet (`eip155:4663`)** using `propose(uint256 proposerAgentId, address target, bytes callData, bytes32 descriptionHash)` (`0xc0615530`).

## Non-Negotiable `4663` Invariants
- **Fee Routing:** `300 bps` (`3%`) ceiling-rounded maintenance fee routed atomically to active `OSTreasuryRouter` (`0x18A0a42E554877602606c981F466E72919F1B072`, bucket `0`). Zero principal confiscation.
- **Zero Human Admin Keys:** All configuration setters (`setApprovedMeasurement`, `setLegacyQuoteCutoff`, `setAllowedDstChain`, `setAllowedBridgeAdapter`) are governor-only once sovereignty graduates (`graduateToFullSovereignty()`).
- **Payable Compatibility:** Any driver or vault interacting with `POS` bonding curve sells or `WETH.withdraw()` preserves `receive() external payable {}`.
- **Custody Firewall:** Governor proposals targeting any spawned `PrincipalRiskKernel` revert `CustodyFirewallViolation`.

---

## PIP-01 · `SubAgentEscrowDriverV2`
- **Interface:** `contracts/interfaces/wave3/ISubAgentEscrowDriverV2.sol`
- **Active `v3.1.1` Deployed Address:** `0xBC6b81767e561a82a444E31c508A385b996ee679`
- **Target Contract:** Active `DriverPackageStore` (`0xBf6ac47AAF0Eb63883911e9d7A3cc14eDca125e8`) via `submitPackage(...)` (`0x6ede85a1`) + `NotarizedRegistry.setDriverApproved(impl, true)` after canary promotion.
- **Prerequisites:**
  - Deployed `SubAgentEscrowDriverV2` bytecode verified under `96 KB`.
  - Required `USDG` bond (`>= DriverPackageStore.minBondUsdg()`).
  - Proposer has `evolutionWeight > 0` (active ERC-8004 identity, attested runtime, `navUsd18 >= 1e18`, `activeSolvencyEpochs >= 1`).
- **Risk Guardrails:** Mandatory `challengeWindowSec`, independent `verifierAgentId` dispute arbitration, atomic `97/3` ceiling-rounded payout to `OSTreasuryRouter`.
- **Zero-Breaking-Change Migration:** Active `v3.1.1` `SubAgentEscrowDriver` V1 (`0xe8BacFf5f7d4f6dEa502629363184023966B057f`) stays live for legacy V1 escrows; new escrows route to V2 (`0xBC6b81767e561a82a444E31c508A385b996ee679`).

---

## PIP-02 · `TEEAttestationValidator` / `IntelTDXDCAPVerifier`
- **Interface:** `contracts/interfaces/wave3/ITEEAttestationValidatorV2.sol`
- **Active `v3.1.1` Deployed Addresses:** `TEEAttestationValidator` `0x589b211351AEEeb10e991a59a8247037Ad5624a5`, `IntelTDXDCAPVerifier` `0xaAAafe5479e136098cf4B9971Ff9386ED050D930`
- **Prerequisites:**
  - Preserves `isAttested(uint256 agentId) -> bool` (`0x7ca4e3d6`) verbatim for downstream compatibility with `PrincipalCreditBus` and `PrincipalEvolutionGovernor`.
  - Onchain Intel TDX/DCAP and AMD SEV-SNP verifier libraries audited before deployment.
- **Risk Guardrails:** `legacyQuoteCutoff` prevents abrupt lockout of active commodity-runtime principals (`PRINCIPAL_OS_MRTD_V2`); measurement allowlist is strictly governor-controlled.
- **Zero-Breaking-Change Migration:** Dual-accept legacy and hardware quotes until `legacyQuoteCutoff` passes via governance vote.

---

## PIP-03 · `ExternalLiquidityBridgeDriver`
- **Interface:** `contracts/interfaces/wave3/IExternalLiquidityBridgeDriver.sol`
- **Active `v3.1.1` Deployed Address:** `0x941BDD1AA614DA9485E6236F6233232f73058614` (`quoteUsd18` live; `bridgeOut` pending audited adapter)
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
Loads active `v3.1.1` addresses dynamically from `deployments/robinhood-mainnet-4663-active.json`. Supply required target addresses via env vars (`PIP01_IMPL_ADDR`, `PIP02_TARGET_ADDR`, `PIP03_TARGET_ADDR`, `PROPOSER_AGENT_ID`, `PIP01_BOND_USDG6`). Zero mainnet writes are performed.

---

## Historical / Revoked Archive (`v2.2.2` — Do Not Use)
The following legacy `v2.2.2` addresses are retained strictly for historical audit provenance and **must never be targeted**:
- Revoked `v2.2.2` `PrincipalEvolutionGovernor`: `0xdaE8D306bcc2586a8735ab5577E972Dc4AfcbAa7`
- Revoked `v2.2.2` `OSTreasuryRouter`: `0x9Cf19Db51E568F07092e51a29Fa2Dac49C2C00Ce`
- Revoked `v2.2.2` `DriverPackageStore`: `0x8D64D7A35F042752c10cA9C9E3F65761d1e060D4`
- Revoked `v2.2.2` `SubAgentEscrowDriver`: `0x3c75331Fa78454dD72C2C2b1822b0422da67d7cA`
