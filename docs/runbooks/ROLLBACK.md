# Tzs Database Backup & Rollback Runbook

This runbook documents the exact procedures for taking online SQLite snapshots, rolling back the Tzs orchestration database under both `§11.5` modes (`clean` and `reconcile`), and recovering from schema version refusals.

## 1. Prerequisites & Invariants

- **Database file**: `<state-dir>/orchestrator.sqlite` (SQLite WAL mode, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, current schema version `11`).
- **Single-Host lock**: `<state-dir>/orchestrator.lock` (managed via `proper-lockfile`). `scripts/db-rollback.ts` acquires this lock with `--wait-ms 0` by default and fails fast if a Host process is still running.
- **Never copy SQLite files manually while WAL is active**: Always use `scripts/db-backup.ts` (which uses SQLite `VACUUM INTO` via `snapshotDatabase`) so WAL frames are consistently consolidated into a standalone snapshot file.
- **Never overwrite newer domain writes blindly**: When newer writes exist after the snapshot timestamp, `§11.5` mandates `--mode reconcile` rather than overwriting the live database with an older backup.

---

## 2. Online Consistent Backup (`scripts/db-backup.ts`)

Take a backup before every upgrade, migration, or maintenance window. Safe to run while the Host is online.

```bash
pnpm exec tsx scripts/db-backup.ts \
  --dir <state-dir> \
  [--output <snapshot-dir>] \
  [--keep <count>]
```

| Flag | Required | Default | Description |
| --- | --- | --- | --- |
| `--dir <path>` | Yes | — | State directory holding `orchestrator.sqlite` |
| `--output <path>` | No | `<state-dir>/snapshots` | Directory where snapshots are written |
| `--keep <n>` | No | `8` | Positive integer number of newest snapshots to retain |
| `-h, --help` | No | — | Print CLI usage |

Expected output:

```text
db-backup: wrote <snapshot-dir>/orchestrator-<timestamp>.sqlite (retained <n> snapshot(s))
```

Verify the snapshot file exists and is non-empty before proceeding with an upgrade.

---

## 3. Pre-Rollback Checklist (Both Modes)

1. **Stop the running Host cleanly** (send `SIGTERM` / `SIGINT` or quit from the Desktop tray) so no active writes or periodic `Passes` loops hold `<state-dir>/orchestrator.lock`.
2. **Confirm no active Host holds the directory lock**:
   - If you run `scripts/db-rollback.ts` while a Host is still live, it will immediately fail with `DirectoryLockedError` (`code: state-directory-locked`).
   - If the previous Host was hard-killed (`SIGKILL` / power loss), wait for the 30-second stale lock window (`DEFAULT_STALE_MS = 30000`) or pass `--wait-ms 35000`.
3. **Identify the target snapshot**:
   Locate the verified pre-migration snapshot file under `<state-dir>/snapshots/` (or your `--output` directory).

---

## 4. Rollback Mode A — Clean Restore (No Newer Domain Writes, `§11.5`)

Use `--mode clean` **only** when no newer domain writes (`ticket`, `assignment`, `delivery`, `trigger`, `finding`, `intervention`, `outbox`, `residual`, `domain_event`) have been committed to the live database since the snapshot was taken.

```bash
pnpm exec tsx scripts/db-rollback.ts \
  --dir <state-dir> \
  --snapshot <path-to-snapshot.sqlite> \
  --mode clean
```

### Guard Behavior

- `restoreSnapshot` verifies the snapshot integrity, schema version (`<= SCHEMA_VERSION`), and compares domain writes against the live database.
- If newer domain writes exist, `--mode clean` **refuses to overwrite** the live database and exits non-zero. Do **not** bypass this guard unless an operator has explicitly archived or reconciled the newer writes; otherwise switch immediately to **Mode B (`--mode reconcile`)**.
- Only when an operator has explicitly authorized discarding newer writes (for example, in a non-production recovery drill), pass `--force`:

```bash
pnpm exec tsx scripts/db-rollback.ts \
  --dir <state-dir> \
  --snapshot <path-to-snapshot.sqlite> \
  --mode clean \
  --force
```

Expected output on success:

```text
db-rollback: restored <state-dir>/orchestrator.sqlite from <snapshot> (mode=clean, newerWrites=0)
```

---

## 5. Rollback Mode B — Reconcile Export (Newer Domain Writes Exist, `§11.5`)

