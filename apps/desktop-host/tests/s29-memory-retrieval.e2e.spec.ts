// reuse-exempt: S29 retrieval regression — real Host process, real SQLite file, >200 rows in one scope.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { AmeMemoryStore } from '@tzs/ame-memory'
import type { MemoryHit, Page as SearchPage } from '@tzs/contracts'
import { launchSecretArgument } from '@tzs/desktop-ipc'

const root = resolve(import.meta.dirname, '../../..')
const hostEntry = join(root, 'apps/desktop-host/lib/index.js')

const SCOPE = 'workspace:fixture'
const FOREIGN = 'workspace:foreign'

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-s29-retrieval-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }))
  const state = join(dir, 'state')
  await mkdir(state)
  return { state }
}

async function startHost(state: string) {
  const secret = randomBytes(24).toString('hex')
  const child = spawn(process.execPath, [
    hostEntry, '--state-dir', state, '--port', '0', launchSecretArgument(secret),
  ], { cwd: root, env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const exit = once(child, 'exit')
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += String(chunk) })
  onTestFinished(async () => {
    if (child.connected) child.send({ type: 'shutdown' }, error => { if (error && child.exitCode === null) child.kill() })
    const timer = setTimeout(() => { child.kill() }, 5000)
    try { await exit } finally { clearTimeout(timer) }
  })
  const ready = Promise.withResolvers<{ url: string; token: string }>()
  child.on('message', (message: { type: string; url: string; token: string }) => {
    if (message.type === 'starting') child.send({ type: 'secret', secret })
    if (message.type === 'url') ready.resolve(message)
  })
  void exit.then(([code]) => ready.reject(new Error('Host exited ' + String(code) + '\n' + stderr)))
  const timer = setTimeout(() => ready.reject(new Error('Host handshake timed out\n' + stderr)), 15_000)
  const { url, token } = await ready.promise.finally(() => clearTimeout(timer))
  const call = (path: string, method = 'GET', data?: unknown) => fetch(url + '/api/v1' + path, {
    method,
    headers: { 'x-tzs-request': '1', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  })
  return { call }
}

async function json(response: Response, status = 200): Promise<Record<string, unknown>> {
  const body = await response.text()
  expect(response.status, body).toBe(status)
  return JSON.parse(body) as Record<string, unknown>
}

interface Page {
  readonly items: { id: string; status: string; excerpt: string; pinned: boolean; decayScore: number; version: number }[]
  readonly nextCursor: string | null
}

/** Seed 250 rows of one scope plus one same-named foreign row, all on one timestamp so `id ASC` orders pages. */
function seed(state: string) {
  const store = new AmeMemoryStore(join(state, 'memory', 'ame.sqlite'))
  const create = (id: string, scope: string, excerpt: string) => store.applyOperation({
    opType: 'create', memoryId: id, actor: 'fixture', reason: 'seed S29 retrieval',
    candidate: { scope, type: 'fact', entity: 'webhook', attribute: 'retry-policy', valueText: 'shared', excerpt, evidenceRefs: [{ sessionId: 'fixture', seqRange: [1, 1] }] },
  })
  try {
    for (let index = 0; index < 250; index += 1) {
      const suffix = index === 200 ? ' zeta' : ''
      create('mem-' + String(index).padStart(3, '0'), SCOPE, `alpha webhook batch ${String(index)} records the retry policy decision.${suffix}`)
    }
    create('mem-foreign', FOREIGN, 'alpha webhook batch 999 records the retry policy decision.')
    // One marker that only ties on a wildcard, proving the LIKE escaping.
    create('mem-escape', SCOPE, 'alpha_webhook literal underscore')
    store.run('UPDATE memory_entry SET created_at = ?, updated_at = ?', '2021-01-01T00:00:00.000Z', '2021-01-01T00:00:00.000Z')
    store.run('UPDATE memory_entry SET pinned = 1 WHERE id = ?', 'mem-210')
  } finally { store.close() }
}

const ids = (page: Page): string[] => page.items.map(item => item.id)

type Call = (path: string, method?: string, data?: unknown) => Promise<Response>

/** Walk the cursor to the end, returning every row in Host order. */
async function walk(call: Call, query: string, limit = 100): Promise<Page['items']> {
  const seen: Page['items'] = []
  let cursor: string | null = null
  for (let page = 0; page < 10; page += 1) {
    const params = new URLSearchParams({ scope: SCOPE, q: query, limit: String(limit) })
    if (cursor !== null) params.set('cursor', cursor)
    const body = await json(await call('/memory/entries?' + params.toString())) as unknown as Page
    seen.push(...body.items)
    cursor = body.nextCursor
    if (cursor === null) break
  }
  return seen
}

it('S29 retrieval: a Host-side query pages through every match in the scope', async () => {
  const { state } = await scratch()
  seed(state)
  const host = await startHost(state)

  // Every row carrying the needle in this scope comes back across cursor pages, none foreign.
  const rows = await walk(host.call, 'alpha')
  const all = ids({ items: rows, nextCursor: null })
  expect(all).toHaveLength(251)
  expect(new Set(all).size).toBe(251)
  expect(all).not.toContain('mem-foreign')

  // A hit on the first page and a hit on the last page are both reachable by paging.
  expect(all).toContain('mem-010')
  expect(all).toContain('mem-210')
  const first = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, q: 'alpha', limit: '100' }).toString())) as unknown as Page
  expect(ids(first)).toContain('mem-010')
  expect(ids(first)).not.toContain('mem-210')
  expect(first.nextCursor).not.toBeNull()
  expect(first.items[0]).toMatchObject({ status: 'active', pinned: false, version: 1 })
  // The row carries every field the pane renders, so a searched row can still be pinned and inspected.
  expect(Object.keys(first.items[0] ?? {}).sort()).toEqual([
    'accessCount', 'attribute', 'consolidatedInto', 'createdAt', 'decayScore', 'entity', 'evidenceRefs',
    'excerpt', 'id', 'lastAccessedAt', 'pinned', 'scope', 'status', 'type', 'updatedAt', 'valueText', 'version',
  ])
  // Pin state survives paging: mem-210 is three pages in and still reports pinned.
  expect(rows.find(item => item.id === 'mem-210')).toMatchObject({ pinned: true, version: 1 })

  // Only the 201st row matches: it is invisible on page one and found by the query.
  const late = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, q: 'zeta', limit: '100' }).toString())) as unknown as Page
  expect(ids(late)).toEqual(['mem-200'])
  const unfiltered = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, limit: '100' }).toString())) as unknown as Page
  expect(ids(unfiltered)).not.toContain('mem-200')

  // A genuine absence reports no match rather than a broken page.
  const none = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, q: 'no-such-needle' }).toString())) as unknown as Page
  expect(none.items).toEqual([])
  expect(none.nextCursor).toBeNull()

  // `_` and `%` are literals, not wildcards.
  const escaped = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, q: 'alpha_' }).toString())) as unknown as Page
  expect(ids(escaped)).toEqual(['mem-escape'])

  // The same needle in another scope stays in that scope.
  const foreign = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: FOREIGN, q: 'alpha' }).toString())) as unknown as Page
  expect(ids(foreign)).toEqual(['mem-foreign'])

  // A consolidation source stays findable after archiving, so the merge can still be inspected.
  await json(await host.call('/memory/archive', 'POST', { scope: SCOPE, memoryId: 'mem-042' }))
  const archived = await json(await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, q: 'batch 42 ' }).toString())) as unknown as Page
  expect(archived.items).toMatchObject([{ id: 'mem-042', status: 'archived' }])

  // Full-text search also matches structured fields that the excerpt filter never sees.
  expect(await walk(host.call, 'retry-policy')).toEqual([])
  const search = async (query: string, cursor?: string, includeArchived = false, limit = 1) => {
    const params = new URLSearchParams({ scope: SCOPE, q: query, limit: String(limit) })
    if (cursor !== undefined) params.set('cursor', cursor)
    if (includeArchived) params.set('includeArchived', 'true')
    return await json(await host.call('/memory/search?' + params)) as unknown as SearchPage<MemoryHit>
  }
  const indexed = await search('retry-policy')
  expect(indexed.items).toMatchObject([{ memoryId: 'mem-000' }])
  expect(indexed.nextCursor).not.toBeNull()
  expect((await search('retry-policy', indexed.nextCursor!)).items).toMatchObject([{ memoryId: 'mem-001' }])
  const indexedIds: string[] = []
  let cursor: string | undefined
  for (let page = 0; page < 4; page += 1) {
    const indexedPage = await search('retry-policy', cursor, true, 100)
    indexedIds.push(...indexedPage.items.map(item => item.memoryId))
    if (indexedPage.nextCursor === null) break
    cursor = indexedPage.nextCursor
  }
  expect(indexedIds).toEqual(all)
  expect((await search('batch 42 records')).items).toEqual([])
  expect((await search('batch 42 records', undefined, true)).items).toMatchObject([{ memoryId: 'mem-042', status: 'archived' }])
  expect((await host.call('/memory/search?q=retry&includeArchived=true')).status).toBe(400)

  // A blank query is rejected instead of being treated as "everything".
  expect((await host.call('/memory/entries?' + new URLSearchParams({ scope: SCOPE, q: ' ' }).toString())).status).toBe(400)
})
