import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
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

describe('bounded SQLite paging view', () => {
  it.each(['none', 'zstd'] as const)('decodes %s without changing replay, cursor, or overflow behavior', async compression => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-m22-sqlite-view-'))
    const ctx = new Context()
    try {
      await ctx.plugin(SqlitePersistenceModule, { root, compression, listConcurrency: 1, frameEvents: 64 })
      const id = SessionId('sess-sqlite-bounded-view')
      const count = 24
      const events = Array.from({ length: count }, (_, n) => ({
        type: 'user/message' as const,
        seq: SessionSeq(n),
        time: 1700000020001 + n,
        surfaceOp: 'append' as const,
        data: createUserMessage({
          content: [{ type: 'text', text: String(n) + ':content-' + 'x'.repeat(n === 0 ? 1_950_000 : 910_000) }],
          source: { kind: 'user' },
        }),
      }))
      {
        await using writer = await ctx.sessionPersistence.create({
          version: SESSION_FORMAT_VERSION, id, createdAt: 1700000020000,
          isSeeded: false, delegationDepth: 0, ownerKind: 'direct',
        })
        await writer.append(events)
        await writer.flush()
      }
      {
        using db = new DatabaseSync(join(root, '.segments', 'sessions.sqlite'), { readOnly: true })
        const frames = db.prepare('SELECT start_seq, end_seq, length(payload) AS bytes FROM frames ORDER BY start_seq').all()
        expect(frames).toHaveLength(compression === 'zstd' ? 1 : 3)
        let next = 0
        for (const frame of frames) {
          expect(frame['start_seq']).toBe(next)
          next = Number(frame['end_seq'])
          if (compression === 'none') expect(Number(frame['bytes'])).toBeLessThanOrEqual(8 * 1024 * 1024)
        }
        expect(next).toBe(count)
      }
      await using reader = await ctx.sessionPersistence.open(id, 'read')
      expect(reader.readProjected).toBeTypeOf('function')
      if (reader.readProjected === undefined) throw new Error('SQLite view missing')
      const projection = {
        maxLineBytes: 2 * 1024 * 1024,
        lineLimitError: () => new Error('test-line-limit'),
        projectUtf8: (line: Uint8Array) => {
          const row = JSON.parse(Buffer.from(line.buffer, line.byteOffset, line.byteLength).toString('utf8')) as {
            data: { content: [{ text: string }] }; seq: number
          }
          row.data.content[0].text = row.data.content[0].text.slice(0, 16)
          return JSON.stringify(row)
        },
      }
      for (const offset of [0, 1, count - 1]) {
        const view = await reader.readProjected(offset, 1, projection)
        expect(view.events).toMatchObject([{ seq: offset,
          data: { content: [{ text: (String(offset) + ':content-xxxxxx').slice(0, 16) }], source: { kind: 'user' } },
        }])
      }
      if (compression === 'none') {
        let previewCalls = 0
        const preview = {
          ...projection,
          cacheClass: 'preview' as const,
          projectUtf8: (line: Uint8Array) => {
            previewCalls += 1
            return projection.projectUtf8(line)
          },
        }
        const body = {
          ...projection,
          projectUtf8: (line: Uint8Array) => {
            const row = JSON.parse(projection.projectUtf8(line)) as { data: { content: [{ text: string }] } }
            row.data.content[0].text += ':body'
            return JSON.stringify(row)
          },
        }
        const initial = await reader.readProjected(0, 1, preview)
        const projectedCount = previewCalls
        expect(projectedCount).toBeGreaterThan(1)
        expect((await reader.readProjected(0, 1, body)).events).toMatchObject([{
          seq: 0, data: { content: [{ text: '0:content-xxxxxx:body' }] },
        }])
        expect(await reader.readProjected(0, 1, preview)).toEqual(initial)
        expect(previewCalls).toBe(projectedCount)
      }
      expect((await reader.read()).events).toEqual(events)
      expect((await reader.readProjected(count, 1, projection)).events).toHaveLength(0)
      const limited = { ...projection, maxLineBytes: 128 }
      await expect(reader.readProjected(0, 1, limited)).rejects.toMatchObject({ cause: { message: 'test-line-limit' } })
      const aborted = AbortSignal.abort(new Error('halt test read'))
      await expect(reader.readProjected(0, 1, projection, { signal: aborted })).rejects.toThrow('halt test read')
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  }, 15_000)
})