Use `--mode reconcile` whenever the upgraded build accepted new triggers, tickets, decisions, findings, or outbox deliveries before the rollback decision was made.

```bash
pnpm exec tsx scripts/db-rollback.ts \
  --dir <state-dir> \
  --snapshot <path-to-snapshot.sqlite> \
  --mode reconcile \
  [--output <path-to-reconcile.json>]
```

| Flag | Required | Default | Description |
| --- | --- | --- | --- |
| `--dir <path>` | Yes | — | State directory holding `orchestrator.sqlite` |
| `--snapshot <path>` | Yes | — | Baseline snapshot `.sqlite` file to diff against |
| `--mode reconcile` | Yes | `clean` | Activates §11.5 non-destructive reconciliation mode |
| `--output <path>` | No | `<state-dir>/reconcile-<timestamp>.json` | Destination path for deterministic JSON reconciliation export |
| `--wait-ms <ms>` | No | `0` | Milliseconds to wait for single-Host directory lock |

### What `--mode reconcile` Does

1. Acquires the single-Host directory lock (`orchestrator.lock`).
2. Captures an automatic **pre-rollback snapshot** of the current live database before reading diffs.
3. Diffs every tracked domain table (`RECONCILE_TABLES`) between the live database and the target snapshot by each table's domain dedupe key (`(source, thread, external_id)` for triggers, `(channel, external_id)` for outbox, stable primary IDs for tickets/assignments/deliveries/findings/interventions/residuals).
4. Writes a deterministic JSON reconciliation export to `--output` **without overwriting the live database**.

Expected output:

```text
db-rollback: reconciled live database against <snapshot> without overwriting live data
  pre-rollback snapshot: <state-dir>/snapshots/orchestrator-<timestamp>.sqlite
  reconciliation export: <state-dir>/reconcile-<timestamp>.json
  new/modified records: <count>
```

### Operator Follow-Up After Reconcile

1. Inspect the generated `reconcile-<timestamp>.json` file and verify every new or modified record (`ticket`, `trigger`, `outbox`, `finding`, etc.).
2. Preserve the pre-rollback snapshot in durable storage.
3. Either:
   - Keep the live database and fix forward with a patched binary, **or**
   - Restore the baseline snapshot using `--mode clean --force` after explicitly confirming all post-snapshot records in `reconcile-<timestamp>.json` are accounted for and safe to replay/reconcile on the restored build.

---

## 6. Schema Version Refusal Recovery (`§11.5`)

Tzs strictly refuses to silently downgrade or open an incompatible database schema:

| Store | Error Class | Code | Cause | Recovery Action |
| --- | --- | --- | --- | --- |
| Orchestration (`orchestrator.sqlite`) | `DatabaseVersionError` | `db-newer` | Live DB `store.schema` > binary `SCHEMA_VERSION` (`11`) | Start the newer Tzs build, **or** execute Mode A/B rollback against a compatible pre-upgrade snapshot, **or** start with a fresh `--dir` state directory. |
| Orchestration (`orchestrator.sqlite`) | `DatabaseVersionError` | `db-too-old` | Live DB `store.schema` < `OLDEST_SCHEMA` | Export legacy data externally and start a new state directory. |
| Orchestration (`orchestrator.sqlite`) | `DatabaseVersionError` | `db-migration-failed` | Upgrade aborted inside a savepoint transaction (file remains unchanged) | Inspect the error log, fix the environment issue (e.g., disk space/permissions), and retry opening; SQLite DDL statements are idempotent (`IF NOT EXISTS`). |
| AME Memory (`memory.sqlite`) | `MemoryDatabaseVersionError` | `db-newer` / `db-invalid-version` | `PRAGMA user_version` > `AME_SCHEMA_VERSION` (`1`) or invalid | Open with the newer build or restore the matching memory database backup. |

---

## 7. Post-Rollback Verification

After restarting the Host on the restored state directory:

1. Check `/api/v1/health` (requires `X-Tzs-Request: 1` and `Authorization: Bearer <token>`):
   - Confirm `status` is `"ok"` (or only expected optional external CLI checks are `"degraded"`).
   - Confirm `store`, `effects`, and `outbox` checks are `"ok"`.
2. Check `/api/v1/state`:
   - Confirm `version`, `build`, `tickets.byStage`, `queueDepth`, `effects`, `watchdog`, and `residuals` match expectations.
3. Verify schema/format gates in the workspace when validating a release rollback:

```bash
pnpm verify:persistence-format
pnpm run test:contract
```
