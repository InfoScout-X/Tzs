/**
 * The orchestration database schema, as the single source of truth for both the store and the
 * `verify:persistence-format` gate.
 *
 * Every statement here is idempotent: the store executes the whole list on every open, so a
 * database created by an earlier build converges on the current schema without a separate
 * migration step. `SCHEMA_VERSION` only ever increases, and a database newer than this build is
 * refused rather than downgraded.
 *
 * This module intentionally imports nothing. The persistence gate loads it directly with tsx, and
 * tsx resolves package exports rather than tsconfig paths, so a package import here would make the
 * gate depend on build output that the gate exists to protect.
 */

/** Schema version written by this build. Increases only; never reused for a different layout. */
export const SCHEMA_VERSION = 11

/** Oldest schema version this build can open. A predecessor is migrated in place on open. */
export const OLDEST_SCHEMA = 11

/**
 * Enum vocabularies, each persisted verbatim in a CHECK constraint.
 *
 * The domain model reuses these arrays as its union types, so a value added here becomes both a
 * legal row and a legal TypeScript value in the same edit.
 */
export const ENUMS = {
  assignmentState: ['pending', 'running', 'ended'],
  reportState: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'],
  deliveryState: ['queued', 'delivered', 'consumed', 'applied', 'failed', 'cancelled', 'superseded'],
  ticketOutcome: ['completed', 'merged', 'closed', 'dropped', 'stopped'],
  ticketEndBy: ['executor', 'human'],
  ticketStage: ['working', 'person', 'idle', 'ended'],
  decisionKind: ['ignore', 'accept', 'reopen', 'stop', 'unavailable'],
  triggerStatus: ['received', 'resolving', 'awaiting_clarification', 'retry_wait', 'processed', 'failed'],
  effectKind: ['assessment', 'launch', 'delivery', 'relay', 'notice', 'reply', 'memory-consolidate'],
  effectState: ['pending', 'running', 'done', 'failed', 'cancelled'],
  outboxStatus: ['pending', 'sending', 'sent', 'retry_wait', 'outcome_unknown', 'dead', 'unroutable'],
  findingKind: [
    'no_heartbeat',
    'no_progress',
    'repeated_error',
    'repeated_tool',
    'budget_exceeded',
    'scope_deviation',
    'orphaned_tree',
    'restart_inconsistent',
  ],
  findingStatus: ['open', 'acknowledged', 'mitigating', 'resolved', 'stale', 'suppressed', 'reopened'],
  severity: ['info', 'warning', 'critical'],
  interventionAction: ['request_status', 'pause', 'interrupt', 'requeue', 'quarantine'],
  interventionState: ['requested', 'executed', 'rejected', 'expired'],
  // Authorization vocabulary: what a decision carried, and how intake admitted it. These
  // name no column, but the mandate record is stored as JSON and validated against them.
  strength: ['explicit', 'inferred'],
  acceptMode: ['off', 'observe', 'auto'],
  admissionCell: ['listedUnaddressed', 'unlistedAddressed', 'unlistedUnaddressed'],
} as const satisfies Record<string, readonly string[]>

/** A closed set of enum values, in declaration order. */
export type EnumValues<K extends keyof typeof ENUMS> = (typeof ENUMS)[K][number]

/**
 * Renders a SQL `CHECK` predicate over `column` for `values`.
 * @param column - Column name to constrain, already validated by the caller as a schema identifier.
 * @param values - Closed set of permitted values.
 * @returns A predicate such as `state IN ('pending','running')`.
 */
export function checkIn(column: string, values: readonly string[]): string {
  return `${column} IN (${values.map(value => `'${value}'`).join(',')})`
}

/** Suffix shared by every table: `STRICT` rejects a value whose storage class contradicts its column. */
const STRICT = 'STRICT'

/**
 * Table DDL in creation order.
 *
 * Aggregate payloads live in a `value` column as JSON, with the columns the database must act on
 * (state, timestamps, foreign keys) projected beside it. Promoting a field to a column is how the
 * schema gains an index or a constraint without reinterpreting existing JSON.
 */
