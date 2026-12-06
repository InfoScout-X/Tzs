/** Durable Host-wide Schedule tasks, independently of Session activation. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { SessionId } from '@tzs/session/types'
import { brandString } from '@tzs/brand'
import type { MessageId } from '@tzs/llm/types'
import { defineDomain, domainTable } from '@tzs/storage-domain'
import { decodeScheduleRecord } from './domain.ts'
import type { ScheduleDeliveryRecord, ScheduleId, ScheduleRecord, ScheduleRunRecord, ScheduleTarget } from './types.ts'

const recordSchema = z.unknown().transform((value, context): ScheduleRecord => {
  try {
    return decodeScheduleRecord(value)
  } catch (error: unknown) {
    context.addIssue({ code: 'custom', message: String(error) })
  }
  return z.NEVER
})

/** Canonical millisecond UTC instant with a four-digit year. */
const instantSchema = z.iso.datetime({ precision: 3 }).refine(value => !value.startsWith('0000-'), {
  message: 'Expected a canonical four-digit-year UTC calendar instant',
})

/** Identity of one delivered inbox message: non-empty, without surrounding whitespace. */
const messageIdSchema = z.string().min(1).refine(value => value.trim() === value).transform(brandString<MessageId>)

/** Non-empty saved Session identity. */
const sessionIdSchema = z.string().min(1).transform(brandString<SessionId>)

const deliveryReceiptSchema = z.object({
  scheduledAt: instantSchema,
  deliveredAt: instantSchema,
  messageId: messageIdSchema,
  targetSessionId: sessionIdSchema.optional(),
}).strict()

const deliveryHistorySchema = z.object({
  records: z.array(deliveryReceiptSchema.extend({ prompt: z.string().exactOptional() }).strict()),
  earlierRecordsUnavailable: z.boolean(),
  earlierRecordsPruned: z.boolean().default(false),
}).strict().refine(history => new Set(history.records.map(record => record.messageId)).size === history.records.length, {
  message: 'Delivery history message identities must be unique within a task',
})

const createSpecSchema = z.object({
  cwd: z.string().min(1).exactOptional(),
  agentPreset: z.string().min(1).exactOptional(),
}).strict()

const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: sessionIdSchema }).strict(),
  z.object({ kind: z.literal('new_once'), sessionId: sessionIdSchema.optional(), create: createSpecSchema.default({}) }).strict(),
  z.object({ kind: z.literal('new'), create: createSpecSchema.default({}) }).strict(),
])

/** Stable reservation for a task without a saved destination; reads never allocate or persist a Session. */
function defaultSessionId(id: ScheduleId): SessionId {
  return brandString<SessionId>(`session-schedule-${createHash('sha256').update(id).digest('hex')}`)
}

/**
 * Version-2 task schema accepting version-1 rows. New metadata is optional on disk. An explicit target
 * ignores the former Session binding; a missing target uses that binding or a stable create-once destination.
 * Normal decoding does not write. The next edit or delivery writes this current shape without `sessionId`.
 */
export const scheduleTaskSchema = z.object({
  record: recordSchema,
  sessionId: z.unknown().optional(),
  target: targetSchema.optional(),
  involvedSessionIds: z.array(sessionIdSchema).optional(),
  status: z.enum(['active', 'paused', 'ended', 'inactive']).default('active'),
  createdAt: instantSchema.optional(),
  updatedAt: instantSchema.optional(),
  lastDelivery: deliveryReceiptSchema.optional(),
  deliveryHistory: deliveryHistorySchema.optional(),
  pendingDelivery: z.object({ targetSessionId: sessionIdSchema }).strict().optional(),
}).strict().transform(({ sessionId, target: savedTarget, lastDelivery, deliveryHistory, ...task }, context) => {
  const binding = savedTarget === undefined && sessionId !== undefined ? sessionIdSchema.safeParse(sessionId) : undefined
  if (binding?.success === false) {
    context.addIssue({ code: 'custom', path: ['sessionId'], message: 'A missing target requires a valid stored Session binding' })
    return z.NEVER
  }
  const target: ScheduleTarget = savedTarget === undefined
    ? binding?.success === true
      ? { kind: 'session', sessionId: binding.data }
      : { kind: 'new_once', sessionId: defaultSessionId(task.record.id), create: {} }
    : savedTarget.kind === 'new_once'
      ? { ...savedTarget, sessionId: savedTarget.sessionId ?? defaultSessionId(task.record.id) }
      : savedTarget
  const hasReceiptTarget = savedTarget === undefined
    ? binding?.success === true
    : savedTarget.kind !== 'new' && savedTarget.sessionId !== undefined
  const receipts = [lastDelivery, ...(deliveryHistory?.records ?? [])]
  if (!hasReceiptTarget && receipts.some(value => value !== undefined && value.targetSessionId === undefined)) {
    context.addIssue({ code: 'custom', message: 'A saved delivery without an existing destination must name its target Session' })
    return z.NEVER
  }
  const receipt = <T extends z.infer<typeof deliveryReceiptSchema>>(value: T): T & { targetSessionId: SessionId } => {
    if (value.targetSessionId !== undefined) return { ...value, targetSessionId: value.targetSessionId }
    /* v8 ignore next -- the receipt-destination validation above rejects this combination before normalization. */
    if (target.kind === 'new') throw new Error('A delivery to a fresh Session must name its target Session')
    return { ...value, targetSessionId: target.sessionId }
  }
  const last = lastDelivery === undefined ? undefined : receipt(lastDelivery)
  const history: {
    records: ScheduleDeliveryRecord[]
    earlierRecordsUnavailable: boolean
    earlierRecordsPruned: boolean
  } = deliveryHistory === undefined
    ? { records: last === undefined ? [] : [last], earlierRecordsUnavailable: true, earlierRecordsPruned: false }
    : { ...deliveryHistory, records: deliveryHistory.records.map(value => receipt(value)) }
  return {
    ...task,
    target,
    status: task.status === 'inactive' ? 'ended' as const : task.status,
    involvedSessionIds: task.involvedSessionIds ?? (target.kind === 'new' ? [] : [target.sessionId]),
    ...(last === undefined ? {} : { lastDelivery: last }),
    deliveryHistory: history,
  }
}).refine((task) => {
  const latest = task.deliveryHistory.records.at(-1)
  if (latest === undefined) return task.lastDelivery === undefined
  const { prompt: _prompt, ...receipt } = latest
  return isDeepStrictEqual(receipt, task.lastDelivery)
}, {
  message: 'Last delivery must match the latest saved delivery receipt',
})

