/**
 * Record schemas for the rows the orchestrator persists.
 *
 * The store keeps the fields it indexes in columns and the rest in one `value` JSON
 * column. Those columns are typed by `schema.ts`; this module types the JSON, so a row
 * written by an older build or a hand edit fails at the boundary instead of becoming a
 * domain object with a field nobody validates.
 */
import { z } from 'zod'
import { ENUMS } from '@tzs/orchestration-store'
import { normalizeText, toUtcInstant } from './values.ts'

/** An ISO 8601 instant as stored: UTC, millisecond precision (`§7.2`). */
const instant = z.string().transform((value, context) => {
  try {
    return toUtcInstant(value)
  } catch (error) {
    context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) })
    return z.NEVER
  }
})

/** Text that enters the domain is NFC-normalized first, so two spellings cannot both be stored (`§7.4`). */
const text = z.string().transform(normalizeText)

/** One value from a `§7.1` enumeration. */
const enumeration = <const T extends readonly [string, ...string[]]>(values: T, field: string) =>
  z.enum(values, { error: `${field} is not a valid §7.1 enumeration value` })

const actor = z.strictObject({ source: text, id: text })

/** A thread as a Source names it: `source:id` is its key everywhere else. */
const threadRef = z.strictObject({ source: text, id: text })

const channelRef = z.strictObject({
  source: text,
  thread: text,
  address: z.record(z.string(), text),
})

/** `§7.6`: identifiers are UUID v4, stored bare. */
const id = z.uuid()

const mandateBasis = z.discriminatedUnion('via', [
  z.strictObject({ via: z.literal('addressed'), source: text.optional(), scope: z.record(z.string(), z.unknown()).optional(), row: text.optional(), sender: text.optional(), rules: z.array(text).optional(), addressed: z.enum(['mention', 'direct']) }),
  z.strictObject({ via: z.literal('followup'), source: text.optional(), scope: z.record(z.string(), z.unknown()).optional(), row: text.optional(), sender: text.optional(), rules: z.array(text).optional(), authority: text.optional() }),
  z.strictObject({ via: z.literal('admission'), source: text.optional(), scope: z.record(z.string(), z.unknown()).optional(), row: text.optional(), sender: text.optional(), rules: z.array(text).optional(), cell: enumeration(ENUMS.admissionCell, 'cell'), addressed: z.enum(['mention', 'direct']).optional(), observation: z.strictObject({ mode: enumeration(ENUMS.acceptMode, 'mode') }).optional() }),
  z.strictObject({ via: z.literal('listed'), source: text.optional(), scope: z.record(z.string(), z.unknown()).optional(), row: text.optional(), sender: text.optional(), rules: z.array(text).optional(), addressed: z.enum(['mention', 'direct']).optional(), observation: z.strictObject({ mode: enumeration(ENUMS.acceptMode, 'mode').optional() }).optional(), authority: text.optional() }),
  z.strictObject({ via: z.literal('bot'), source: text.optional(), scope: z.record(z.string(), z.unknown()).optional(), row: text.optional(), sender: text.optional(), rules: z.array(text).optional(), addressed: z.enum(['mention', 'direct']).optional(), observation: z.strictObject({ mode: enumeration(ENUMS.acceptMode, 'mode') }) }),
])

/** The immutable authorization an accept decision produced. */
export const MandateRecord = z.strictObject({
  strength: enumeration(ENUMS.strength, 'strength'),
  policyVersion: text,
  basis: mandateBasis,
  actor,
  scope: text,
})

/** One report from a worker turn. */
export const ReportRecord = z.strictObject({
  state: enumeration(ENUMS.reportState, 'report.state'),
  summary: text,
  at: instant,
})

/**
 * One attempt at a ticket.
 *
 * `startedAt` and `endedAt` are optional because the state machine fills them in that
 * order; the schema does not require them, and the store's CHECK constraints refuse the
 * combinations that would be inconsistent (`§10.4`).
 */
export const AssignmentRecord = z.strictObject({
  id,
  state: enumeration(ENUMS.assignmentState, 'state'),
  attempt: z.number().int().positive(),
  leaseEpoch: z.number().int().nonnegative(),
  createdAt: instant,
  startedAt: instant.optional(),
  endedAt: instant.optional(),
  endedReason: text.optional(),
  report: ReportRecord.optional(),
  deliveredAt: instant.optional(),
  idleAt: instant.optional(),
})

