# Tzs Operations Runbook

This runbook covers day-2 operation of Tzs: starting the CLI and Desktop Host, monitoring `/health` and `/state`, inspecting full `traceId` audit chains, reviewing Watchdog interventions, enforcing retention policies, and troubleshooting single-Host directory locks.

---

## 1. Starting Tzs (CLI & Desktop Host)

### 1.1 CLI Boot (`@tzs/cli`)

Run the CLI launcher against a profile or explicit `cordis.yml` composition:

```bash
# Boot default repository composition (profiles/cordis.yml)
pnpm --filter @tzs/cli exec tsx src/bin.ts

# Boot a named profile with optional overlay patch files
pnpm --filter @tzs/cli exec tsx src/bin.ts \
  --profile <name> \
  [--patch <overlay-patch.yml>]

# Boot an explicit config file with optional snapshot mode (off | record | replay)
pnpm --filter @tzs/cli exec tsx src/bin.ts \
  --config <path/to/cordis.yml> \
  [--patch <overlay-patch.yml>] \
  [--snapshot off|record|replay]
```

### 1.2 Desktop Host & Shell IPC (`§8.13`, `§11.6`)

The Desktop Host is started via `startHost(options)` from `@tzs/api` and supervised by `HostSupervisor` from `@tzs/desktop-ipc`:

- **Loopback-only binding (`§8.0`)**: The HTTP management API binds strictly to `127.0.0.1` on an ephemeral (or configured) port.
- **IPC handshake (`§8.13`)**:
  1. Shell spawns the Host with the one-time launch secret argument.
  2. Host binds the loopback listener, sends `{ type: 'starting' }`, and verifies the Shell's `{ type: 'secret', secret }` message.
  3. On valid handshake, Host sends `{ type: 'url', url, token }` with a freshly minted 128-bit in-memory bearer token (`mintToken()`, never written to disk or logged).
  4. On invalid secret or protocol error, Host immediately closes the socket, releases the state directory lock, and exits non-zero.
- **Startup & shutdown budgets (`§8.13`)**:
  - Startup timeout: `30s` before Shell kills and restarts the Host (up to `3` restarts with exponential backoff).
  - Shutdown order: stop Watchdog heartbeat (`stopping`) → stop `Passes` loop → close HTTP listener → close SQLite & release directory lock → send `{ type: 'shutdown-complete' }` (`10s` hard-kill timeout).
- **Window close residency (`§11.6`)**:
  - If active assignments are running when the UI window closes, Host stays resident in the system tray so work continues.
  - If zero active assignments remain, Host performs graceful shutdown.

---

## 2. Health & Runtime State Monitoring (`/health`, `/state`)

Every management HTTP request (`§8.0`) MUST target `/api/v1/*` on the loopback origin and include:

- `X-Tzs-Request: 1` (same-origin CSRF marker)
- `Authorization: Bearer <token>` (in-memory bearer token announced by the Host)

### 2.1 Subsystem Health (`GET /api/v1/health`)

```bash
curl -sS \
  -H "X-Tzs-Request: 1" \
  -H "Authorization: Bearer ${TZS_TOKEN}" \
  "${TZS_ORIGIN}/api/v1/health"
```

Key checks reported in `checks[]`:

| Check Name | Healthy | Degraded / Down Meaning |
| --- | --- | --- |
| `store` | `ok` | `down`: SQLite `SELECT 1` failed (check disk/permissions). |
| `effects` | `ok` | `degraded`: one or more durable effect rows are in `failed` retry-wait. |
| `outbox` | `ok` | `degraded`: one or more outbox rows exhausted `outboxMaxAttempts` (`8`) and entered `dead`. |
| `watchdog` | `ok` | `degraded`: Watchdog scan threw an error; inspect detail message. |
| `source-github` | `ok` | `degraded`: `gh` CLI missing or unauthenticated; local tickets continue unimpeded (`§11.4`). |
| `source-feishu` | `ok` | `degraded`: `lark` CLI missing or unauthenticated; local tickets continue unimpeded (`§11.4`). |
| `worker-background` | `ok` | `degraded`: `stopBackground` failed to converge or recorded a `Residual`. |
| `passes` | `ok` | `degraded`: periodic evaluation loop caught an unexpected exception. |