/** Persistent task value; a delivery receipt does not record model execution completion. */
export type ScheduleTask = z.infer<typeof scheduleTaskSchema>

/**
 * One stored task row that no longer decodes.
 *
 * Kept in place with the original value and the decoder's diagnostic: the Host disables the
 * row instead of deleting it, so a rejected upgrade never destroys a user's task.
 */
export interface QuarantinedScheduleTask {
  /** Discriminator distinguishing a quarantined row from a live task. */
  readonly quarantined: true
  /** Identity recovered from the raw row, or a stable hash of it when even that is gone. */
  readonly id: ScheduleId
  /** Stored title when the raw row still carries one. */
  readonly title?: string
  /** Decoder diagnostic, kept verbatim. */
  readonly migrationError: string
  /** The stored value exactly as read, for inspection and manual recovery. */
  readonly raw: unknown
}

/** One row of the tasks table: a live task, or a stored row the Host disabled instead of deleting. */
export type ScheduleTaskRow = ScheduleTask | QuarantinedScheduleTask

/** Recover an identity for a row that failed decoding, preferring its own stored id. */
function quarantinedId(raw: unknown): ScheduleId {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const record = (raw as Record<string, unknown>)['record']
    if (typeof record === 'object' && record !== null) {
      const id = (record as Record<string, unknown>)['id']
      if (typeof id === 'string' && id.length > 0) return brandString<ScheduleId>(id)
    }
  }
  return brandString<ScheduleId>(`quarantined-${createHash('sha256').update(JSON.stringify(raw) ?? 'null').digest('hex').slice(0, 32)}`)
}

/** Never-throwing task row decoder: a live task, or a quarantined row that stays stored. */
const taskRowSchema = z.unknown().transform((value): ScheduleTaskRow => {
  const parsed = scheduleTaskSchema.safeParse(value)
  if (parsed.success) return parsed.data
  const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)['record'] : undefined
  const title = typeof record === 'object' && record !== null ? (record as Record<string, unknown>)['title'] : undefined
  return {
    quarantined: true,
    id: quarantinedId(value),
    ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
    migrationError: parsed.error.issues.map(issue => issue.message).join('; '),
    raw: value,
  }
})

/** Non-empty run identity. */
const runIdSchema = z.string().min(1).refine(value => value.trim() === value)

/**
 * One stored run attempt; written only by the Host, so an undecodable row is a real fault.
 *
 * The declaration is cast to the public record type: Zod's `.optional()` infers
 * `field?: T | undefined`, which `exactOptionalPropertyTypes` refuses to widen into the
 * documented `field?: T`. Runtime validation is unchanged; {@link ScheduleRunRecord} stays the
 * single published shape.
 */
export const scheduleRunSchema = z.object({
  runId: runIdSchema,
  scheduleId: z.string().min(1).transform(brandString<ScheduleId>),
  trigger: z.enum(['scheduled', 'run-now']),
  requestKey: z.string().min(1),
  scheduledInstant: instantSchema,
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'skipped', 'cancelled']),
  attempts: z.number().int().min(1),
  queuedAt: instantSchema,
  startedAt: instantSchema.optional(),
  endedAt: instantSchema.optional(),
  skipReason: z.enum(['overlap', 'missed', 'paused']).optional(),
  errorCode: z.string().min(1).optional(),
  errorMessage: z.string().min(1).optional(),
  completion: z.enum(['turn-idle', 'delivery-ack']).optional(),
}).strict() as unknown as z.ZodType<ScheduleRunRecord>

/**
 * Authenticated Host tasks and their run ledger.
 *
 * v3 adds the `runs` table and reads v1/v2 task rows without startup writes; a task row that
 * no longer decodes is quarantined by {@link taskRowSchema} rather than failing the whole open.
 */
export const scheduleDomain = defineDomain({
  name: 'schedule', version: 3, compatibleVersions: [1, 2],
  tables: {
    tasks: domainTable<ScheduleId, ScheduleTaskRow>(taskRowSchema),
    runs: domainTable<string, ScheduleRunRecord>(scheduleRunSchema),
  },
})
