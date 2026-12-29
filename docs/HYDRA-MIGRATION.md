# Hydra Folder / Head / Shard Architecture & Migration Guide (`@kloks/hydra`)

## Architecture Overview

`@kloks/hydra` provides the reusable, provider-agnostic TypeScript domain library for the **Folder -> Head -> Shard** storage architecture (with full conceptual and checksum parity against `KloksBLOOD`):

1. **Domain Model (`packages/hydra/src/domain.ts`)**:
   - `HydraFolder`: Logical collection of assets (`git_repository`, `photography`, `documents`, `software_project`, `general_files`, `custom:*`).
   - `HydraHead`: Complete, independently stored representation of a Folder backed by 1+ Shards (`role: 'main' | 'secondary'`).
   - `HydraShard`: Underlying storage resource, non-secret `accountRef`, `namespaceRef`, and normalized `providerFamily` (no hardcoded provider names).
   - `HydraStore`: Enforces Main Head uniqueness, authoritative Main Head reads/writes, explicit Main Head reassignment with stale-promotion guard, and credential-pattern rejection.
2. **Storage Adapter Boundary (`packages/hydra/src/adapter.ts`)**:
   - `HeadStorageAdapter` interface + `MemoryHeadStorageAdapter` reference implementation with deterministic fault injection.
3. **Separated Engines (`packages/hydra/src/engines.ts`)**:
   - **Integrity Engine**: `compareHeadVersions`, `verifyHeadIntegrity`, deterministic `fnv1a64:` manifest checksums.
   - **Synchronization Engine**: `planSync`, `executeSync` (`on_demand` / `scheduled`), `resumeInterruptedSync` strictly flowing `MAIN HEAD -> SECONDARY HEADS` with checkpoint recovery and per-Head failure isolation.
   - **Diversification Engine**: `assessFolderDiversification` (flags single-Head lack of redundancy and same-provider-family Heads even across different accounts) and `DiversificationAdvisor` (emits `pending` recommendations when new providers become available; never creates Heads or copies data without explicit owner approval).

## Removed Obsolete Concepts

The legacy `Hydrive`, `Primary Drive / Mirror Drive`, `Third Mirror`, `Mirror Drive Visualizer`, equal-capacity mirror matching, mirror capacity parity, intra-drive mirroring, fixed mirror counts, and mandatory two-drive provider-family blocking invariants are removed.

## Temporary Compatibility Adapter

`HydriveCompatAdapter` (`packages/hydra/src/compat.ts`) delegates to `HydraStore` without reproducing obsolete mirror invariants.

- **Removal boundary**: `@ultrst-armada/kloks` **`4.0.0`** (`HYDRIVE_COMPAT_REMOVAL_VERSION = '4.0.0'`).