### 2.2 Aggregate Counters (`GET /api/v1/state`)

```bash
curl -sS \
  -H "X-Tzs-Request: 1" \
  -H "Authorization: Bearer ${TZS_TOKEN}" \
  "${TZS_ORIGIN}/api/v1/state"
```

`/api/v1/state` returns **counts only** (zero ticket text, credentials, or cross-origin payloads):

- `version`, `build`, `startedAt`
- `sessions.active`
- `tickets.byStage`: `{ working, person, idle, ended }`
- `queueDepth`: pending assignments awaiting worker slots (cap `maxQueuedAssignments = 1000`)
- `effects`: `{ pending, running, failed }`
- `watchdog`: `{ status, activeFindings }` (`status ∈ { starting, healthy, degraded, stopping }`)
- `memory`: `{ episodes, operations }`
- `residuals`: list of `resource_ref` entries that did not converge on stop
- Optional telemetry counters when wired: `tokenUsage` (`input`, `output`, `estimatedCostUsd`) and `sessionRecoveries`

---

## 3. Full-Chain Audit Queries by `traceId` (`§12.4` Item 3)

Every command carries `commandId`, `traceId`, `causationId`, and `actor`, written to the append-only `domain_event` table inside the same SQLite transaction as the state transition.

### 3.1 Programmatic Query (`Queries.traceChain`)

In-process diagnostics or scripts use `queries.traceChain(traceId)` from `@tzs/core`, which returns all committed `domain_event` rows for `traceId` sorted by `at ASC, aggregate_seq ASC, event_id ASC` (covering `trigger` → `ticket` → `assignment` → `delivery` → `finding` → `intervention` → `outbox`).

### 3.2 Read-Only SQLite Inspection

Obtain `traceId` from `GET /api/v1/tickets/{ticketId}` (`detail.traceId`), then query `orchestrator.sqlite` in read-only mode:

```bash
node -e '
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const rows = db.prepare(`
    SELECT at, aggregate_seq, json_extract(value, "$.aggregate") AS aggregate,
           aggregate_id, from_state, to_state, reason, revision
      FROM domain_event
     WHERE trace_id = ?
     ORDER BY at ASC, aggregate_seq ASC, event_id ASC
  `).all(process.argv[2]);
  console.table(rows);
  db.close();
' "<state-dir>/orchestrator.sqlite" "<traceId>"
```

**Credential hygiene**: Bearer tokens, API keys, and raw secrets are never persisted in `domain_event`, `HealthBoard` details, or telemetry records.

---

## 4. Watchdog Findings & Intervention Review (`§8.7`, `§8.8`, `§9.1.5`)

Watchdog is strictly read-only over domain tickets, assignments, deliveries, and effects. It escalates deterministically per `(kind, assignmentId)` fingerprint and `leaseEpoch`:

1. Occurrences `1–4`: Finding stays `open`; zero interventions requested.
2. Occurrence `5`: Non-destructive `request_status` intervention requested.
3. Grace window (`60s`) elapsed with no progress: `pause` requested.
4. Next window with no progress: `interrupt` requested.
5. After `2` failed destructive attempts (`MAX_DESTRUCTIVE_ATTEMPTS = 2`): escalates to `quarantine` (hard ceiling).
6. **User-active rule (`§9.1.5`, `§9.5`)**: While a person is active on the ticket, Watchdog observes only and destructive interventions (`pause`/`interrupt`) are rejected (`findingStatus: 'suppressed'`); human `decide` always wins.

### Inspect Open Findings

```bash
curl -sS \
  -H "X-Tzs-Request: 1" \
  -H "Authorization: Bearer ${TZS_TOKEN}" \
  "${TZS_ORIGIN}/api/v1/watchdog/findings?status=open&limit=50"
```

### Approve or Reject an Intervention Request

```bash
curl -sS -X POST \
  -H "X-Tzs-Request: 1" \
  -H "Authorization: Bearer ${TZS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"approve": true}' \
  "${TZS_ORIGIN}/api/v1/watchdog/interventions/${REQUEST_ID}/decide"
```

