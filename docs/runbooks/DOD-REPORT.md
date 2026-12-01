# Tzs Definition of Done (DoD) Verification Report (`§12.4`)

This report tracks each of the six `§12.4` Definition of Done criteria against concrete repository test suites, verification scripts, and operational artifacts, and explicitly calls out remaining external release-engineering steps outside the repository test harness.

---

## 1. `§12.4` DoD Checklist

| # | `§12.4` Requirement | Status | Verification Evidence (Files & Gate Commands) |
| --- | --- | --- | --- |
| 1 | **Unit, Contract & Snapshot Lanes Green (`§9` decision tables & `§10` state machines covered)** | Implemented & Verified in Repo | - Unit lane: `pnpm vitest run` (covers `@tzs/core`, `@tzs/contracts`, `@tzs/orchestration-store`, `@tzs/api`, `@tzs/worker-runtime`, `@tzs/sources`, `@tzs/ame-memory`, `@tzs/context-forge`, `@tzs/skills`, `@tzs/mcp-presets`, `@tzs/compat`, `@tzs/outbound-guard`, `@tzs/telemetry`, `@tzs/desktop-ipc`, `@tzs/panel`, `@tzs/cli`).<br>- Contract lane: `pnpm run test:contract` (`packages/orchestration/core/tests/ports.contract.spec.ts`, `packages/platform/app-boot/tests/vendor-artifacts.contract.spec.ts`).<br>- Conformance lane: `pnpm run test:conformance` (`packages/platform/compat/tests/plugin-lifecycle.conformance.spec.ts`, `apps/cli/tests/composition.conformance.spec.ts`).<br>- API & persistence format snapshots: `pnpm verify:cordis-api`, `pnpm verify:persistence-format`.<br>- Typecheck & lint: `pnpm typecheck && pnpm lint`. |
| 2 | **API Integration: Golden Samples A–H & Error Code Matrix** | Implemented & Verified in Repo | - Full `startHost` integration suite covering **all 8 Golden Samples (A–H)**, **`§11.3` Concurrency & Consistency Race Matrix** (concurrent `If-Match` `POST /decide`, dual `startHost` `DirectoryLockedError`, rolled-back `afterCommit`, consumption barrier, stale `leaseEpoch` `409`, human `decide` vs Watchdog `userActive`), and real `WorkerRuntime` / `AmeMemoryStore` / `PluginInstaller` / `GitHubSource` / `LocalSource` / `OutboxService` / `spillDirectory`: `packages/orchestration/api/tests/full-acceptance.spec.ts`.<br>- Core API golden & error envelope tests: `packages/orchestration/api/tests/golden.spec.ts`, `packages/orchestration/api/tests/routes.spec.ts`, `packages/orchestration/api/tests/host.spec.ts`.<br>- Desktop E2E lane: `pnpm test:e2e` (`apps/cli/tests/boot.e2e.spec.ts`). |
| 3 | **Traceability: `traceId` Full-Chain Audit Without Secrets** | Implemented & Verified in Repo | - `Queries.traceChain(traceId)` in `packages/orchestration/core/src/queries.ts`.<br>- Verified end-to-end from `POST /triggers` → `trigger` → `ticket` → `assignment` → `outbox` with chronological ordering and zero bearer/secret leakage in `packages/orchestration/api/tests/full-acceptance.spec.ts`.<br>- Operator query instructions documented in `docs/runbooks/OPERATIONS.md` (§3). |
| 4 | **Observability: Metrics & Health Exposed on `/health` and `/state`** | Implemented & Verified in Repo | - `HealthBoard`, `EffectQueue.stats()`, `OutboxService`, `WatchdogService.heartbeat()`, ticket stage counts, queue depth, residuals, memory stats, and optional `tokenUsage` / `sessionRecoveries` projected by `Queries.health()` and `Queries.state()` (`packages/orchestration/core/src/queries.ts`).<br>- Telemetry redaction & local-only defaults in `packages/platform/telemetry/` and `packages/platform/compat/src/shims.ts`.<br>- Monitoring runbook in `docs/runbooks/OPERATIONS.md` (§2). |
| 5 | **Migrations & Rollback: Schema 11 Idempotent, Reject-Newer-DB, Clean & Reconcile Rollback** | Implemented & Verified in Repo | - Schema `11` idempotent DDL, `DatabaseVersionError` (`db-newer` / `db-too-old`), directory locking, `snapshotDatabase`, `restoreSnapshot` (`clean`), and `reconcileRollback` (`reconcile`) in `packages/orchestration/store/`.<br>- Standalone CLIs: `scripts/db-backup.ts` and `scripts/db-rollback.ts`.<br>- Operational rollback procedures & schema-refusal recovery documented in `docs/runbooks/ROLLBACK.md`. |
| 6 | **Naming Gate & Third-Party License Notices** | Implemented & Verified in Repo | - Naming / identity gate: `pnpm check:identity` (`node tools/identity/gate.mjs .`) — 0 hits across product code and runbooks.<br>- Third-party notices generator & CI check: `pnpm gen:third-party-notices`, `pnpm verify:third-party-notices` (`scripts/gen-third-party-notices.ts`, `scripts/gen-third-party-notices.spec.ts`). |

---

## 2. Standard Verification Command Sequence (`§12.3`)

Run the full acceptance gate set from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint
pnpm vitest run
pnpm run test:contract
pnpm verify:cordis-api
pnpm verify:persistence-format
pnpm run test:conformance
pnpm verify:third-party-notices
node tools/identity/gate.mjs .
pnpm test:e2e
```

---

## 3. Remaining External Release Engineering Steps (Outside In-Repo Test Harness)

The following `§13` T8 release-packaging milestones require external CI infrastructure and signing secrets that are intentionally not checked into source control:

1. **Electron Desktop Application Packaging & Binary Bundling**:
   - Assemble the Electron Shell + compiled `@tzs/api` Host + built `@tzs/panel` renderer bundle into platform installers (Windows `.exe`/`.msi`, macOS `.dmg`/`.app`, Linux `.AppImage`/`.deb`) in the release CI pipeline.
2. **OS Code-Signing Certificates & Notarization in CI**:
   - Windows Authenticode certificate signing (EV/OV via CI HSM/KMS) for installer and executable verification.
   - macOS Developer ID Application certificate signing and Apple notarization (`notarytool`) with stapled tickets.
   - Artifact SHA-256 checksums and clean-machine installation smoke tests across target OSes.
