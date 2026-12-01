import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { createUserMessage } from '@tzs/llm/message'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@tzs/session'
import * as JsonlPersistenceModule from '@tzs/session-persistence-jsonl'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'

describe('Slice S2: SQLite Segment Persistence & Legacy JSONL Takeover', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('persists sessions with ownerKind into sessions.sqlite and imports legacy JSONL sessions seamlessly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s2-sqlite-sess-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    // 1. Seed a legacy JSONL session in the shared root
    const legacyId = SessionId('sess-legacy-jsonl')
    {
      const jsonlCtx = new Context()
      cleanups.push(() => jsonlCtx.fiber.dispose())
      await jsonlCtx.plugin(JsonlPersistenceModule, { root, compression: 'zstd', listConcurrency: 2 })
      const handle = await jsonlCtx.sessionPersistence.create({
        version: SESSION_FORMAT_VERSION,
        id: legacyId,
        createdAt: 1700000010000,
        isSeeded: false,
        delegationDepth: 0,
        ownerKind: 'superagent-router',
      })
      await handle.append([
        {
          type: 'user/message',
          seq: SessionSeq(0),
          time: 1700000010001,
          surfaceOp: 'append',
          data: createUserMessage({
            content: [{ type: 'text', text: 'Legacy router intake message' }],
            source: { kind: 'user' },
          }),
        },
      ])
      await handle.close()
      await jsonlCtx.fiber.dispose()
      cleanups.pop()
    }

    // 2. Boot SQLite segment persistence over the same root
    {
      const sqCtx = new Context()
      cleanups.push(() => sqCtx.fiber.dispose())
      await sqCtx.plugin(SqlitePersistenceModule, { root, compression: 'zstd', listConcurrency: 2, frameEvents: 64 })

      const legacyReader = await sqCtx.sessionPersistence.open(legacyId, 'read')
      const legacyEvents = await legacyReader.read(SessionLogOffset(0))
      expect(legacyEvents.events).toHaveLength(1)
      await legacyReader.close()
      const legacyStat = await sqCtx.sessionPersistence.stat(legacyId)
      expect(legacyStat?.header.ownerKind).toBe('superagent-router')

      const directId = SessionId('sess-sqlite-direct')
      const directWriter = await sqCtx.sessionPersistence.create({
        version: SESSION_FORMAT_VERSION,
        id: directId,
        createdAt: 1700000020000,
        isSeeded: false,
        delegationDepth: 0,
        ownerKind: 'direct',
      })
      await directWriter.append([
        {
          type: 'user/message',
          seq: SessionSeq(0),
          time: 1700000020001,
          surfaceOp: 'append',
          data: createUserMessage({
            content: [{ type: 'text', text: 'Direct chat prompt in sqlite' }],
            source: { kind: 'user' },
          }),
        },
      ])
      await directWriter.close()
      await sqCtx.fiber.dispose()
      cleanups.pop()
    }

    // 3. Reopen SQLite persistence in fresh Context and verify persistence across restart
    const sqCtx2 = new Context()
    cleanups.push(() => sqCtx2.fiber.dispose())
    await sqCtx2.plugin(SqlitePersistenceModule, { root, compression: 'zstd', listConcurrency: 2, frameEvents: 64 })
    const all = await sqCtx2.sessionPersistence.list()
    expect(all.map(s => [s.header.id, s.header.ownerKind]).sort()).toEqual([
      ['sess-legacy-jsonl', 'superagent-router'],
      ['sess-sqlite-direct', 'direct'],
    ])
  })
})
