/**
 * Standalone SQLite persistence and in-process pub/sub event bus for Coding Agent runs.
 *
 * Stored in `<stateDir>/agent-runs.sqlite` — intentionally separate from `orchestrator.sqlite`
 * so Schema v11 (`verify:persistence-format`) remains untouched while capturing per-ticket
 * workspace/model bindings, structured tool-call timelines, default LLM settings, and
 * real-time SSE events.
 * @module @tzs/worker-runtime/run-store
 */

import { chmodSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { WorkerPermissionPreset } from './preset.ts'
import type { CanonicalEffort } from '@tzs/llm'
import { redactUnknown } from '@tzs/outbound-guard'
import type {
  ModelBindingSource,
  ModelSelection,
  SuperAgentModelDefault,
  TicketModelSnapshot,
} from './model-binding.ts'

/** Current schema version of `agent-runs.sqlite`. */
// Version 1 databases predate workspace_registry. Reapply the idempotent DDL on upgrade.
export const AGENT_RUNS_SCHEMA_VERSION = 3
const WORKSPACE_IDENTITY_KEY_PREFIX = 'workspace.identity/'

/** Event categories emitted during a Coding Agent run. */
export const AGENT_RUN_EVENT_KINDS = [
  'run-started',
  'step-started',
  'text-delta',
  'reasoning-delta',
  'context-usage',
  'tool-start',
  'tool-output',
  'tool-end',
  'steer-received',
  'compaction',
  'run-finished',
  'run-cancelled',
  'run-failed',
] as const

/** One Coding Agent run event category. */
export type AgentRunEventKind = (typeof AGENT_RUN_EVENT_KINDS)[number]

/** Per-ticket workspace and LLM execution binding stored outside `orchestrator.sqlite`. */
export interface TicketExecutionConfig {
  readonly ticketId: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: CanonicalEffort
  readonly maxSteps: number
  readonly permissionPreset?: WorkerPermissionPreset
  readonly createdAt: string
  readonly updatedAt: string
}

/** Input to {@link AgentRunStore.setTicketConfig}. */
export interface SetTicketExecutionConfigInput {
  readonly ticketId: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: CanonicalEffort
  readonly maxSteps?: number
  readonly permissionPreset?: WorkerPermissionPreset
}

/** Default LLM route/model preference persisted in `runtime_setting`. */
export interface DefaultLlmConfig {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: CanonicalEffort
}

/** One persisted user-registered workspace directory in `agent-runs.sqlite`. */
export interface WorkspaceEntry {
  readonly path: string
  readonly name: string
  readonly addedAt: string
  readonly lastUsedAt: string
}

/** One persisted and broadcast Coding Agent run event. */
export interface AgentRunEvent {
  readonly seq: number
  readonly ticketId: string
  readonly assignmentId: string
  readonly kind: AgentRunEventKind
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at: string
}

/** Input to {@link AgentRunStore.appendEvent}. */
export interface AppendAgentRunEventInput {
  readonly ticketId: string
  readonly assignmentId: string
  readonly kind: AgentRunEventKind
  readonly step: number
  readonly payload: Readonly<Record<string, unknown>>
  readonly at?: string
}

/** Listener notified whenever a new {@link AgentRunEvent} is appended for a ticket. */
export type AgentRunEventListener = (event: AgentRunEvent) => void

interface TicketConfigRow {
  readonly ticket_id: string
  readonly workspace_dir: string
  readonly provider: string
  readonly model_id: string
  readonly reasoning_effort: string | null
  readonly max_steps: number
  readonly permission_preset: WorkerPermissionPreset | null
  readonly created_at: string
  readonly updated_at: string
}

interface RunEventRow {
  readonly seq: number
  readonly ticket_id: string
  readonly assignment_id: string
  readonly kind: string
  readonly step: number
  readonly payload: string
  readonly at: string
}

const DEFAULT_MAX_STEPS = 48
const SETTING_KEY_DEFAULT_LLM = 'default_llm'
const SETTING_KEY_SUPERAGENT_DEFAULT_LLM = 'superagent_default_llm'
const SETTING_KEY_SUPERAGENT_MIGRATION_DONE = 'superagent_default_migration_done'
const SETTING_KEY_TICKET_MODEL_SNAPSHOT_PREFIX = 'ticket_model_snapshot/'
const MODEL_BINDING_SOURCES: ReadonlySet<string> = new Set<ModelBindingSource>([
  'ticket_override',
  'superagent_default',
  'legacy_default',
  'system_fallback',
])

const AGENT_RUNS_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS ticket_execution_config (
    ticket_id TEXT PRIMARY KEY,
    workspace_dir TEXT NOT NULL,
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    reasoning_effort TEXT,
    max_steps INTEGER NOT NULL CHECK (max_steps >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS run_event (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    step INTEGER NOT NULL CHECK (step >= 0),
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS runtime_setting (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL CHECK (json_valid(value)),
    updated_at TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS workspace_registry (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    added_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX IF NOT EXISTS run_event_ticket_seq ON run_event (ticket_id, seq ASC)',
]

/**
 * Durable SQLite store + real-time pub/sub event bus for Coding Agent execution state.
 */
export class AgentRunStore {
  readonly db: DatabaseSync
  private readonly listeners = new Map<string, Set<AgentRunEventListener>>()
  private readonly clock: () => number
  private closed = false

  constructor(path: string, options: { readonly now?: () => number } = {}) {
    this.clock = options.now ?? Date.now
    const isMemory = path === ':memory:'
    if (!isMemory) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(path)
    try {
      if (!isMemory) {
        chmodSync(path, 0o600)
      }
      this.db.exec('PRAGMA journal_mode = WAL')
      this.db.exec('PRAGMA synchronous = FULL')
      const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
      const version = row?.user_version ?? 0
      if (version < AGENT_RUNS_SCHEMA_VERSION) {
        this.db.exec('BEGIN')
        try {
          for (const stmt of AGENT_RUNS_DDL) {
            this.db.exec(stmt)
          }
          const configColumns = this.db.prepare('PRAGMA table_info(ticket_execution_config)').all()
          if (!configColumns.some(column => column['name'] === 'permission_preset')) {
            this.db.exec(`ALTER TABLE ticket_execution_config ADD COLUMN permission_preset TEXT
              CHECK (permission_preset IN ('read-only', 'workspace-write'))`)
          }
          this.db.exec(`PRAGMA user_version = ${String(AGENT_RUNS_SCHEMA_VERSION)}`)
          this.db.exec('COMMIT')
        } catch (error) {
          this.db.exec('ROLLBACK')
          throw error
        }
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** Persist or update the workspace and LLM model binding for `ticketId`. */
  setTicketConfig(input: SetTicketExecutionConfigInput): TicketExecutionConfig {
    const nowIso = new Date(this.clock()).toISOString()
    const maxSteps = Math.max(1, Math.min(100, Math.floor(input.maxSteps ?? DEFAULT_MAX_STEPS)))
    const existing = this.getTicketConfig(input.ticketId)
    const createdAt = existing?.createdAt ?? nowIso
    const permissionPreset = existing === undefined ? input.permissionPreset : existing.permissionPreset
    this.db
      .prepare(
        `INSERT INTO ticket_execution_config
           (ticket_id, workspace_dir, provider, model_id, reasoning_effort, max_steps, permission_preset, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET
           workspace_dir = excluded.workspace_dir,
           provider = excluded.provider,
           model_id = excluded.model_id,
           reasoning_effort = excluded.reasoning_effort,
           max_steps = excluded.max_steps,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.ticketId,
        input.workspaceDir,
        input.provider,
        input.modelId,
        input.reasoningEffort ?? null,
        maxSteps,
        permissionPreset ?? null,
        createdAt,
        nowIso,
      )
    return {
      ticketId: input.ticketId,
      workspaceDir: input.workspaceDir,
      provider: input.provider,
      modelId: input.modelId,
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      maxSteps,
      ...(permissionPreset === undefined ? {} : { permissionPreset }),
      createdAt,
      updatedAt: nowIso,
    }
  }

  /** Read the workspace and LLM binding for `ticketId`, or `undefined` when unbound. */
  getTicketConfig(ticketId: string): TicketExecutionConfig | undefined {
    const row = this.db
      .prepare(
        `SELECT ticket_id, workspace_dir, provider, model_id, reasoning_effort, max_steps, permission_preset, created_at, updated_at
           FROM ticket_execution_config
          WHERE ticket_id = ?`,
      )
      .get(ticketId) as TicketConfigRow | undefined
    if (row === undefined) return undefined
    return {
      ticketId: row.ticket_id,
      workspaceDir: row.workspace_dir,
      provider: row.provider,
      modelId: row.model_id,
      ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort as CanonicalEffort }),
      maxSteps: Number(row.max_steps),
      ...(row.permission_preset === null ? {} : { permissionPreset: row.permission_preset }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** Read all persisted ticket->workspace/model bindings ordered by `updated_at DESC`. */
  listTicketConfigs(): TicketExecutionConfig[] {
    const rows = this.db
      .prepare(
        `SELECT ticket_id, workspace_dir, provider, model_id, reasoning_effort, max_steps, permission_preset, created_at, updated_at
           FROM ticket_execution_config
          ORDER BY updated_at DESC`,
      )
      .all() as unknown as TicketConfigRow[]
    return rows.map((row) => ({
      ticketId: row.ticket_id,
      workspaceDir: row.workspace_dir,
      provider: row.provider,
      modelId: row.model_id,
      ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort as CanonicalEffort }),
      maxSteps: Number(row.max_steps),
      ...(row.permission_preset === null ? {} : { permissionPreset: row.permission_preset }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  /** List user-registered workspace folders ordered by most recently used. */
  listWorkspaces(): WorkspaceEntry[] {
    const rows = this.db
      .prepare(
        `SELECT path, name, added_at, last_used_at
           FROM workspace_registry
          ORDER BY last_used_at DESC`,
      )
      .all() as unknown as Array<{
        readonly path: string
        readonly name: string
        readonly added_at: string
        readonly last_used_at: string
      }>
    return rows.map((row) => ({
      path: row.path,
      name: row.name,
      addedAt: row.added_at,
      lastUsedAt: row.last_used_at,
    }))
  }

  /** Register or touch a workspace folder in `workspace_registry`. */
  addWorkspace(workspacePath: string, name?: string): WorkspaceEntry {
    const nowIso = new Date(this.clock()).toISOString()
    const cleanPath = workspacePath.trim()
    const existing = this.db
      .prepare('SELECT path, name, added_at FROM workspace_registry WHERE path = ?')
      .get(cleanPath) as { readonly path: string; readonly name: string; readonly added_at: string } | undefined
    const derivedName =
      name !== undefined && name.trim().length > 0
        ? name.trim()
        : existing?.name ?? (cleanPath.replace(/[\\/]+$/u, '').split(/[\\/]/u).filter(Boolean).at(-1) || cleanPath)
    const addedAt = existing?.added_at ?? nowIso
    this.db
      .prepare(
        `INSERT INTO workspace_registry (path, name, added_at, last_used_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           name = excluded.name,
           last_used_at = excluded.last_used_at`,
      )
      .run(cleanPath, derivedName, addedAt, nowIso)
    return {
      path: cleanPath,
      name: derivedName,
      addedAt,
      lastUsedAt: nowIso,
    }
  }

  /** Resolve or create a durable RPC identity for the existing path-keyed registry. */
  registerWorkspaceIdentity(path: string): { workspace: WorkspaceEntry; workspaceId: string; created: boolean } {
    return this.withWorkspaceIdentityTransaction(() => {
      const existing = this.listWorkspaces().find(workspace => workspace.path === path)
      const workspace = existing ?? this.addWorkspace(path)
      const key = WORKSPACE_IDENTITY_KEY_PREFIX + workspace.path
      let workspaceId = this.getSetting<string>(key)
      if (workspaceId === undefined) {
        workspaceId = randomUUID()
        this.setSetting(key, workspaceId)
      }
      return { workspace, workspaceId, created: existing === undefined }
    })
  }

  /** An identity is valid only while its canonical workspace registration still exists. */
  workspacePathFromId(workspaceId: string): string | undefined {
    const row = this.db.prepare(
      'SELECT workspace.path FROM workspace_registry AS workspace '
      + 'JOIN runtime_setting AS identity ON identity.key = ? || workspace.path WHERE identity.value = ?',
    ).get(WORKSPACE_IDENTITY_KEY_PREFIX, JSON.stringify(workspaceId)) as { path: string } | undefined
    return row?.path
  }

  /** Remove a workspace registration and its RPC identity, retaining the files on disk. */
  removeWorkspace(workspacePath: string): boolean {
    const path = workspacePath.trim()
    return this.withWorkspaceIdentityTransaction(() => {
      const res = this.db.prepare('DELETE FROM workspace_registry WHERE path = ?').run(path)
      this.db.prepare('DELETE FROM runtime_setting WHERE key = ?').run(WORKSPACE_IDENTITY_KEY_PREFIX + path)
      return Number(res.changes) > 0
    })
  }

  private withWorkspaceIdentityTransaction<T>(operation: () => T): T {
    this.db.exec('SAVEPOINT workspace_identity')
    try {
      const result = operation()
      this.db.exec('RELEASE workspace_identity')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK TO workspace_identity')
      this.db.exec('RELEASE workspace_identity')
      throw error
    }
  }

  /** Read a JSON setting from `runtime_setting`. */
  getSetting<T>(key: string): T | undefined {
    const row = this.db
      .prepare('SELECT value FROM runtime_setting WHERE key = ?')
      .get(key) as { value?: string } | undefined
    if (row?.value === undefined) return undefined
    try {
      return JSON.parse(row.value) as T
    } catch {
      return undefined
    }
  }

  /** Persist a JSON setting in `runtime_setting`. */
  setSetting(key: string, value: unknown): void {
    const nowIso = new Date(this.clock()).toISOString()
    this.db
      .prepare(
        `INSERT INTO runtime_setting (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso)
  }

  /** Read persisted default LLM selection, if explicitly configured by the user. */
  getDefaultLlmConfig(): DefaultLlmConfig | undefined {
    const row = this.db
      .prepare('SELECT value FROM runtime_setting WHERE key = ?')
      .get(SETTING_KEY_DEFAULT_LLM) as { value?: string } | undefined
    if (row?.value === undefined) return undefined
    try {
      const parsed = JSON.parse(row.value) as Partial<DefaultLlmConfig>
      if (typeof parsed.provider !== 'string' || typeof parsed.modelId !== 'string') {
        return undefined
      }
      return {
        provider: parsed.provider,
        modelId: parsed.modelId,
        ...(parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort }),
      }
    } catch {
      return undefined
    }
  }

  /** Persist default LLM selection (`provider`, `modelId`, optional `reasoningEffort`). */
  setDefaultLlmConfig(config: DefaultLlmConfig): DefaultLlmConfig {
    const nowIso = new Date(this.clock()).toISOString()
    const payload: DefaultLlmConfig = {
      provider: config.provider.trim(),
      modelId: config.modelId.trim(),
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    }
    this.db
      .prepare(
        `INSERT INTO runtime_setting (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(SETTING_KEY_DEFAULT_LLM, JSON.stringify(payload), nowIso)
    return payload
  }

  /**
   * Read the SuperAgent default model, which is independent of Direct Chat's `default_llm`.
   * @returns the persisted default, or `undefined` before the first migration/explicit set.
   */
  getSuperAgentDefaultLlmConfig(): SuperAgentModelDefault | undefined {
    const stored = this.getSetting<SuperAgentModelDefault>(SETTING_KEY_SUPERAGENT_DEFAULT_LLM)
    if (stored === undefined || typeof stored.provider !== 'string' || typeof stored.modelId !== 'string') {
      return undefined
    }
    if (stored.provider.trim().length === 0 || stored.modelId.trim().length === 0) return undefined
    return {
      provider: stored.provider,
      modelId: stored.modelId,
      ...(stored.reasoningEffort === undefined ? {} : { reasoningEffort: stored.reasoningEffort }),
      updatedAt: stored.updatedAt,
      ...(stored.migratedFrom === undefined ? {} : { migratedFrom: stored.migratedFrom }),
    }
  }

  /** Persist the SuperAgent default model; Direct Chat's shared default is untouched. */
  setSuperAgentDefaultLlmConfig(
    config: ModelSelection & { readonly migratedFrom?: 'direct_chat_default' },
  ): SuperAgentModelDefault {
    const payload: SuperAgentModelDefault = {
      provider: config.provider.trim(),
      modelId: config.modelId.trim(),
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
      updatedAt: new Date(this.clock()).toISOString(),
      ...(config.migratedFrom === undefined ? {} : { migratedFrom: config.migratedFrom }),
    }
    this.setSetting(SETTING_KEY_SUPERAGENT_DEFAULT_LLM, payload)
    return payload
  }

  /**
   * Return the SuperAgent default, copying the pre-35 shared default exactly once.
   *
   * The migration is written back with `migratedFrom: direct_chat_default`, so a later
   * Direct Chat model change cannot move SuperAgent tickets created from now on.
   * @param legacyDefault - the shared default to copy when no SuperAgent default exists.
   * @returns the effective default plus the source that supplied it.
   */
  ensureSuperAgentDefaultLlmConfig(legacyDefault?: ModelSelection): {
    readonly config: SuperAgentModelDefault
    readonly source: 'superagent_default' | 'legacy_default'
    readonly migrated: boolean
  } | undefined {
    const existing = this.getSuperAgentDefaultLlmConfig()
    if (existing !== undefined) {
      return { config: existing, source: 'superagent_default', migrated: false }
    }
    if (legacyDefault === undefined || this.getSetting<boolean>(SETTING_KEY_SUPERAGENT_MIGRATION_DONE) === true) return undefined
    const config = this.setSuperAgentDefaultLlmConfig({ ...legacyDefault, migratedFrom: 'direct_chat_default' })
    this.setSetting(SETTING_KEY_SUPERAGENT_MIGRATION_DONE, true)
    return { config, source: 'legacy_default', migrated: true }
  }

  /** Seal the one-time migration at startup, even on an installation with no saved model. */
  initializeSuperAgentDefaultLlmConfig(): void {
    if (this.getSetting<boolean>(SETTING_KEY_SUPERAGENT_MIGRATION_DONE) === true) return
    this.ensureSuperAgentDefaultLlmConfig(this.getDefaultLlmConfig())
    if (this.getSetting<boolean>(SETTING_KEY_SUPERAGENT_MIGRATION_DONE) !== true) {
      this.setSetting(SETTING_KEY_SUPERAGENT_MIGRATION_DONE, true)
    }
  }

  /** Persist the immutable model snapshot written when a ticket is created. */
  setTicketModelSnapshot(ticketId: string, snapshot: TicketModelSnapshot): void {
    this.setSetting(SETTING_KEY_TICKET_MODEL_SNAPSHOT_PREFIX + ticketId, snapshot)
  }

  /**
   * Read the ticket's model snapshot. Rows created before 35号方案 have no snapshot row;
   * those are reported as `legacy_default` with the binding time as `boundAt`.
   */
  getTicketModelSnapshot(ticketId: string): TicketModelSnapshot | undefined {
    const stored = this.getSetting<TicketModelSnapshot>(SETTING_KEY_TICKET_MODEL_SNAPSHOT_PREFIX + ticketId)
    if (stored !== undefined && typeof stored.provider === 'string' && typeof stored.modelId === 'string'
      && typeof stored.boundAt === 'string' && MODEL_BINDING_SOURCES.has(stored.source)) {
      return stored
    }
    const config = this.getTicketConfig(ticketId)
    if (config === undefined) return undefined
    return {
      provider: config.provider,
      modelId: config.modelId,
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
      source: 'legacy_default',
      boundAt: config.createdAt,
    }
  }

  /**
   * Append a redacted run event to SQLite and broadcast it to live subscribers for `ticketId`.
   * @param input - event metadata and JSON-serializable payload.
   * @returns persisted event with assigned monotonic `seq`.
   */
  appendEvent(input: AppendAgentRunEventInput): AgentRunEvent {
    if (this.closed) {
      return {
        seq: 0,
        ticketId: input.ticketId,
        assignmentId: input.assignmentId,
        kind: input.kind,
        step: input.step,
        payload: {},
        at: input.at ?? new Date(this.clock()).toISOString(),
      }
    }
    const at = input.at ?? new Date(this.clock()).toISOString()
    const sanitized = redactUnknown(input.payload) as Readonly<Record<string, unknown>>
    const result = this.db
      .prepare(
        `INSERT INTO run_event (ticket_id, assignment_id, kind, step, payload, at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.ticketId,
        input.assignmentId,
        input.kind,
        input.step,
        JSON.stringify(sanitized),
        at,
      )
    const event: AgentRunEvent = {
      seq: Number(result.lastInsertRowid),
      ticketId: input.ticketId,
      assignmentId: input.assignmentId,
      kind: input.kind,
      step: input.step,
      payload: sanitized,
      at,
    }
    const subs = this.listeners.get(input.ticketId)
    if (subs !== undefined) {
      for (const listener of [...subs]) {
        try {
          listener(event)
        } catch {
          // Isolate subscriber errors so one broken SSE client never stalls the worker.
        }
      }
    }
    return event
  }

  /** List persisted events for `ticketId` in ascending `seq` order. */
  listEvents(
    ticketId: string,
    options: { readonly afterSeq?: number; readonly limit?: number } = {},
  ): AgentRunEvent[] {
    const afterSeq = options.afterSeq ?? 0
    const limit = Math.min(500, Math.max(1, options.limit ?? 200))
    const rows = this.db
      .prepare(
        `SELECT seq, ticket_id, assignment_id, kind, step, payload, at
           FROM run_event
          WHERE ticket_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`,
      )
      .all(ticketId, afterSeq, limit) as unknown as RunEventRow[]
    return rows.map((row) => ({
      seq: Number(row.seq),
      ticketId: row.ticket_id,
      assignmentId: row.assignment_id,
      kind: row.kind as AgentRunEventKind,
      step: Number(row.step),
      payload: JSON.parse(row.payload) as Readonly<Record<string, unknown>>,
      at: row.at,
    }))
  }

  /** Subscribe to live events for `ticketId`; returns an idempotent unsubscribe callback. */
  subscribe(ticketId: string, listener: AgentRunEventListener): () => void {
    let set = this.listeners.get(ticketId)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(ticketId, set)
    }
    set.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.listeners.get(ticketId)
      if (current !== undefined) {
        current.delete(listener)
        if (current.size === 0) {
          this.listeners.delete(ticketId)
        }
      }
    }
  }

  /** Return the number of active listeners for `ticketId` (or across all tickets when omitted). */
  subscriberCount(ticketId?: string): number {
    if (ticketId !== undefined) {
      return this.listeners.get(ticketId)?.size ?? 0
    }
    let total = 0
    for (const set of this.listeners.values()) {
      total += set.size
    }
    return total
  }

  /** Close the underlying SQLite connection and clear live listeners. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.listeners.clear()
    this.db.close()
  }
}