export const TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS migration (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL,
    fingerprint TEXT NOT NULL
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS trigger (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    thread TEXT NOT NULL,
    external_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    human INTEGER NOT NULL CHECK (human IN (0, 1)),
    status TEXT NOT NULL CHECK (${checkIn('status', ENUMS.triggerStatus)}),
    at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value)),
    UNIQUE (source, thread, external_id)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS trigger_thread (
    thread TEXT NOT NULL,
    trigger_id TEXT NOT NULL REFERENCES trigger (id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    human INTEGER NOT NULL CHECK (human IN (0, 1)),
    PRIMARY KEY (thread, trigger_id)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS disposition (
    trigger_id TEXT PRIMARY KEY REFERENCES trigger (id) ON DELETE CASCADE,
    decision_id TEXT,
    at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value))
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS thread (
    key TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    last_at TEXT,
    value TEXT NOT NULL CHECK (json_valid(value))
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS ticket (
    id TEXT PRIMARY KEY,
    origin_trigger TEXT REFERENCES trigger (id),
    successor_of TEXT REFERENCES ticket (id),
    ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0, 1)),
    outcome TEXT CHECK (${checkIn('outcome', ENUMS.ticketOutcome)}),
    outcome_by TEXT CHECK (${checkIn('outcome_by', ENUMS.ticketEndBy)}),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value)),
    CHECK ((ended = 0 AND outcome IS NULL AND outcome_by IS NULL) OR (ended = 1 AND outcome IS NOT NULL AND outcome_by IS NOT NULL)),
    CHECK (successor_of IS NULL OR successor_of != id)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS ticket_thread (
    thread TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES ticket (id) ON DELETE CASCADE,
    PRIMARY KEY (thread, ticket_id)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS assignment (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES ticket (id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    state TEXT NOT NULL CHECK (${checkIn('state', ENUMS.assignmentState)}),
    report_state TEXT CHECK (${checkIn('report_state', ENUMS.reportState)}),
    lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
    attention INTEGER NOT NULL DEFAULT 0 CHECK (attention IN (0, 1)),
    created_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT,
    value TEXT NOT NULL CHECK (json_valid(value)),
    UNIQUE (ticket_id, attempt),
    CHECK (state <> 'running' OR started_at IS NOT NULL),
    CHECK (state <> 'ended' OR ended_at IS NOT NULL)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS delivery (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES ticket (id) ON DELETE CASCADE,
    assignment_id TEXT REFERENCES assignment (id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    seq INTEGER NOT NULL CHECK (seq >= 1),
    state TEXT NOT NULL CHECK (${checkIn('state', ENUMS.deliveryState)}),
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    consumed_at TEXT,
    applied_at TEXT,
    value TEXT NOT NULL CHECK (json_valid(value)),
    UNIQUE (ticket_id, seq),
    CHECK (state <> 'delivered' OR delivered_at IS NOT NULL),
    CHECK (state <> 'consumed' OR consumed_at IS NOT NULL),
    CHECK (state <> 'applied' OR applied_at IS NOT NULL)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS effect (
    kind TEXT NOT NULL CHECK (${checkIn('kind', ENUMS.effectKind)}),
    key TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    state TEXT NOT NULL CHECK (${checkIn('state', ENUMS.effectState)}),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    due INTEGER NOT NULL CHECK (due >= 0),
    since TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    value TEXT NOT NULL CHECK (json_valid(value)),
    PRIMARY KEY (kind, key)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    external_id TEXT NOT NULL,
    ticket_id TEXT REFERENCES ticket (id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (${checkIn('status', ENUMS.outboxStatus)}),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at TEXT,
    created_at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value)),
    UNIQUE (channel, external_id),
    CHECK (status <> 'pending' OR available_at IS NOT NULL)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS finding (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (${checkIn('kind', ENUMS.findingKind)}),
    status TEXT NOT NULL CHECK (${checkIn('status', ENUMS.findingStatus)}),
    severity TEXT NOT NULL CHECK (${checkIn('severity', ENUMS.severity)}),
    assignment_id TEXT REFERENCES assignment (id) ON DELETE SET NULL,
    lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0),
    status_revision INTEGER NOT NULL CHECK (status_revision >= 1),
    occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
    opened_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value))
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS intervention (
    request_id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL REFERENCES finding (id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (${checkIn('action', ENUMS.interventionAction)}),
    state TEXT NOT NULL CHECK (${checkIn('state', ENUMS.interventionState)}),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    value TEXT NOT NULL CHECK (json_valid(value)),
    CHECK (state <> 'expired' OR decided_at IS NULL)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS domain_event (
    event_id TEXT PRIMARY KEY,
    aggregate_id TEXT NOT NULL,
    aggregate_seq INTEGER NOT NULL CHECK (aggregate_seq >= 1),
    actor TEXT NOT NULL,
    command_id TEXT NOT NULL,
    causation_id TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    reason TEXT,
    revision INTEGER NOT NULL CHECK (revision >= 1),
    at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value)),
    UNIQUE (aggregate_id, aggregate_seq)
  ) ${STRICT}`,
  `CREATE TABLE IF NOT EXISTS residual (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    resource_ref TEXT NOT NULL,
    observed_state TEXT,
    recorded_at TEXT NOT NULL,
    value TEXT NOT NULL CHECK (json_valid(value))
  ) ${STRICT}`,
]

/**
 * Indexes and partial-unique indexes.
 *
 * The partial uniques encode the concurrency rules of §9.2, so a second live row is rejected by
 * the database instead of relying on every writer remembering the rule.
 */
export const INDEXES: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS trigger_at ON trigger (at)',
  'CREATE INDEX IF NOT EXISTS trigger_status ON trigger (status)',
  'CREATE INDEX IF NOT EXISTS trigger_thread_at ON trigger_thread (thread, at)',
  'CREATE INDEX IF NOT EXISTS disposition_decision ON disposition (decision_id)',
  'CREATE INDEX IF NOT EXISTS thread_last ON thread (last_at)',
  'CREATE INDEX IF NOT EXISTS ticket_created ON ticket (created_at, id)',
  'CREATE INDEX IF NOT EXISTS ticket_open ON ticket (created_at) WHERE ended = 0',
  'CREATE INDEX IF NOT EXISTS ticket_successor ON ticket (successor_of) WHERE successor_of IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS ticket_thread_ticket ON ticket_thread (ticket_id)',
  'CREATE INDEX IF NOT EXISTS assignment_ticket ON assignment (ticket_id, attempt)',
  'CREATE INDEX IF NOT EXISTS assignment_active ON assignment (state) WHERE state <> \'ended\'',
  'CREATE INDEX IF NOT EXISTS delivery_ticket ON delivery (ticket_id, seq)',
  'CREATE UNIQUE INDEX IF NOT EXISTS delivery_one_active ON delivery (assignment_id)'
    + ' WHERE assignment_id IS NOT NULL AND state IN (\'queued\', \'delivered\', \'consumed\')',
  'CREATE INDEX IF NOT EXISTS effect_due ON effect (kind, due, seq)',
  'CREATE INDEX IF NOT EXISTS effect_pending ON effect (due) WHERE state = \'pending\'',
  'CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (available_at) WHERE status IN (\'pending\', \'retry_wait\')',
  'CREATE INDEX IF NOT EXISTS outbox_ticket ON outbox (ticket_id) WHERE ticket_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS finding_fingerprint ON finding (fingerprint, status)',
  'CREATE INDEX IF NOT EXISTS finding_open ON finding (opened_at) WHERE status IN (\'open\', \'acknowledged\', \'mitigating\', \'reopened\')',
  'CREATE UNIQUE INDEX IF NOT EXISTS intervention_one_open ON intervention (finding_id) WHERE state = \'requested\'',
  'CREATE INDEX IF NOT EXISTS intervention_expiry ON intervention (expires_at) WHERE state = \'requested\'',
  'CREATE INDEX IF NOT EXISTS domain_event_aggregate ON domain_event (aggregate_id, aggregate_seq)',
  'CREATE INDEX IF NOT EXISTS domain_event_trace ON domain_event (trace_id, at)',
  'CREATE INDEX IF NOT EXISTS residual_kind ON residual (kind, recorded_at)',
]

/** Every statement the store executes on open, in order. */
export const DDL: readonly string[] = [...TABLES, ...INDEXES]

/**
 * Builds the fingerprint the persistence gate compares and the `migration` table records.
 *
 * Whitespace is collapsed so a reformat does not read as a schema change, while any change to a
 * column, constraint, or index does.
 * @param statements - Statements to fingerprint, in execution order.
 * @returns A stable one-line digest input for `statements`.
 */
export function normalizeDdl(statements: readonly string[]): string {
  return statements.map(statement => statement.replace(/\s+/gu, ' ').trim()).join('\n')
}
