import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { createUserMessage } from '@tzs/llm/message'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@tzs/session'
import { SessionAlreadyOwnedError } from '@tzs/session-persistence'
import * as JsonlPersistenceModule from '@tzs/session-persistence-jsonl'

describe('Slice S2: JSONL Persistence + Zstd + Win32 Lease Contention + ownerKind', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  for (const compression of ['none', 'zstd'] as const) {
    it(`round-trips ownerKind & events under ${compression} compression and enforces single-writer lease`, async () => {
      const root = mkdtempSync(join(tmpdir(), `tzs-s2-jsonl-${compression}-`))
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))

      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await ctx.plugin(JsonlPersistenceModule, { root, compression, listConcurrency: 2 })

      const id = SessionId(`sess-jsonl-${compression}`)
      const createdAt = 1700000001000
      const writer = await ctx.sessionPersistence.create({
        version: SESSION_FORMAT_VERSION,
        id,
        createdAt,
        isSeeded: false,
        delegationDepth: 0,
        ownerKind: 'superagent-worker',
      })

      await writer.append([
        {
          type: 'user/message',
          seq: SessionSeq(0),
          time: createdAt + 1,
          surfaceOp: 'append',
          data: createUserMessage({
            content: [{ type: 'text', text: 'Run task via worker' }],
            source: { kind: 'user' },
          }),
        },
      ])
      await writer.flush()

      // Concurrent write open while writer handle holds the Win32 CreateSemaphoreW lease must fail with SessionAlreadyOwnedError
      await expect(ctx.sessionPersistence.open(id, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)

      // Read-only open succeeds concurrently
      const reader = await ctx.sessionPersistence.open(id, 'read')
      const readRes = await reader.read(SessionLogOffset(0))
      expect(readRes.events).toHaveLength(1)
      expect(readRes.events[0]!.type).toBe('user/message')
      await reader.close()

      // Release write lock and re-acquire write ownership
      await writer.close()
      const writer2 = await ctx.sessionPersistence.open(id, 'write')
      const stat = await ctx.sessionPersistence.stat(id)
      expect(stat?.header.ownerKind).toBe('superagent-worker')
      await writer2.close()
    })
  }
})