/**
 * One message waiting for, or given to, a worker.
 *
 * `delivered: false` on the wire means exactly this: the Input is queued behind a running
 * turn (`§8.4`), so it has a `queued` delivery and no `deliveredAt` yet.
 */
export const DeliveryRecord = z.strictObject({
  id,
  ticketId: id,
  assignmentId: id.optional(),
  attempt: z.number().int().positive(),
  seq: z.number().int().positive(),
  state: enumeration(ENUMS.deliveryState, 'state'),
  createdAt: instant,
  deliveredAt: instant.optional(),
  consumedAt: instant.optional(),
  appliedAt: instant.optional(),
  error: text.optional(),
  /**
   * The message this delivery carries, when it carries one.
   *
   * Optional rather than required because a delivery may carry a system input — a reopen
   * marker, a policy note — that has no text of its own. Absent means "no text", which is a
   * different fact from `""` (`§7.5`), and an executor must be able to tell them apart.
   */
  text: z.string().optional(),
})

/** One kind of work the queue owes. `key` is half of the `§7.6` idempotency pair. */
export const EffectRecord = z.strictObject({
  kind: enumeration(ENUMS.effectKind, 'kind'),
  key: text,
  seq: z.number().int().positive(),
  state: enumeration(ENUMS.effectState, 'state'),
  attempts: z.number().int().nonnegative(),
  due: z.number().int().nonnegative(),
  since: instant,
  error: text,
  payload: z.record(z.string(), z.unknown()),
})

/** One outbound message. `(channel, externalId)` is the `§7.7` idempotency pair. */
export const OutboxRecord = z.strictObject({
  id,
  channel: text,
  externalId: text,
  ticketId: id.optional(),
  status: enumeration(ENUMS.outboxStatus, 'status'),
  attempts: z.number().int().nonnegative(),
  availableAt: instant.optional(),
  createdAt: instant,
  body: z.record(z.string(), z.unknown()),
})

/** One Watchdog observation that outlived the scan that made it. */
export const FindingRecord = z.strictObject({
  id,
  fingerprint: text,
  kind: enumeration(ENUMS.findingKind, 'kind'),
  status: enumeration(ENUMS.findingStatus, 'status'),
  severity: enumeration(ENUMS.severity, 'severity'),
  assignmentId: id.optional(),
  leaseEpoch: z.number().int().nonnegative(),
  statusRevision: z.number().int().positive(),
  occurrenceCount: z.number().int().positive(),
  openedAt: instant,
  updatedAt: instant,
  evidence: z.array(z.record(z.string(), z.unknown())),
})

/** One request for the Watchdog to disturb a worker, and what came of it. */
export const InterventionRecord = z.strictObject({
  requestId: id,
  findingId: id,
  action: enumeration(ENUMS.interventionAction, 'action'),
  state: enumeration(ENUMS.interventionState, 'state'),
  createdAt: instant,
  expiresAt: instant,
  decidedAt: instant.optional(),
  reason: text,
})

/** A ticket's own fields, which the store keeps split across columns and this JSON. */
export const TicketRecord = z.strictObject({
  id,
  title: text,
  decisionId: id,
  mandate: MandateRecord,
  channels: z.array(channelRef),
  origin: z.strictObject({ triggerId: id, triggerIds: z.array(id) }),
  createdAt: instant,
  updatedAt: instant,
  revision: z.number().int().positive(),
  ended: z.strictObject({
    at: instant,
    by: enumeration(ENUMS.ticketEndBy, 'ended.by'),
    outcome: enumeration(ENUMS.ticketOutcome, 'ended.outcome'),
    reason: text.optional(),
  }).optional(),
  successorOf: id.optional(),
  attention: z.strictObject({ id, question: text, triggerId: id.optional() }).optional(),
  assignments: z.array(AssignmentRecord),
  delivery: z.strictObject({ error: text, at: instant }).optional(),
  answers: z.array(text).optional(),
  execution: z.strictObject({
    name: text,
    directory: text,
    assignment: text,
    prepare: text.optional(),
    link: text.optional(),
    /**
     * The model bound when the ticket was created (`§6.3`, `§7.5`).
     *
     * Optional so rows written before the snapshot existed still parse; when present it is
     * immutable — a later Direct Chat or SuperAgent default change never rewrites it.
     */
    modelSnapshot: z.strictObject({
      provider: text,
      modelId: text,
      reasoningEffort: text.optional(),
      source: z.enum(['ticket_override', 'superagent_default', 'legacy_default', 'system_fallback']),
      boundAt: instant,
    }).optional(),
  }).optional(),
})