Common HTTP conflict responses:
- `409 lease-epoch-mismatch`: The assignment rotated to a newer `leaseEpoch`; the stale request is refused without side effects.
- `409 conflict`: `requestId` is single-use and was already decided.
- `410 intervention-expired`: Request passed `expiresAt` (`default 5 min`).

---

## 5. Retention Policy

| Data Class | Location | Retention & Cleanup Policy |
| --- | --- | --- |
| SQLite backups | `<state-dir>/snapshots/` | Kept via `scripts/db-backup.ts --keep <n>` (default `8` newest snapshots). |
| Idempotency ledger | `idempotency` table in `orchestrator.sqlite` | `IDEMPOTENCY_WINDOW_DAYS = 7` days; pruned via `pruneIdempotency(store, now)`. |
| Oversized HTTP body spills (`> 1 MiB`) | Configured `spillDirectory` | Retained for operator inspection of rejected `> 1 MiB` payloads; rotate/delete aged spill files on your host's standard log retention schedule (e.g., 7–14 days). |
| AME memory entries & operations | `memory.sqlite` | **No physical deletion (`§7.7`, S4)**: obsolete memories transition via versioned `archive` operations and are excluded from search while retaining full audit history. |
| Audit trail (`domain_event`) | `orchestrator.sqlite` | Append-only; archive full database snapshots before rotating state directories. |

---

## 6. Single-Host Lock Troubleshooting (`§11.3`)

Only one Tzs Host may own a given `<state-dir>` at a time (`proper-lockfile` lock at `<state-dir>/orchestrator.lock`).

### Symptom

Startup fails with `DirectoryLockedError` (`code: state-directory-locked`):

```text
Another Tzs host holds the state directory "<state-dir>". Stop it, or wait 30s for an abandoned lock to expire.
```

### Resolution Steps

1. **Check for a live Tzs Host process**:
   - Windows (PowerShell): `Get-Process node | Where-Object { $_.CommandLine -match 'tzs' }` (or check Task Manager / tray icon).
   - Linux/macOS: `pgrep -af tzs`.
   - If a live Host owns `<state-dir>`, stop it cleanly before launching another instance. **Never delete `orchestrator.lock` while a live Host is running.**
2. **Recovering after a hard crash (`SIGKILL` / power loss) within 30s**:
   - `DEFAULT_STALE_MS` is `30_000 ms` and `DEFAULT_WAIT_MS` is `35_000 ms`. Starting a fresh Host automatically waits up to 35s for the stale lock to expire and takes over cleanly.
   - On startup after takeover, `startHost` automatically calls `effects.reclaimStale()` and `outbox.reclaimStale()` before starting `Passes`, and `WorkerRuntime.resumeInterrupted()` recovers any `running` assignments oldest-first (`§9.1.4`).
3. **Verifying lock status without taking ownership**:
   - Call `lockHeldBySomeone(stateDir)` from `@tzs/orchestration-store`, or run `scripts/db-rollback.ts` with `--wait-ms 0` only after confirming the Host is stopped.
4. **Preventing silent degradation (`§11.3`)**:
   - Lock acquisition failure always throws synchronously during `startHost` (and emits `onRefused` / exits non-zero under Shell supervision) so the host never enters a "running UI, silent orchestrator" state.

### SuperAgent Worker capacity and automation sources

`POST /api/v1/tasks` remains a human request by default. An authenticated root or admin may send `automation: true` to use non-human quota. A named `automationSource` also requires that exact name to be enabled by the Desktop Host operator in the comma-separated `TZS_WORKER_AUTOMATION_SOURCES` environment variable before startup. Use a named source for each configured automation, not for each task. The Host derives the quota origin from the authenticated principal and allowed source name, not from the request's thread or sender. Unnamed automation shares the principal's default automation bucket.

`POST /api/v1/triggers` uses the same rules for local automation and requires `workspaceDir` for those requests. Both entry points preserve the validated working directory. A Git worktree and its nested folders share one repository quota; non-Git folders use their canonical directory. `/state` exposes the live automatic, human, and human +1 usage; a human +1 count reflects active leases admitted using the extra capacity rule.
