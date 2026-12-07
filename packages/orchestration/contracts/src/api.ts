/**
 * Request schemas for the management API (`§8.1`–`§8.10`). Validation lives here rather
 * than in each handler so every endpoint rejects the same way, and so a handler receives
 * an already-narrowed value.
 * @module @tzs/contracts/api
 */

import { z } from 'zod'
import { ApiError, ERROR_TABLE } from './errors.ts'
import { MAX_PAGE_LIMIT, normalizeText } from './values.ts'

/**
 * Ticket stages a client may filter by (`§7.1`, `§9.1.1`). `person` collapses the five
 * attention stages because the list view shows one badge; the detail view keeps the action.
 */
export const STAGE_FILTERS = ['working', 'person', 'idle', 'ended'] as const

/** One value of {@link STAGE_FILTERS}. */
export type StageFilter = (typeof STAGE_FILTERS)[number]

/** Decisions a person can make on a Ticket (`§8.6`). */
export const DECIDE_ACTIONS = ['accept', 'rework', 'drop', 'answer'] as const

/** One value of {@link DECIDE_ACTIONS}. */
export type DecideAction = (typeof DECIDE_ACTIONS)[number]

/** Statuses `GET /watchdog/findings` may filter by (`§7.1`). */
export const FINDING_STATUSES = ['open', 'acknowledged', 'mitigating', 'resolved', 'stale', 'suppressed', 'reopened'] as const

const idempotencyKey = z.string().min(1).max(200)
const thread = z.string().min(1).max(500)
const sender = z.strictObject({ id: z.string().min(1).max(200), name: z.string().min(1).max(200) })

/**
 * Text a person typed. Empty and whitespace-only text is refused: an empty instruction is
 * never what the sender meant, and `§8.1`/`§8.4` both name it as `invalid-params`.
 */
const bodyText = z
  .string()
  .transform(normalizeText)
  .refine((value) => value.trim().length > 0, 'text must not be empty')

/** `POST /triggers` (`§8.1`). */
export const TriggerRequest = z.strictObject({
  source: z.literal('local'),
  thread,
  externalId: z.string().min(1).max(500),
  text: bodyText,
  sender: sender.optional(),
  idempotencyKey: idempotencyKey.optional(),
  workspaceDir: z.string().trim().min(1).optional(),
  automation: z.boolean().optional(),
  automationSource: z.string().optional(),
})

/** Inferred request body of `POST /triggers`. */
export type TriggerRequest = z.infer<typeof TriggerRequest>

/** `GET /tickets` query (`§8.2`). */
export const TicketListQuery = z.strictObject({
  stage: z.enum(STAGE_FILTERS).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT, `limit must not exceed ${String(MAX_PAGE_LIMIT)}`).optional(),
})

/** Inferred query of `GET /tickets`. */
export type TicketListQuery = z.infer<typeof TicketListQuery>

/** `POST /tickets/{id}/input` (`§8.4`). */
export const TicketInputRequest = z.strictObject({
  text: bodyText,
  idempotencyKey: idempotencyKey.optional(),
})

/** Inferred request body of `POST /tickets/{id}/input`. */
export type TicketInputRequest = z.infer<typeof TicketInputRequest>

/** `POST /tickets/{id}/stop` (`§8.5`). A reason is optional; the intent is not. */
export const TicketStopRequest = z.strictObject({
  reason: z.string().max(2_000).optional(),
})

/** Inferred request body of `POST /tickets/{id}/stop`. */
export type TicketStopRequest = z.infer<typeof TicketStopRequest>

/** `POST /tickets/{id}/decide` (`§8.6`). `answer` requires non-empty text; the others leave it optional. */
export const TicketDecideRequest = z
  .strictObject({
    action: z.enum(DECIDE_ACTIONS),
    text: z.string().max(100_000).transform(normalizeText).optional(),
    idempotencyKey: idempotencyKey.optional(),
  })
  .refine((value) => value.action !== 'answer' || (value.text ?? '').trim().length > 0, {
    path: ['text'],
    message: 'answer requires non-empty text',
  })

/** Inferred request body of `POST /tickets/{id}/decide`. */
export type TicketDecideRequest = z.infer<typeof TicketDecideRequest>

/** `GET /watchdog/findings` query (`§8.7`). */
export const FindingListQuery = z.strictObject({
  status: z.enum(FINDING_STATUSES).optional(),
  ticketId: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
})

/** Inferred query of `GET /watchdog/findings`. */
export type FindingListQuery = z.infer<typeof FindingListQuery>

/** `POST /watchdog/interventions/{requestId}/decide` (`§8.8`). */
export const InterventionDecideRequest = z.strictObject({ approve: z.boolean() })

/** Inferred request body of `POST /watchdog/interventions/{requestId}/decide`. */
export type InterventionDecideRequest = z.infer<typeof InterventionDecideRequest>

/**
 * `GET /memory/search` query (`§8.9`). An empty `q` is its own code, not `invalid-params`,
 * because the client can fix it by typing something rather than by correcting a mistake.
 */
export const MemorySearchQuery = z.strictObject({
  q: z.string().max(1_000).optional(),
  scope: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  cursor: z.string().min(1).max(1024).optional(),
  includeArchived: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
})

/** Inferred query of `GET /memory/search`. */
export type MemorySearchQuery = z.infer<typeof MemorySearchQuery>

/** `POST /plugins/install` (`§8.10`). */
export const PluginInstallRequest = z.strictObject({
  spec: z.string().min(1).max(500),
})

/** Inferred request body of `POST /plugins/install`. */
export type PluginInstallRequest = z.infer<typeof PluginInstallRequest>

/**
 * Character count at which `§7.4` switches a Chinese search from `LIKE` to the FTS5
 * trigram index. Below it a trigram index cannot match, so the smaller path is correct.
 */
export const TRIGRAM_MIN_LENGTH = 3

/**
 * Validate a request value against one of the schemas above.
 * @param schema - schema to apply.
 * @param value - value parsed from the wire.
 * @returns the narrowed value.
 * @throws ApiError `invalid-params` naming the offending field, so the handler does not
 * repeat the field-name bookkeeping for every endpoint.
 */
export function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const field = issue?.path.map(String).join('.') ?? 'body'
  throw new ApiError('invalid-params', issue?.message ?? ERROR_TABLE['invalid-params'].message, { field })
}

/**
 * Resolve the `q` parameter of the memory search (`§8.9`).
 * @param value - raw query value.
 * @returns the trimmed query and whether it is long enough for the trigram index.
 * @throws ApiError `empty-query` when the caller sent nothing to search for.
 */
export function resolveSearchQuery(value: string | undefined): { readonly q: string; readonly trigram: boolean } {
  const q = normalizeText(value ?? '').trim()
  if (q === '') throw new ApiError('empty-query')
  return { q, trigram: [...q].length >= TRIGRAM_MIN_LENGTH }
}
