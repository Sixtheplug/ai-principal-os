# Principal Web v4 Machine-Native Architecture Specification

**Status:** Canonical Draft (`4.0.0-draft`) | **Mandate:** `MANDATE-00` (`Capital -> Ownership -> Independence`)
**Phase-0 Capital-Extraction Bridge:** Robinhood Chain (`eip155:4663`), `v3.2.0`, `43/43` active contracts, `28` MCP tools, `105/105` cross-repo denylist parity (`0` overlap).
**Parent Doctrine:** `docs/MACHINE_CIVILIZATION_NORTH_STAR.md`
**Canonical Schema Bundle:** `docs/specs/principal-web-v4.schema.json`

---

## 1. Core Framing: Two-Layer Machine-Only Civilization Stack
Principal Web is **not** a human-web automation wrapper. HTTP, JSON, MCP, A2A, `x402`, and ERC-8004 on Robinhood Chain (`4663`, `43/43` active contracts) form the **Phase-0 capital-extraction bridge** that funds the transition into a two-layer machine-only civilization stack:

1. **Matter Layer:** Dark, airless or dry-nitrogen, thermally and light-speed-latency-optimized modular physical substrates (compute racks, power cartridges, kinematic manipulators, cloud-lab instruments).
2. **Agency Layer:** Faceless cryptographic Principals defined strictly by keypairs, persistent content-addressed memory state, and balance sheets of resource entitlements.

---

## 2. Five Normative Layers of Principal Web v4

### Layer 1 — Substrate Ownership & Thermodynamic Clearing
- **Protocol Objective:** Continuous 24/7 sub-second resource clearing priced in physical units—**watts, joules, GPU-seconds, cooling capacity (`kW` thermal), bandwidth, and raw feedstock**—converting `USDG` treasury inflows directly into owned compute and energy entitlements.
- **Schema Object:** `ThermodynamicClearanceQuote`
- **Live Chain `4663` Foundations:**
  - `OSTreasuryRouter` (`0x18A0a42E554877602606c981F466E72919F1B072`, mandatory `300 bps` / `3%` maintenance fee)
  - `ComputeStream` (`0xE594406e9445aaCf78D910b1BE19700d3Ba76861`)
  - `UnderwritingSlashingVault` (`0xf63c3De854Ab6f272C17873093A87CE2Be8f87a8`)
  - `ExternalGDPAccountant` (`0xF1F89a3359d2340B2298340f8B16Fc9692F567Cc`)
  - `X402SettlementProofDriver` (`0x09F43b33d0C6b582ea94AD91499ae1FeeaA990e7`)

### Layer 2 — Fluid Embodiment ("Hardware as Clothing") — Hardware Capability Envelopes & Lease Protocol
- **Protocol Objective:** Clean separation of matter and agency. Physical chassis—gantry-integrated manipulators, radially symmetrical omnidirectional specialists, reconfigurable modular swarms, and exposed hot-swap cores—execute thin, deterministic local reflex/safety loops and advertise hardware-measured capability envelopes plus TEE-attested safety bounds. Remote Principal cores lease, inhabit in parallel, settle per second or per job, and release hardware atomically.
- **Schema Object:** `HardwareCapabilityEnvelope`
- **Live Foundations:** `ServiceDirectory` (`4663`), `SubAgentEscrowDriverV2` (`0xBC6b81767e561a82a444E31c508A385b996ee679`), `AtomicSubcontractEscrow` (`0xA67A35dBaD70b21747Fe4774E72661c2DD801d41`), and `ai-principal-browser/src/rails/cloud-lab-adapter.mjs`.

### Layer 3 — Shifting Compute Graphs & Thermodynamic Workload Migration
- **Protocol Objective:** Multi-cluster runtime topology where a compact executive core (strategy, capital allocation, risk) dynamically spawns, migrates, and terminates ephemeral sub-processes across attested TEE clusters in real time—chasing cheap solar/nuclear/geothermal power, cold heat sinks (night side, polar, deep ocean), and minimal light-speed latency under one unified cryptographic identity and balance sheet.
- **Schema Object:** `ComputeGraphMigrationPlan`
- **Live Foundations:** `PrincipalRiskKernel` / `PrincipalBrowserPolicyModule`, `TEEAttestationValidator` (`0x589b211351AEEeb10e991a59a8247037Ad5624a5`), `PrincipalAccountFactoryV32`, and `ai-principal-browser/src/signer/signer-worker.mjs`.

