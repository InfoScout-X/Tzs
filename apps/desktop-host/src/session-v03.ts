// reuse-exempt: SQLite session journals are adapted to the read-only Wave 1 JSONL reader at the Host boundary.
import { join } from 'node:path'
import { ApiError, V03_ERROR_CODES, type RollbackOutcome } from '@tzs/contracts'
import type { Context } from '@tzs/cordis'
import type { SessionId } from '@tzs/session'
import { readSessionMetadata, SESSION_LOG_LIMITS, type SessionEventSource } from '@tzs/session-paged-reader'
import { BlobStore, readTurns, resolveWorkspacePath, sessionLayout, type TurnCheckpointRecorder } from '@tzs/turn-checkpoint'

export function sessionEventSource(
  persistence: Context['sessionPersistence'], stateDir: string, id: SessionId, signal: AbortSignal,
): SessionEventSource {
  return async function* (start) {
    const layout = sessionLayout(stateDir, id)
    await readSessionMetadata(join(layout.sessionDir, 'session.meta.json'))
    const snapshot = await persistence.stat(id, { signal })
    if (snapshot === undefined) return
    const end = snapshot.eventCount ?? Number.MAX_SAFE_INTEGER
    if (start >= end) return
    await using handle = await persistence.open(id, 'read', { signal })
    for (let offset = start; offset < end;) {
      signal.throwIfAborted()
      const { events } = await handle.read(offset, Math.min(16, end - offset), { signal })
      if (events.length === 0) return
      for (const event of events) {
        signal.throwIfAborted()
        const parentSeq = event.sourceEventSeqs?.at(-1)
        const row = parentSeq === undefined ? event : { ...event, parentSeq }
        if (Buffer.byteLength(JSON.stringify(row)) > SESSION_LOG_LIMITS.line) {
          throw new ApiError('budget-exceeded', 'Session record exceeds the bounded reader budget')
        }
        yield row
      }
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
