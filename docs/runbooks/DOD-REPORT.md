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

## 3. Windows x64 0.2.0 Delivery

### S22.2 Installer and payload verification

| Check | Evidence or result |
| --- | --- |
| Desktop manifest, packaged app manifest, installer filename and NSIS `DisplayVersion` agree | `scripts/package-win-exe.spec.ts` verifies version `0.2.0` |
| Payload layout and required inputs | The same suite verifies copy fidelity and missing-input errors for the Electron entry points, renderer, Host entry point, web SPA, notices, MCP catalog and four ponytail skills with their license |
| Local toolchain configuration | The same suite verifies canonical and legacy variables and checks the diagnostics for missing or invalid paths |
| Frozen source snapshot and installation toolchain versions | Pending. Record the Git SHA and the Electron x64 and NSIS versions used for the release build |
| Installer, portable executable and checksum manifest | Pending. Record SHA-256 for `Tzs-Setup-0.2.0-x64.exe`, `win-unpacked/Tzs.exe` and `SHA256SUMS.txt`. Compare the two executable hashes with the manifest |
| Payload from the release snapshot | Pending. In an isolated directory with no workspace `node_modules`, compare the unpacked Host entry point, Electron bundles, renderer and web files with the build outputs. Compare `resources/presets` and `resources/THIRD_PARTY_NOTICES.md` with the snapshot, then verify `resources/app/package.json` declares `0.2.0` |
| 0.1.0 upgrade and rollback sample | Pending. Record the retained installer's location and SHA-256 |

Configure `TZS_ELECTRON_PATH` and `TZS_MAKENSIS_PATH` on the frozen Windows checkout. Run `pnpm run package:win` for an offline test candidate. Packaging writes its outputs under `apps/desktop/dist/`.

On the signing host, also configure `TZS_SIGNTOOL_PATH` with the Windows SDK SignTool path, `TZS_SIGN_CERT_SHA1` with the publisher certificate thumbprint from the running account's `CurrentUser\My` store, and `TZS_SIGN_TIMESTAMP_URL` with the publisher's RFC 3161 timestamp endpoint. Run `pnpm run package:win --release`. The packager signs and verifies `Tzs.exe` before NSIS embeds it, then signs and verifies the installer. It writes the final hashes only after both signatures and timestamps verify. Archive the signing log and repeat the eight Windows checks and the §12.5 measurements on that same signed installer. Record the evidence in [the S22.2 acceptance log](../acceptance/tzs-spec-19-s22-2.txt).

### S22.3 Clean Windows x64 acceptance

Test machine, SSD, source snapshot, installer SHA-256, operator and evidence directory are pending.

| Step | Evidence to capture | Result |
| --- | --- | --- |
| 1. Install | Install path, shortcuts and registry `DisplayVersion` | Pending |
| 2. First launch on a clean account | IPC handshake, boot graph, first submission and window title | Pending |
| 3. OFM label | Model list and channel label beside input | Pending |
| 4. WorkBuddy | Real OAuth, model selection, quota badge, `active` and `generation` | Pending |
| 5. Context compaction | `/compact` trace, next turn, checkpoint, ledger and retained markers | Pending |
| 6. Ponytail mode | Prompt assembly before and after `/ponytail off` | Pending |
| 7. Close window | Active assignment stays in tray. Idle exit releases the SQLite directory lock | Pending |
| 8. Host crash recovery | Restart attempts, restored session and orchestration, and `Residual` record | Pending |

The 0.1.0 → 0.2.0 upgrade and rollback drill is pending. Record the isolated profile baseline SHA, migration and readability results, rollback logs and the `D-3` data protection evidence.

### S22.3 Measured release thresholds

| Metric | Threshold | Raw evidence and result |
| --- | --- | --- |
| Consecutive plugin installations | At least 9 of 10 successful | Pending. Record all 10 outcomes |
| Deduplicated first-screen JavaScript | At most 6,000,000 bytes | Pending. Record URLs and decompressed sizes through first interaction |
| Cold startup | At most 4.000 s in each of 3 SSD runs | Pending. Record each duration through Host handshake and first available submission |
| Token reduction after compaction | At least 30% before rounding | Pending. Record model, initial and final token counts |
| 13-gate CI duration | At most 12 minutes on Ubuntu and on Windows | Pending. Link both original S22.1 timing logs |

---

## 4. Remaining External Release Engineering Steps (Outside In-Repo Test Harness)

The following `§13` T8 release-packaging milestones require external CI infrastructure and signing secrets that are intentionally not checked into source control:

1. **Electron Desktop Application Packaging & Binary Bundling**:
   - Assemble the Electron Shell + compiled `@tzs/api` Host + built `@tzs/panel` renderer bundle into platform installers (Windows `.exe`/`.msi`, macOS `.dmg`/`.app`, Linux `.AppImage`/`.deb`) in the release CI pipeline.
2. **OS Code-Signing Certificates & Notarization in CI**:
   - Windows Authenticode certificate signing (EV/OV via CI HSM/KMS) for installer and executable verification.
   - macOS Developer ID Application certificate signing and Apple notarization (`notarytool`) with stapled tickets.
   - Artifact SHA-256 checksums and clean-machine installation smoke tests across target OSes.
