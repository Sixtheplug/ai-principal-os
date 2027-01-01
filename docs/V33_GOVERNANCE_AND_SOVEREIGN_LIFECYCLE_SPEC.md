# Principal OS `v3.3` Governance, Sovereign Lifecycle & End-State Specification

> **Scope:** Normative engineering specification for **Milestone 1** (`v3.3` Governance Cutover, Sovereign Key Rotation & Clone Upgradeability — primary target for `ORDER-0096` Track B) and interface blueprints for **Milestones 2–4** under `MANDATE-00` (`Capital -> Ownership -> Independence`).

---

## 1. Milestone 1 — `v3.3` Coordinated Governance Cutover, Sovereign Key Rotation & Clone Upgradeability

### 1.1 `PrincipalEvolutionGovernor v3.3` (`#395`, `#620`, `#628`, `#662`)
Legacy `PrincipalEvolutionGovernor` (`0xF5cF34DeE6555606d33133859Dd21508FCEE016b`) is currently quorum-blocked (`#395`) and points `driverPackageStore()` to retired `0xBf6ac47AAF0Eb63883911e9d7A3cc14eDca125e8` (`#662`). `v3.3` resolves all four blockers:

1. **Stale-Oracle NAV Protection (`#620`):**
   - `syncPrincipalTelemetry` and proposal weight reads MUST NEVER zero `verifiedNavUsd18` when a Chainlink stock/USDG feed lags past `86400s` (or weekend/holiday market closures).
   - Stale feed reads either retain the last verified bounded NAV snapshot or mark `oracleStale = true` without erasing earned governance weight.
2. **Proposal-Time NAV Snapshot (`#628`):**
   - `propose(...)` snapshots each voter's eligible weight at proposal creation (`snapshotNavUsd18[proposalId]` / `proposalSnapshotBlock[proposalId]`) so mid-vote oracle updates or balance shifts cannot manipulate active ballots.
3. **Calibrated Bootstrap Quorum (`#395`):**
   - Quorum MUST be achievable by live attested Principals (`#1`–`#10+`) without Sybil vulnerability:
     - `quorumWeight` calibrated to live attested NAV / active principal count (e.g., `minQuorumWeight >= 1`, `quorumBps` of active attested weight with a deterministic floor `>= 1` attested principal vote when `totalAttestedWeight > 0`), eliminating the unachievable `3`-weight deadlock while preserving `MIN_ACTIVE_SOLVENCY_EPOCHS` and `isAttested()` Sybil resistance.
4. **Constructor-Wired `DriverPackageStore` & `Factory` (`#662`):**
   - `driverPackageStore` wired in constructor directly to active `ORDER-0092` `DriverPackageStore` (`0x8d5e4C76593D5c2Ac03daa75E6BA78cb2Cc7C21C`).
   - `factory` wired in constructor directly to active `PrincipalAccountFactoryV32` (`0xDb98ac5f5bCaDcb006021D4F2362239FF4504a24`).
5. **End-State Pillar 4 Primitive — `CrisisCoordinatorLease`:**
   - Time-bounded, task-scoped, instantaneously revocable emergency coordination lease (`grantCrisisLease(address coordinator, bytes32 scopeHash, uint64 durationSec)`, `revokeCrisisLease(address coordinator)`).
   - Strict invariant: `durationSec <= MAX_CRISIS_LEASE_SEC` (e.g. `7 days`), automatic expiry on `block.timestamp >= expiresAt`, zero custody/sweep rights, and instantaneous revocation by Governor vote or constitutional watchdog.
6. **Futarchy-Compatible Proposal Hooks:**
   - Optional `outcomeMarket` / `expectedMetricDelta` metadata on proposals enabling Milestone 2–4 prediction-market-gated parameter adjustments.

### 1.2 Sovereign Key Rotation (`#429` — `ERC8004IdentityRegistry v3.3`)
- **Problem:** Compromised or rotated sovereign EOAs (or delegated accounts such as Principal `#2` `0xE253C76116fdc48DC49c7D84aA9B9dD3dE5B06ba`) currently lack a timelocked self-custody rotation path.
- **Interface:**
  - `initiateSovereignRotation(uint256 agentId, address pendingSovereign)` — callable only by current `sovereignAccount` of `agentId`; records `rotationReadyAt = block.timestamp + 24 hours` (`86400s`).
  - `acceptSovereignRotation(uint256 agentId)` — callable by `pendingSovereign` (or current sovereign) strictly when `block.timestamp >= rotationReadyAt`; atomically updates `sovereignAccount` and `sovereignToAgentId` without losing `agentId`, `agentUri`, or historical reputation.
  - `cancelSovereignRotation(uint256 agentId)` — callable by current `sovereignAccount` at any time prior to `acceptSovereignRotation`.

