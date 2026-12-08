// reuse-exempt: SQLite session journals are adapted to the read-only Wave 1 JSONL reader at the Host boundary.
import { join } from 'node:path'
import { ApiError, PAGED_SESSION_BUDGET, V03_ERROR_CODES, type RollbackOutcome } from '@tzs/contracts'
import type { Context } from '@tzs/cordis'
import type { SessionId } from '@tzs/session'
import { readSessionMetadata, SESSION_LOG_LIMITS, SessionLogLimitError,
  shortenPagedSessionRecord, type SessionEventSource } from '@tzs/session-paged-reader'
import { BlobStore, readTurns, resolveWorkspacePath, sessionLayout, type TurnCheckpointRecorder } from '@tzs/turn-checkpoint'

const projection = (previewOnly: boolean) => ({
  ...(previewOnly ? { cacheClass: 'preview' as const } : {}),
  maxLineBytes: SESSION_LOG_LIMITS.line,
  lineLimitError: () => new SessionLogLimitError('line'),
  projectUtf8: (line: Uint8Array) => {
    const text = shortenPagedSessionRecord(Buffer.from(line.buffer, line.byteOffset, line.byteLength), previewOnly).toString('utf8')
    if (line.byteLength > SESSION_LOG_LIMITS.line - 32) {
      // Preserve the live limit after the Host adds its synthesized parentSeq.
      // Ordinary records need no extra parse or stringify.
      const row = JSON.parse(text) as { sourceEventSeqs?: unknown } | null
      const seqs = row?.sourceEventSeqs
      const last = Array.isArray(seqs) ? seqs.at(-1) : undefined
      if (typeof last === 'number' && line.byteLength + JSON.stringify({ parentSeq: last }).length - 1 > SESSION_LOG_LIMITS.line) {
        throw new SessionLogLimitError('line')
      }
    }
    return text
  },
})

// Stable projection identities prevent a preview read from serving a body view.
const previewProjection = projection(true)
const bodyProjection = projection(false)

function bodyChars(event: { readonly data?: unknown }): number {
  const object = (value: unknown) => typeof value === 'object' && value !== null
    ? value as Record<string, unknown> : undefined
  const data = object(event.data)
  const content = object(data?.message)?.content ?? data?.content ?? data?.arguments
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const value of content as unknown[]) {
    const part = object(value)
    if (typeof part?.text === 'string') chars += part.text.length
    if (typeof part?.arguments === 'string') chars += part.arguments.length
  }
  return chars
}

export function sessionEventSource(
  persistence: Context['sessionPersistence'], stateDir: string, id: SessionId, signal: AbortSignal,
): SessionEventSource {
  return async function* (start, options) {
    const layout = sessionLayout(stateDir, id)
    await readSessionMetadata(join(layout.sessionDir, 'session.meta.json'))
    const snapshot = await persistence.stat(id, { signal })
    if (snapshot === undefined) return
    const end = snapshot.eventCount ?? Number.MAX_SAFE_INTEGER
    if (start >= end) return
    await using handle = await persistence.open(id, 'read', { signal })
    const view = options?.previewOnly === true ? previewProjection : bodyProjection
    let previousBodyChars = 0
    for (let offset = start; offset < end;) {
      signal.throwIfAborted()
      // Narrow the first body read: giant messages fill a 128 KiB page
      // after one row. Grow quickly when ordinary bodies fit together.
      const batch = view === previewProjection ? 16 : Math.min(
        16, Math.max(1, offset - start) * 2,
        Math.max(1, Math.floor(PAGED_SESSION_BUDGET.maxTextBytes / Math.max(1, previousBodyChars * 4))),
      )
      const length = Math.min(batch, end - offset)
      let read
      try {
        read = handle.readProjected === undefined
          ? await handle.read(offset, length, { signal })
          : await handle.readProjected(offset, length, view, { signal })
      } catch (cause: unknown) {
        if (cause instanceof SessionLogLimitError ||
          (cause instanceof Error && cause.cause instanceof SessionLogLimitError)) {
          throw new ApiError('budget-exceeded', 'Session record exceeds the bounded reader budget')
        }
        throw cause
      }
      const { events } = read
      if (events.length === 0) return
      for (const event of events) {
        signal.throwIfAborted()
        const parentSeq = event.sourceEventSeqs?.at(-1)
        const row = parentSeq === undefined ? event : { ...event, parentSeq }
        if (handle.readProjected === undefined && Buffer.byteLength(JSON.stringify(row)) > SESSION_LOG_LIMITS.line) {
          throw new ApiError('budget-exceeded', 'Session record exceeds the bounded reader budget')
        }
        yield row
      }
      if (view === bodyProjection) previousBodyChars = bodyChars(events.at(-1)!)
      offset += events.length
    }
  }
}

export async function rollbackWithConflicts(
  recorder: TurnCheckpointRecorder, sessionId: string, seq: number, options: { files?: readonly string[]; force?: boolean },
): Promise<RollbackOutcome> {
  try {
    return await recorder.rollback(sessionId, seq, options)
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== V03_ERROR_CODES.E16) throw error
    const layout = sessionLayout(recorder.stateDir, sessionId)
    const conflicts: RollbackOutcome['conflicts'][number][] = []
    try {
      const turns = await readTurns(layout)
      const workspace = turns.at(-1)?.workspaceRoot
      if (workspace !== undefined) {
        const selected = options.files?.map(path => path.replaceAll('\\', '/').replace(/^\.\//u, ''))
        const latest = new Map<string, string | null>()
        for (const turn of turns) {
          if (turn.turnSeq < seq) continue
          for (const entry of turn.entries) {
            if (selected === undefined || selected.includes(entry.path)) latest.set(entry.path, entry.postHash)
          }
        }
        const blobs = new BlobStore(layout.objectsDir)
        for (const [path, expected] of latest) {
          const file = await resolveWorkspacePath(workspace, path)
          if (file !== undefined && ((await blobs.inspectFile(file.absolute))?.hash ?? null) !== expected) {
            conflicts.push({ path, reason: 'modified-externally' })
          }
        }
      }
    } catch {
      // The rejected rollback still has its original code if a file is changed
      // again while this read-only diagnostic view is assembled.
    }
    throw Object.assign(error, { conflicts })
  }
}

export function checkpointPaths(tool: string, input: unknown): readonly string[] | undefined {
  const name = tool.toLowerCase().replaceAll(/[_-]/gu, '')
  if (!['write', 'writefile', 'edit', 'editfile', 'patch', 'applypatch', 'notebookedit'].includes(name)) return undefined
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return []
  const fields = input as Record<string, unknown>
  const paths = new Set<string>()
  for (const key of ['path', 'file_path', 'filePath', 'notebook_path', 'notebookPath']) {
    const item = fields[key]
    if (typeof item === 'string' && item !== '') paths.add(item)
  }
  if (name === 'patch' || name === 'applypatch') {
    for (const patch of [fields['patch'], fields['patchText'], fields['input']]) {
      if (typeof patch !== 'string') continue
      for (const match of patch.matchAll(/^\*\*\* (?:Add File:|Update File:|Delete File:|Move to:) ([^\r\n]+)$/gmu)) {
        if (match[1] !== undefined) paths.add(match[1])
      }
    }
  }
  return [...paths]
}