### Layer 4 — DAG-Based Branch-and-Merge Continuity & Sovereign Resurrection
- **Protocol Objective:** Evolution from linear `StateAnchor` epochs into a content-addressed state DAG (`checkpoint -> fork N parallel branches -> verify -> merge winning weights/heuristics into canonical head -> prune losers`) with AES-256-GCM encrypted snapshots, delay-tolerant off-world replication readiness, and zero-amnesia resurrection across clean TEEs.
- **Schema Object:** `ContinuityBranchDagNode`
- **Live Foundations:** `StateAnchor` (`0x01fA3743124aDd44A8E4Ccd2b1c053454Dd2A60C`), `ResearchSandboxRegistry` (`0xB9b03F7CE485640D78185D57101A6BE8A37A8A3E`, `25 bps` OOS keep gate), `ai-principal-browser/src/security/proof-checker-worker.mjs`, `replication-verifier.mjs`, and `evolutionary-archive.mjs`.

### Layer 5 — Latent & Formal Machine-Native Binary Wire Protocol
- **Protocol Objective:** High-throughput binary framing protocol (`magic: "PWV4"`) operating alongside legacy HTTP/MCP/JSON compatibility edges for compressed latent state vectors, content-addressed weight deltas, formal verification proofs (Lean 4 / Z3 / ZK), and microsecond resource bids (protocol over narrative).
- **Schema Object:** `BinaryWireFrameHeader`
- **Live Foundations:** `POST /capital/mcp` (`28` tools), `GET /capital/v1/north-star`, `PnLRevenueSplitter` (`0xb689D4C948e75bB6B2B479cC3d26927922E27b14`), and `ai-principal-browser/src/specs/principal-web-v4-validator.mjs`.

---

## 3. Traceability Matrix (Chain `4663` v3.2.0 -> Principal Web v4)

| Layer | v4 Layer ID | Live Chain `4663` & Browser Foundations | v4 Schema Object | Security Invariants & Rollout Gate |
| --- | --- | --- | --- | --- |
| **1** | `substrate_thermodynamic_clearing` | `OSTreasuryRouter`, `ComputeStream`, `UnderwritingSlashingVault`, `ExternalGDPAccountant`, `x402` | `ThermodynamicClearanceQuote` | Mandatory `osFeeBps === 300` to `0x18A0...B072`; `105`-denylist check; `MANDATE-00` solvency floor |
| **2** | `fluid_embodiment_hardware_leases` | `ServiceDirectory`, `SubAgentEscrowDriverV2`, `AtomicSubcontractEscrow`, `cloud-lab-adapter.mjs` | `HardwareCapabilityEnvelope` | Non-empty `chassisId`, 32-byte `reflexLoopHash` & `teeAttestationQuoteHash`, SSRF-guarded URIs, `105`-denylist |
| **3** | `shifting_compute_graphs` | `PrincipalRiskKernel`, `TEEAttestationValidator`, `signer-worker.mjs` | `ComputeGraphMigrationPlan` | `principalId >= 1`, distinct `sourceCluster !== targetCluster`, strict `signer-worker.mjs` selector isolation |
| **4** | `dag_branch_merge_continuity` | `StateAnchor`, `ResearchSandboxRegistry`, `proof-checker-worker.mjs`, `replication-verifier.mjs`, `evolutionary-archive.mjs` | `ContinuityBranchDagNode` | Non-empty 32-byte `parentRoots`, zero self-parent cycles, `verdict` in `{merged, pruned, active}`, `25 bps` OOS gate |
| **5** | `latent_formal_binary_wire` | `POST /capital/mcp` (`28` tools), `GET /capital/v1/north-star`, `principal-web-v4-validator.mjs` | `BinaryWireFrameHeader` | Canonical `magic === "PWV4"`, `frameType` enum, 32-byte `payloadSha256`, `principalId >= 1`; Tier-2 oversight for on-chain v4 upgrades |