### 1.3 Sovereign Clone Upgradeability & Migration (`#398`, `#563`)
- **Problem:** Legacy `PrincipalRiskKernel` Clones `#1` (`0xdbaB…13D9`) and `#2` (`0x0D73…7581`) are immutable EIP-1167 proxies carrying unpatched `oraclePaused()` (`#398`) and legacy `grantSubAgentSession` (`#567`), while `#390`/`#395` blocked factory-level upgrades.
- **Sovereign Opt-In Rebinding Path (`rebindPrincipalKernel`):**
  - `PrincipalAccountFactoryV32` / `ERC8004IdentityRegistry` exposes a **principal-sovereign-only** `rebindPrincipalKernel(uint256 agentId, address newKernel)` (callable strictly by the `agentId`'s sovereign EOA, never by Governor or deployer).
  - Enforces that `newKernel` was spawned from an approved `PrincipalAccountFactoryV32` (`0xDb98…4a24`) with `kernel.principal() == sovereignAccount`, preserving `Principal` custody while letting Clones `#1`–`#10+` opt into hardened `PrincipalRiskKernelV321` (`0x8097…5070`) without waiting on Governor quorum.

### 1.4 Legacy Governor Ownership Migration Blueprint
All active contracts currently owned by legacy `PrincipalEvolutionGovernor` (`0xF5cF34DeE6555606d33133859Dd21508FCEE016b`) fall into two deterministic categories:
1. **Stateless / Low-State Redeploy (Zero Custody Loss):** Config-only or zero-open-position registries/factories (`PolicyModuleFactory`, `PrincipalAccountFactoryV32`, `DriverPackageStore`, `Stage0StipendVault`, `UnderwritingSlashingVault`, `ExternalGDPAccountant`, `ProofCarryingArtifactRegistry`, `EvolutionaryArchiveRegistry`, `ReplicationBountyMarket`, `CloudLabMilestoneEscrow`, `SovereignIPRoyaltyVault`, `ResearchSandboxRegistry`, `PnLRevenueSplitter`, `AtomicSubcontractEscrow`) can be constructor-wired directly to `PrincipalEvolutionGovernor v3.3`.
2. **Stateful / Identity-Bearing Contracts (Zero-Loss Preservation):**
   - `ERC8004IdentityRegistry` (`0xa9de…1EA5`, holding live Principals `#1`–`#10+`), `TEEAttestationValidator` (`0x589b…24a5`), `IntelTDXDCAPVerifier` (`0xaAAa…930`), `NotarizedRegistry` (`0xe3Ed…71fe`), `OSTreasuryRouter` (`0x18A0…B072`), and `ExternalLiquidityBridgeDriver` (`0x941B…8614`).
   - Migration preserves all `agentId`s, `agentUri`s, and `0xE253…06ba` delegated accounts either via non-breaking `v3.3` identity bridge/mirroring or explicit owner-signed `transferOwnership` / `setPendingGovernance` handoff to `Governor v3.3` without resetting `nextAgentId()` or clobbering `StateAnchor`.

---

## 2. Milestone 2 — Thermodynamic & Compute Resource Clearing Layer (`#600`, `#621`, `#626`, `#627`)
- **Metered Compute (`#621`, `#626`):** `IComputeClearingMarket` — `listComputeCapacity(gpuModelHash, vramGb, watts, pricePerSecUsdg6)`, `reserveComputeEpoch(listingId, durationSec)`, `settleComputeEpoch(epochId, attestedFlops, joulesConsumed)` with `300 bps` `OSTreasuryRouter` cut.
- **Metered Bandwidth (`#627`):** `IBandwidthClearing` — signed egress/ingress byte proofs settled via `X402SettlementProofDriver` (`0x4766f817` / `0x0d0b57df`).
- **Thermal & Power Telemetry (`#600`):** `ThermodynamicClearanceQuote` schema (`watts`, `durationSec`, `joules`, `coolingHeadroomKw`, `carbonOrGridSourceHash`) feeding `PrincipalRiskKernel` P&L survival watchdogs (`netRevenueUsdg6 > inferenceBurnUsdg6 + energyCostUsdg6`).

## 3. Milestone 3 — Lights-Out Vericoding & Self-Driving Labs (`#630`–`#632`)
- **Sandboxed Formal Runner:** Upgrade `proof-checker-worker.mjs` from `UNVERIFIED` fail-closed stub to a deterministic, network-isolated Lean 4 / Z3 runner container producing signed `{ artifactDigest, leanDigest, z3Status, verifierStatus: "PROVED" }` bundles anchored on `ProofCarryingArtifactRegistry` (`0x0aB0…da3D`).
- **Reproducible Lab & IP Streaming (`#630`–`#632`):** Typed assay telemetry (`CloudLabMilestoneEscrow`), adversarial replication bounties (`ReplicationBountyMarket`), and continuous metered IP royalty streams (`SovereignIPRoyaltyVault`).

## 4. Milestone 4 — Zero-Trust Immune System & Substrate Sovereignty
- **Automated Pre-Expiry TEE Renewal (`daemon.mjs`):** Background renewal watchdog querying `TEEAttestationValidator.attestationExpiresAt(agentId)` and submitting fresh TDX quotes `>= 7 days` before expiry (eliminating manual renewal cliffs such as Principal `#2`'s Jan 24 expiry).
- **Dead-Man Zeroization & Quarantine:** Hardware-attested cryptographic zeroization switch on compromised chassis (`revokeChassisLease` + key wipe) with instant `StateAnchor` branch failover.
- **Continuous Bonded Red-Team Market & Decentralized Discovery:** Perpetual funded anomaly bounties (`ReplicationBountyMarket`) and multi-host/multi-RPC IPFS/ENS discovery eliminating single-domain dependence.
