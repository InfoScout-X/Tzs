// 复用形态: F4 | 来源: dsh-synapse-main/session-bodies.js:209 (MIT)
// sync-upstream: no
import {
  invalidParams, PAGED_SESSION_BUDGET,
  type PagedSessionIndexEntry, type PagedSessionMessage, type PagedSessionPage,
} from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { scanSessionLog } from './log.ts'
import { readSessionMetadata } from './metadata.ts'
import { collectToolResult, draftMessage, finishMessage, finishSingleTextIfFits, projectSessionRow, type MessageDraft } from './projection.ts'
import { isSequence, jsonBytes, type boundedString } from './values.ts'

export const VERSION = '0.0.0'

export type { PagedSessionBudget, PagedSessionIndexEntry, PagedSessionMessage, PagedSessionPage } from '@tzs/contracts'
export { SESSION_LOG_LIMITS, SessionLogLimitError, shortenPagedSessionRecord } from './log.ts'
export { acquireSessionIndexLock, readSessionMetadata, writeSessionMetadata, type PagedSessionMetadata } from './metadata.ts'
export { detachSlicedString } from './values.ts'

export type SessionEventSource = (offset: number, options?: { readonly previewOnly: boolean }) => AsyncIterable<unknown>

export interface SessionIndexOptions {
  readonly includeInternal?: boolean
  readonly after?: number
  readonly maxEntries?: number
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
  source: string | SessionEventSource, options: SessionIndexOptions,
  visit: (event: unknown, row: ReturnType<typeof projectSessionRow>) => boolean | void,
  previewOnly = false, offset = 0,
): Promise<void> {
  let previous = -1
  const project = (event: unknown) => {
    const row = projectSessionRow(event, options.includeInternal === true)
    if (row !== undefined) {
      if (row.entry.seq <= previous) {
        throw new TzsError('Session log sequences must increase.', 'CORRUPT_SESSION_LOG')
      }
      previous = row.entry.seq
    }
    return visit(event, row)
  }
  if (typeof source !== 'string') {
    for await (const event of source(offset, { previewOnly })) if (project(event) === false) break
    return
  }
  const metadata = options.metadataPath ?? source.replace(/(?:\.jsonl(?:\.zst[d]?)?)?$/u, '.meta.json')
  await readSessionMetadata(metadata)
  // File reads still validate the complete snapshot, including trailing frames.
  await scanSessionLog(source, project, previewOnly)
}

/** Scan the bounded log for detached summaries only, without writing a cache on reads. */
export async function readSessionIndex(source: string | SessionEventSource, options: SessionIndexOptions = {}): Promise<PagedSessionIndexEntry[]> {
  const entries: PagedSessionIndexEntry[] = []
  const after = options.after ?? -1
  const maxEntries = options.maxEntries ?? Number.MAX_SAFE_INTEGER
  await scan(source, options, (_event, row) => {
    if (row !== undefined && row.entry.seq > after && entries.length < maxEntries) entries.push(row.entry)
    if (entries.length >= maxEntries) return false
  }, true, Math.min(after + 1, Number.MAX_SAFE_INTEGER))
  return entries
}

/** Read selected messages in journal order. Cursors are exclusive sequence positions. */
export async function readSessionPage(
  source: string | SessionEventSource, options: SessionPageOptions = {},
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

  const drafts: ({ draft: MessageDraft } | { ready: { message: PagedSessionMessage; bytes: number } })[] = []
  const wanted = new Set<string>()
  const results = new Map<string, ReturnType<typeof boundedString>>()
  // Reserve the largest cursor in both paths. Before any tool yields a result
  // dependency, a finished text message has its exact immutable wire size.
  const envelopeBytes = jsonBytes({ kind: 'full', items: [], nextCursor: String(Number.MAX_SAFE_INTEGER) })
  const byteLimit = options.responseByteLimit ?? PAGED_SESSION_BUDGET.maxResponseBytes
  let readyBytes = envelopeBytes
  const fits = (bytes: number) => {
    readyBytes += bytes + Number(drafts.length > 0)
    return readyBytes <= byteLimit
  }
  let more = false
  const targets = options.seqs?.filter(seq => seq > after)
  const start = targets === undefined
    ? Math.min(after + 1, Number.MAX_SAFE_INTEGER) : Math.min(...targets, Number.MAX_SAFE_INTEGER)
  const last = targets === undefined ? Number.MAX_SAFE_INTEGER : Math.max(...targets)
  await scan(source, options, (event, row) => {
    if (wanted.size !== 0) collectToolResult(event, wanted, results)
    if (row !== undefined && row.entry.seq > after && (selection === undefined || selection.has(row.entry.seq))) {
      if (drafts.length === limit) more = true
      else if (!more) {
        const single = wanted.size === 0 ? finishSingleTextIfFits(row, byteLimit - envelopeBytes, fits) : undefined
        if (single === false) more = true
        else if (single !== undefined) drafts.push({ ready: single })
        else {
          const draft = draftMessage(row, wanted)
          if (wanted.size === 0) {
            const ready = finishMessage(draft, results, byteLimit - envelopeBytes)
            if (fits(ready.bytes)) drafts.push({ ready })
            else more = true
          } else drafts.push({ draft })
        }
      }
    }
    if ((more || (row !== undefined && row.entry.seq >= last)) && wanted.size === results.size) return false
  }, false, start)

  const items: PagedSessionMessage[] = []
  let bytes = envelopeBytes
  for (const entry of drafts) {
    const finished = 'ready' in entry ? entry.ready : finishMessage(entry.draft, results, byteLimit - envelopeBytes)
    bytes += finished.bytes + Number(items.length > 0)
    if (bytes > byteLimit) {
      more = true
      break
    }
    items.push(finished.message)
  }
  return { kind: 'full', items, nextCursor: more && items.length > 0 ? String(items.at(-1)!.seq) : null }
}
