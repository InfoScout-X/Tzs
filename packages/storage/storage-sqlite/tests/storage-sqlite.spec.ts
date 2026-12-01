import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import Storage from '@tzs/storage'
import * as StorageDomainModule from '@tzs/storage-domain'
import * as StorageJsonModule from '@tzs/storage-json'
import * as StorageSqliteModule from '@tzs/storage-sqlite'
import { z } from 'zod'

const { defineDomain, domainTable } = StorageDomainModule

const PreferencesDomain = defineDomain({
  name: 's2_preferences',
  version: 1,
  global: {
    schema: z.object({ mode: z.enum(['direct-chat', 'superagent']), updatedAt: z.number().int() }),
    initial: { mode: 'direct-chat', updatedAt: 0 },
  },
  tables: {
    workspaces: domainTable<string, { label: string; root: string }>(
      z.object({ label: z.string(), root: z.string() }),
    ),
  },
})

describe('Slice S2: Storage Hub + Domain + SQLite + JSON', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('persists schema-validated domain records across sqlite and json backends and guards double-open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s2-storage-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'storage.sqlite')
    const jsonRoot = join(dir, 'json')

    {
      const ctx = new Context()
      cleanups.push(() => ctx.fiber.dispose())
      await ctx.plugin(Storage)
      await ctx.plugin(StorageSqliteModule, { path: dbPath, journalMode: 'wal' })
      await ctx.plugin(StorageJsonModule, { root: jsonRoot })
      await ctx.plugin(StorageDomainModule, {
        backend: 'sqlite',
        routes: { s2_json_notes: 'json' },
      })

      const domain = await ctx.storage.domain.open(PreferencesDomain)
      expect(domain.global.get()).toEqual({ mode: 'direct-chat', updatedAt: 0 })
      await domain.global.set({ mode: 'superagent', updatedAt: 1700000000000 })
      await domain.table('workspaces').put('ws-1', { label: 'Main', root: dir })

      await expect(ctx.storage.domain.open(PreferencesDomain)).rejects.toThrow(/already open/i)

      const JsonNotesDomain = defineDomain({
        name: 's2_json_notes',
        version: 1,
        tables: {
          notes: domainTable<string, { text: string }>(z.object({ text: z.string() })),
        },
      })
      const jsonDomain = await ctx.storage.domain.open(JsonNotesDomain)
      await jsonDomain.table('notes').put('n-1', { text: 'persisted json note' })

      await domain.close()
      await jsonDomain.close()
      await ctx.fiber.dispose()
      cleanups.pop()
    }

    const probe = new DatabaseSync(dbPath)
    const { user_version } = probe.prepare('PRAGMA user_version').get() as { user_version: number }
    probe.close()
    expect(user_version).toBe(StorageSqliteModule.STORAGE_SQLITE_SCHEMA_VERSION)

    const ctx2 = new Context()
    cleanups.push(() => ctx2.fiber.dispose())
    await ctx2.plugin(Storage)
    await ctx2.plugin(StorageSqliteModule, { path: dbPath, journalMode: 'wal' })
    await ctx2.plugin(StorageDomainModule, { backend: 'sqlite' })
    const reopened = await ctx2.storage.domain.open(PreferencesDomain)
    expect(reopened.global.get()).toEqual({ mode: 'superagent', updatedAt: 1700000000000 })
    expect(reopened.table('workspaces').get('ws-1')).toEqual({ label: 'Main', root: dir })
    await reopened.close()
  })
})
