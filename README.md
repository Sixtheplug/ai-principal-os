# AI Principal OS on Robinhood Chain (`4663`)

A 6-layer sovereign financial runtime separating probabilistic AI intelligence (user space) from deterministic custody, risk, and solvency invariants (kernel space) on **Robinhood Chain (Chain ID `4663`, Arbitrum Orbit / Nitro)**.

## 6-Layer Architecture

| Layer | Module | Responsibility |
| :--- | :--- | :--- |
| **1. Custody & Root of Trust** | `PrincipalRiskKernel.sol` | Immutable `sovereignAccount` (ERC-4337 EntryPoint v0.8 / Safe 4337 v0.3), timelocked swappable `strategyModule`, Arbitrum L1→L2 address aliasing (`applyL1ToL2Alias` / `undoL1ToL2Alias`). |
| **2. Risk & Solvency Kernel** | `PrincipalRiskKernel.sol` + `src/nav-oracle.mjs` | Single monolithic contract (within 96 KB cap), 3-condition Dual Oracle Guard (`sequencerStatus == 0` + grace period, `!oraclePaused()`, heartbeat), ERC-8056 `uiMultiplier()` normalization, 24/5 vs. off-session policy profile, `ArbGasInfo` ETH runway reserve, `ArbSys.arbBlockNumber()` rate limits, drawdown & automatic insolvency circuit breakers. |
| **3. Capital & Execution Bus** | `PrincipalRiskKernel.sol` + `src/pga-router.mjs` | Stock Token notional guards, Chainlink Data Streams `verify()`, Lighter Domain (`0x94bAB969...fF9d`) margin deposits, and Post-PGA (Dec 17, 2026) Dual-Lane Gas Router (0-tip baseline + dynamic defense lane with 12s drop escalation). |
| **4. Identity & Audit Layer** | `PrincipalRiskKernel.sol` + `src/audit-merkle.mjs` | EIP-7623 calldata-hygiene 32-byte Merkle root commits onchain (`commitAuditRoot`) + full verifiable offchain DA transcript. |
| **5. Autonomous OpEx (x402)** | `PrincipalRiskKernel.sol` + `src/x402-opex.mjs` | Ring-fenced daily OpEx budget & x402 HTTP 402 micropayment handler halted automatically on insolvency. |
| **6. Sub-Agent Scheduler** | `PrincipalRiskKernel.sol` | Scoped sub-agent session keys + strict **pull-over-push** claim escrows (`creditClaim` / `withdrawClaim`) immune to sequencer compliance filtering DoS. |

## Commodity Runtime & Revenue Gate (v2.2.0)

- **Zero proprietary hardware required:** runs on any standard Linux/Docker host using `Dockerfile` + `docker-compose.yaml` and `src/runtime/software-keystore.mjs` (HKDF-SHA256 derivation of the Chain `4663` EVM `secp256k1` signer and 40-byte Lighter RH `466324` ECgFp5 Schnorr key strictly in RAM from `PRINCIPAL_SEED_HEX`).
- **3% Revenue Gate:** `OSTreasuryRouter.sol` records the `3%` (`300 bps`) OS maintenance fee and `3%` (`300 bps`) `PrincipalOS (POS)` bonding curve fee. `PrincipalEvolutionGovernor.graduateToFullSovereignty()` reverts with `INDEPENDENCE_REVENUE_NOT_MET` until `cumulativeRevenueUsd6 >= 10,000 USDG`.

## Quickstart

```bash
npm install
npm run compile      # Compiles with solc 0.8.30, enforces Nitro invariants & 96 KB cap
npm test             # Runs full @ethereumjs/vm kernel, revenue-gate, POS & runtime tests
npm run plan:deploy  # Dry-run Robinhood Chain (4663) deployment plan (no broadcast)
```