/** A Trigger as the store keeps it after intake. */
export const TriggerRecord = z.strictObject({
  id,
  source: text,
  threads: z.array(threadRef).min(1),
  actor,
  human: z.boolean(),
  addressed: z.enum(['mention', 'direct']).optional(),
  at: instant,
  text: z.string(),
  channel: channelRef.optional(),
  url: text.optional(),
  meta: z.record(z.string(), z.unknown()),
})

/** What intake decided about a Trigger. */
export const DispositionRecord = z.strictObject({
  triggerId: id,
  value: enumeration(['accepted', 'merged', 'ignored'], 'disposition'),
  ticketId: id.optional(),
  at: instant,
})

/**
 * A resource that outlived the stop that was supposed to remove it (`§8.5`, `§11.5`).
 *
 * `stopped: true` means the intent was accepted, never that the work is verified gone; this
 * row is what lets the difference be read back later without trusting prose in a log.
 */
export const ResidualRecord = z.strictObject({
  id,
  kind: enumeration(['kill-refused', 'still-running', 'unreachable'], 'residual kind'),
  resourceRef: text,
  observedState: text,
  recordedAt: instant,
})

export type MandateRecord = z.infer<typeof MandateRecord>
export type ActorRef = z.infer<typeof actor>
export type ChannelRef = z.infer<typeof channelRef>
export type AssignmentRecord = z.infer<typeof AssignmentRecord>
export type DeliveryRecord = z.infer<typeof DeliveryRecord>
export type EffectRecord = z.infer<typeof EffectRecord>
export type OutboxRecord = z.infer<typeof OutboxRecord>
export type FindingRecord = z.infer<typeof FindingRecord>
export type InterventionRecord = z.infer<typeof InterventionRecord>
export type TicketRecord = z.infer<typeof TicketRecord>
export type TriggerRecord = z.infer<typeof TriggerRecord>
export type DispositionRecord = z.infer<typeof DispositionRecord>
export type ResidualRecord = z.infer<typeof ResidualRecord>

/**
 * Every table whose `value` column this package types, keyed by table name.
 *
 * The persistence-format gate walks this map, so a table that gains a record schema is
 * fingerprinted without anyone remembering to add it to the generator.
 */
export const RECORD_SCHEMAS = {
  assignment: AssignmentRecord,
  delivery: DeliveryRecord,
  disposition: DispositionRecord,
  effect: EffectRecord,
  finding: FindingRecord,
  intervention: InterventionRecord,
  outbox: OutboxRecord,
  residual: ResidualRecord,
  ticket: TicketRecord,
  trigger: TriggerRecord,
} as const satisfies Record<string, z.ZodType>

/**
 * A stored row failed validation.
 *
 * Separate from `ApiError` on purpose: a bad row is not the caller's fault and must not
 * become a 400. The store's owner decides whether to refuse the read or repair it.
 */
export class RecordError extends TypeError {
  /**
   * @param table - table the row came from, for the operator reading the message.
   * @param problems - one line per failing path, already formatted by zod.
   */
  constructor(readonly table: string, readonly problems: readonly string[]) {
    super(`Stored ${table} row does not match its schema:\n  - ${problems.join('\n  - ')}`)
    this.name = 'RecordError'
  }
}

/**
 * Validate a decoded `value` payload against its record schema.
 * @param schema - record schema for the table.
 * @param table - table name, used in the failure message.
 * @param value - decoded JSON from the `value` column.
 * @returns the record, with text normalized and instants canonicalized.
 * @throws RecordError listing every failing path, so one read reports all its problems.
 */
export function parseRecord<T>(schema: z.ZodType<T>, table: string, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw new RecordError(table, result.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`))
}
