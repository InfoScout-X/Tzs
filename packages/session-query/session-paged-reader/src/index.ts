// 复用形态: F4 | 来源: dsh-synapse-main/session-bodies.js:209 (MIT)
// sync-upstream: no
import {
  invalidParams, PAGED_SESSION_BUDGET,
  type PagedSessionIndexEntry, type PagedSessionMessage, type PagedSessionPage,
} from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { scanSessionLog } from './log.ts'
import { readSessionMetadata } from './metadata.ts'
import { collectToolResult, draftMessage, finishMessage, projectSessionRow, type MessageDraft } from './projection.ts'
import { isSequence, jsonBytes, type boundedString } from './values.ts'

export const VERSION = '0.0.0'

export type { PagedSessionBudget, PagedSessionIndexEntry, PagedSessionMessage, PagedSessionPage } from '@tzs/contracts'
export { SESSION_LOG_LIMITS, SessionLogLimitError } from './log.ts'
export { acquireSessionIndexLock, readSessionMetadata, writeSessionMetadata, type PagedSessionMetadata } from './metadata.ts'
export { detachSlicedString } from './values.ts'

export interface SessionIndexOptions {
  readonly includeInternal?: boolean
  /** Explicit sidecar path, otherwise the log basename followed by .meta.json. */
  readonly metadataPath?: string
}

export interface SessionPageOptions extends SessionIndexOptions {
  readonly seqs?: readonly number[]
  readonly cursor?: string | null
  readonly limit?: number
  /** Optional transport cap; may be lower than the shared response ceiling. */
  readonly responseByteLimit?: number
}

const maxPageMessages = 20
const maxSelectedSequences = 40

async function scan(
  path: string, options: SessionIndexOptions, visit: (event: unknown, row: ReturnType<typeof projectSessionRow>) => void,
  previewOnly = false,
): Promise<void> {
  const metadata = options.metadataPath ?? path.replace(/(?:\.jsonl(?:\.zst[d]?)?)?$/u, '.meta.json')
  await readSessionMetadata(metadata)
  let previous = -1
  await scanSessionLog(path, event => {
    const row = projectSessionRow(event, options.includeInternal === true)
    if (row !== undefined) {
      if (row.entry.seq <= previous) {
        throw new TzsError('Session log sequences must increase.', 'CORRUPT_SESSION_LOG')
      }
      previous = row.entry.seq
    }
    visit(event, row)
  }, previewOnly)
}

/** Scan the bounded log for detached summaries only, without writing a cache on reads. */
export async function readSessionIndex(path: string, options: SessionIndexOptions = {}): Promise<PagedSessionIndexEntry[]> {
  const entries: PagedSessionIndexEntry[] = []
  await scan(path, options, (_event, row) => { if (row !== undefined) entries.push(row.entry) }, true)
  return entries
}

/** Read selected messages in journal order. Cursors are exclusive sequence positions. */
export async function readSessionPage(
  path: string, options: SessionPageOptions = {},
): Promise<Extract<PagedSessionPage, { kind: 'full' }>> {
  const limit = options.limit ?? maxPageMessages
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageMessages) invalidParams('limit', 'Expected a limit from 1 to 20.')
  if (options.seqs !== undefined &&
    (options.seqs.length > maxSelectedSequences || options.seqs.some(seq => !isSequence(seq)))) {
    invalidParams('seqs', 'Expected up to 40 non-negative session sequences.')
  }
  const selection = options.seqs === undefined ? undefined : new Set(options.seqs)
  const after = options.cursor == null ? -1 : Number(options.cursor)
  if (options.cursor != null && (!isSequence(after) || String(after) !== options.cursor)) {
    invalidParams('cursor', 'Invalid session page cursor.')
  }

  const drafts: MessageDraft[] = []
  const wanted = new Set<string>()
  const results = new Map<string, ReturnType<typeof boundedString>>()
  let more = false
  await scan(path, options, (event, row) => {
    if (wanted.size !== 0) collectToolResult(event, wanted, results)
    if (row === undefined || row.entry.seq <= after || (selection !== undefined && !selection.has(row.entry.seq))) return
    if (drafts.length === limit) more = true
    else drafts.push(draftMessage(row, wanted))
  })

  const items: PagedSessionMessage[] = []
  // Reserve the largest possible sequence cursor so the final envelope is bounded too.
  const envelopeBytes = jsonBytes({ kind: 'full', items, nextCursor: String(Number.MAX_SAFE_INTEGER) })
  const byteLimit = options.responseByteLimit ?? PAGED_SESSION_BUDGET.maxResponseBytes
  let bytes = envelopeBytes
  for (const draft of drafts) {
    const message = finishMessage(draft, results, byteLimit - envelopeBytes)
    bytes += jsonBytes(message) + Number(items.length > 0)
    if (bytes > byteLimit) {
      more = true
      break
    }
    items.push(message)
  }
  return { kind: 'full', items, nextCursor: more && items.length > 0 ? String(items.at(-1)!.seq) : null }
}
