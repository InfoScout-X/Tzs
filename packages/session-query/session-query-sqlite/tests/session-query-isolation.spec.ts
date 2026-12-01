import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { createUserMessage } from '@tzs/llm/message'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionOwnerKind } from '@tzs/session'
import SessionProjectionRegistry from '@tzs/session-projection'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'
import SqliteSessionQueryEngine from '@tzs/session-query-sqlite'

describe('Slice S2: SessionQuery Dual-Mode ownerKind Strict Isolation + FTS5 Search', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('isolates direct (including omitted legacy) sessions from superagent-router and superagent-worker in list and search', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s2-query-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SqlitePersistenceModule, { root: join(dir, 'sessions'), compression: 'none', listConcurrency: 2, frameEvents: 64 })
    await ctx.plugin(SqliteSessionQueryEngine, { path: join(dir, 'search.sqlite'), journalMode: 'wal', openAt: 'startup' })

    const sharedKeyword = 'QuantumKernelDiagnostics'

    const createAndAppend = async (
      idStr: string,
      createdAt: number,
      ownerKind?: SessionOwnerKind,
    ) => {
      const id = SessionId(idStr)
      const handle = await ctx.sessionPersistence.create({
        version: SESSION_FORMAT_VERSION,
        id,
        createdAt,
        isSeeded: false,
        delegationDepth: 0,
        ...(ownerKind === undefined ? {} : { ownerKind }),
      })
      await handle.append([
        {
          type: 'user/message',
          seq: SessionSeq(0),
          time: createdAt + 1,
          surfaceOp: 'append',
          data: createUserMessage({
            content: [{ type: 'text', text: `${sharedKeyword} payload for ${idStr}` }],
            source: { kind: 'user' },
          }),
        },
      ])
      await handle.close()
    }

    await createAndAppend('sess-direct-explicit', 1700000001000, 'direct')
    await createAndAppend('sess-legacy-omitted', 1700000002000, undefined)
    await createAndAppend('sess-sa-router', 1700000003000, 'superagent-router')
    await createAndAppend('sess-sa-worker', 1700000004000, 'superagent-worker')

    const directFiltered = await ctx.sessionQuery.filterSessions([
      { kind: 'owner-kind', values: ['direct'] },
    ])
    expect(directFiltered.map(r => r.header.id).sort()).toEqual([
      'sess-direct-explicit',
      'sess-legacy-omitted',
    ])

    const directSearch = await ctx.sessionQuery.searchSessions({
      query: sharedKeyword,
      sessionFilters: [{ kind: 'owner-kind', values: ['direct'] }],
    })
    expect(directSearch.items.map(hit => hit.header.id).sort()).toEqual([
      'sess-direct-explicit',
      'sess-legacy-omitted',
    ])

    const saFiltered = await ctx.sessionQuery.filterSessions([
      { kind: 'owner-kind', values: ['superagent-router', 'superagent-worker'] },
    ])
    expect(saFiltered.map(r => r.header.id).sort()).toEqual([
      'sess-sa-router',
      'sess-sa-worker',
    ])

    const workerSearch = await ctx.sessionQuery.searchSessions({
      query: sharedKeyword,
      sessionFilters: [{ kind: 'owner-kind', values: ['superagent-worker'] }],
    })
    expect(workerSearch.items.map(hit => hit.header.id)).toEqual(['sess-sa-worker'])
  })
})
