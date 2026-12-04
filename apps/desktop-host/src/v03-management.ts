// reuse-exempt: Host adapters expose scoped AME operations and doctor artifacts through the management API.
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { ApiError, invalidParams } from '@tzs/contracts'
import { buildLikePattern, MEMORY_ENTRY_SELECT, rowToMemoryEntry, type AmeMemoryStore, type MemoryEntryRow } from '@tzs/ame-memory'
import type { V03ManagementPort } from '@tzs/api'
import { buildDoctorBundle, runDoctorChecks } from '@tzs/doctor'

function after(cursor: string): { at: string; id: string } {
  try {
    if (cursor.length > 1024) throw new Error()
    const data: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (typeof data === 'object' && data !== null && 'at' in data && 'id' in data
      && typeof data.at === 'string' && typeof data.id === 'string') return { at: data.at, id: data.id }
  } catch {
    // An invalid cursor must not broaden the scope of a query.
  }
  return invalidParams('cursor', 'Invalid memory cursor')
}

export function memoryManagement(store: AmeMemoryStore): V03ManagementPort['memory'] {
  const scopedEntry = (scope: string, id: string) => {
    const entry = store.getMemory(id)
    if (entry?.scope !== scope) throw new ApiError('not-found', 'Memory entry not found in this scope')
    return entry
  }
  return {
    entries(scope, limit, cursor, memoryId, query) {
      if (memoryId !== undefined) {
        return { items: [scopedEntry(scope, memoryId)], history: store.getMemoryTimeline(memoryId), nextCursor: null }
      }
      const pos = cursor === undefined ? undefined : after(cursor)
      // Retrieval runs here, on the Host, so a match past the first page is still returned.
      // `excerpt` only: the Inspector shows excerpts, and a row matching on entity or attribute
      // alone would look like a bug next to its excerpt. Archived rows stay visible on purpose —
      // a consolidation source must remain findable so it can be inspected and undone.
      // shortcut: unindexed LIKE per page; add an FTS-backed path if a scope outgrows a few thousand rows.
      const pattern = query === undefined ? undefined : buildLikePattern(query)
      const rows = store.all<MemoryEntryRow>(
        `SELECT ${MEMORY_ENTRY_SELECT} FROM memory_entry WHERE scope = ?
          ${pattern === undefined ? '' : "AND excerpt LIKE ? ESCAPE '\\'"}
          ${pos === undefined ? '' : 'AND (created_at < ? OR (created_at = ? AND id > ?))'}
          ORDER BY created_at DESC, id ASC LIMIT ?`,
        scope, ...(pattern === undefined ? [] : [pattern]),
        ...(pos === undefined ? [] : [pos.at, pos.at, pos.id]), limit + 1,
      )
      const items = rows.slice(0, limit).map(rowToMemoryEntry)
      const last = items.at(-1)
      const nextCursor = rows.length > limit && last !== undefined
        ? Buffer.from(JSON.stringify({ at: last.createdAt, id: last.id })).toString('base64url') : null
      return { items, nextCursor }
    },
    stats: scope => store.getMemoryStats(scope),
    mutate(input, actor) {
      const reason = 'Operator request through the Host memory inspector'
      if (input.action === 'consolidate') return store.consolidateDecayedMemories({ scope: input.scope, actor, reason, policy: {} })
      scopedEntry(input.scope, input.memoryId)
      if (input.action === 'pin') return store.pinMemory(input.memoryId, input.pinned, actor, reason)
      if (input.action === 'archive') return store.archive(input.memoryId, actor, reason)
      return input.targetVersion === undefined ? store.unconsolidate(input.memoryId, actor, reason)
        : store.rollback(input.memoryId, input.targetVersion, actor, reason)
    },
  }
}

export function diagnosticsManagement(stateDir: string, llm?: V03ManagementPort['llm']): V03ManagementPort['diagnostics'] {
  const options = { stateDir, ...(llm === undefined ? {} : { ports: { providers: () => llm.health() } }) }
  return {
    checks: async () => await runDoctorChecks(options),
    async bundle() {
      const target = join(stateDir, 'doctor-bundles')
      await mkdir(target, { recursive: true, mode: 0o700 })
      return await buildDoctorBundle({ ...options, outputPath: join(target, `diagnostics-${randomUUID()}.zip`) })
    },
  }
}
