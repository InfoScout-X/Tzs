/**
 * T01 / G-WORKSPACE — the file panel's six endpoints as a desktop Host serves
 * them: mounted by the shipped helper, reached through the real Typert Gateway
 * and the Client's RPC carrier, over a synthetic workspace.
 *
 * The first case is the acceptance record R01/R02 in miniature: before the Host
 * mounts the namespace, the panel's own call reaches the Gateway and finds no
 * endpoint behind it; after `mountWorkspaceFiles`, the same call answers.
 */
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import SessionStore from '@tzs/session'
import TypertRegistry from '@tzs/typert-registry'
import TypertGateway from '@tzs/api-gateway'
import RemoteAccessService from '@tzs/api-remote-access'
import { ConnectionAuthentication, HostConnectionService } from '@tzs/client-connection'
import { createWebConnectionRpc } from '@tzs/client-connection/src/client/rpc.ts'
import {
  mountWorkspaceFiles,
  missingWorkspaceFileMethods,
  unregisteredWorkspaceFileMethods,
  WORKSPACE_FILE_METHODS,
  type WorkspaceFiles,
  type WorkspaceFileSearchRequest,
  type WorkspaceFileWatchFrame,
} from '../src/index.ts'
import { openWorkspace, signal, type Harness } from './harness.ts'
import { mountSearchSubprocess } from './search-harness.ts'

let harness: Harness
let rpc: ReturnType<typeof createWebConnectionRpc>

const CAPS = {
  maxBytes: 8,
  maxFileBytes: 16,
  maxLines: 2,
  maxEntries: 8,
  search: { maxResults: 2, maxEntries: 1000, graceMs: 3000, timeoutMs: 30000, stderrMaxBytes: 65536 },
} as const

beforeEach(async () => {
  harness = await openWorkspace('tzs-workspace-files-desktop-')
  const ctx = harness.ctx
  await ctx.plugin(SessionStore)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGateway)
  await ctx.plugin((scope) => { new ConnectionAuthentication(scope); new HostConnectionService(scope, []) })
  await mountSearchSubprocess(harness)
  ctx.sessions.create(harness.scope.sessionId, { meta: { cwd: harness.workspace, origin: 'subagent' } })
  const connection = ctx.get('connection') as HostConnectionService
  const handler = connection.createSharedFetchHandler('/api')
  rpc = createWebConnectionRpc(async (path, init) => handler.fetch(new Request(new URL(path, 'http://host'), init), connection.browserPeer))

  await mkdir(join(harness.workspace, 'docs'))
  await mkdir(join(harness.workspace, 'src'))
  await mkdir(join(harness.workspace, 'crowded'))
  await mkdir(join(harness.workspace, 'ignored'))
  await writeFile(join(harness.workspace, 'README.md'), 'one\ntwo\nthree\n')
  await writeFile(join(harness.workspace, 'docs', 'guide.md'), 'guide\n')
  await writeFile(join(harness.workspace, 'src', 'a.ts'), 'a\n')
  await writeFile(join(harness.workspace, 'src', 'b.ts'), 'b\n')
  await writeFile(join(harness.workspace, '.hidden.md'), 'hidden\n')
  for (let index = 1; index <= 9; index += 1) await writeFile(join(harness.workspace, 'crowded', `f${index}.txt`), '')
  await writeFile(join(harness.workspace, 'ignored', 'secret.log'), 'secret\n')
  await writeFile(join(harness.workspace, '.gitignore'), 'ignored/\n')
  // ripgrep applies ignore files only inside a repository; an empty `.git` marks one.
  await mkdir(join(harness.workspace, '.git'))
  await symlink(harness.outside, join(harness.workspace, 'docs', 'escape'), 'junction')
})

afterEach(async () => {
  await harness.ctx.fiber.dispose()
  await harness.dispose()
})

const call = (method: string, args: Record<string, unknown>, abort = signal()) =>
  rpc.call('/api', `workspaceFiles/${method}`, { args: { workspaceFileScopeId: harness.scope.sessionId, ...args } }, abort)

const ok = async <T>(method: string, args: Record<string, unknown>): Promise<T> => {
  const result = await call(method, args)
  if (!result.ok) throw new Error(`${method} failed: ${JSON.stringify(result.error)}`)
  return result.value as T
}

const codeOf = async (method: string, args: Record<string, unknown>): Promise<string> => {
  const result = await call(method, args)
  if (result.ok) throw new Error(`${method} was expected to fail`)
  return result.error.code
}

const endpoint = (): WorkspaceFiles => harness.ctx.workspaceFiles

describe('mount', () => {
  it('leaves the panel without an endpoint until mounted, then exports all six', async () => {
    expect(missingWorkspaceFileMethods(harness.ctx)).toEqual([...WORKSPACE_FILE_METHODS])
    // The panel's own call, before the Host mounts the namespace: the carrier
    // answers HTTP 404, which is the R01/R02 failure, not a missing file.
    const before = await call('list', { path: harness.workspace }).then(() => undefined, (error: unknown) => error)
    expect(String(before)).toMatch(/HTTP 404/u)

    await mountWorkspaceFiles(harness.ctx, CAPS)

    expect(missingWorkspaceFileMethods(harness.ctx)).toEqual([])
    expect(await call('list', { path: harness.workspace })).toMatchObject({ ok: true })
    // The desktop gate answers 404 until the Host registers the package's Typert
    // manifest; this fixture never registers one, so the probe names all six.
    expect(unregisteredWorkspaceFileMethods(harness.ctx)).toEqual([...WORKSPACE_FILE_METHODS])
  })
})

describe('list', () => {
  it('lists the session workspace in name order, and truncates only past the entry cap', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const listing = await ok<{ entries: { name: string; type: string }[]; truncated: boolean }>('list', { path: harness.workspace })
    const names = listing.entries.map(entry => entry.name)
    expect(listing.truncated).toBe(false)
    expect(names).toEqual([...names].sort((left, right) => left.localeCompare(right)))
    expect(names).toContain('README.md')
    expect(listing.entries.find(entry => entry.name === 'README.md')?.type).toBe('file')
    expect(listing.entries.find(entry => entry.name === 'src')?.type).toBe('directory')

    const src = await ok<{ entries: { name: string; type: string }[]; truncated: boolean }>('list', { path: 'src' })
    expect(src).toMatchObject({ truncated: false })
    expect(src.entries.map(entry => entry.name)).toEqual(['a.ts', 'b.ts'])

    const crowded = await ok<{ entries: { name: string }[]; truncated: boolean }>('list', { path: 'crowded' })
    expect(crowded.truncated).toBe(true)
    expect(crowded.entries.map(entry => entry.name)).toEqual(['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt', 'f6.txt', 'f7.txt', 'f8.txt'])
  })

  it('refuses a missing directory, a file, and a link that leaves the workspace', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    expect(await codeOf('list', { path: 'missing' })).toBe('workspace-file/not-found')
    expect(await codeOf('list', { path: 'README.md' })).toBe('workspace-file/not-directory')
    expect(await codeOf('list', { path: 'docs/escape' })).toBe('workspace-file/outside-workspace')
  })
})

describe('confinement', () => {
  it('answers outside-workspace over the gateway for every read and listing', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const outsideFile = join(harness.outside, 'secret.txt')
    await writeFile(outsideFile, 'OUTSIDE_SECRET')
    const calls: [string, Record<string, unknown>][] = [
      ['read', { path: outsideFile, range: {} }],
      ['read', { path: '../outside/secret.txt', range: {} }],
      ['read', { path: 'docs/escape/secret.txt', range: {} }],
      ['readBytes', { path: outsideFile, options: { range: { offset: 0, length: 8 } } }],
      ['stat', { path: outsideFile }],
      ['stat', { path: '../outside/secret.txt' }],
      ['stat', { path: 'docs/escape/secret.txt' }],
      ['list', { path: outsideFile }],
      ['list', { path: 'docs/escape/secret.txt' }],
    ]
    for (const [method, args] of calls) {
      const result = await call(method, args)
      expect(result.ok, method).toBe(false)
      if (result.ok) throw new Error('Expected a workspace denial')
      expect(result.error.code).toBe('workspace-file/outside-workspace')
      expect(result.error.message).toBe('Path is outside the workspace')
      expect(result.error.details).toEqual({})
    }
    // The same endpoint still serves this workspace's own files.
    expect(await ok('read', { path: 'README.md', range: {} })).toMatchObject({ text: 'one\ntwo', eof: false })
  })
})

describe('search', () => {
  const request = (query: string, options: Partial<Omit<WorkspaceFileSearchRequest, 'query'>> = {}): WorkspaceFileSearchRequest => ({
    query,
    excludedPaths: [],
    includeHidden: options.includeHidden ?? false,
    respectGitignore: options.respectGitignore ?? false,
  })

  it('matches within the workspace and honours the ignore and hidden rules', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const readme = await ok<{ matches: { path: string }[] }>('search', { request: request('readme') })
    expect(readme.matches.map(match => match.path)).toContain('README.md')

    const ignored = await ok<{ matches: { path: string }[] }>('search', { request: request('secret', { respectGitignore: true }) })
    expect(ignored.matches).toEqual([])
    const ignoredOff = await ok<{ matches: { path: string }[] }>('search', { request: request('secret') })
    expect(ignoredOff.matches.map(match => match.path)).toContain('ignored/secret.log')

    const hidden = await ok<{ matches: { path: string }[] }>('search', { request: request('hidden') })
    expect(hidden.matches).toEqual([])
    const hiddenOn = await ok<{ matches: { path: string }[] }>('search', { request: request('hidden', { includeHidden: true }) })
    expect(hiddenOn.matches.map(match => match.path)).toContain('.hidden.md')
  })

  it('caps the match list', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const bounded = await ok<{ matches: unknown[] }>('search', { request: request('f') })
    expect(bounded.matches).toHaveLength(2)
  })
})

describe('read', () => {
  it('pages lines with the default window and reports the last page', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    expect(await ok('read', { path: 'README.md', range: {} })).toMatchObject({ offset: 1, text: 'one\ntwo', eof: false })
    expect(await ok('read', { path: 'README.md', range: { offset: 3 } })).toMatchObject({ offset: 3, text: 'three', eof: true })
    expect(await ok('read', { path: 'README.md', range: { offset: 99 } })).toMatchObject({ offset: 99, text: '', lines: 0, eof: true })
  })

  it('refuses a page above the line cap', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    expect(await codeOf('read', { path: 'README.md', range: { limit: 3 } })).toBe('gateway/bad-request')
  })
})

describe('readBytes', () => {
  it('reads one window and reports whether it reached the end', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const middle = await ok<{ offset: number; data: Uint8Array; eof: boolean }>('readBytes', { path: 'README.md', options: { range: { offset: 4, length: 3 } } })
    expect(middle.offset).toBe(4)
    expect(new TextDecoder().decode(middle.data)).toBe('two')
    expect(middle.eof).toBe(false)
    const tail = await ok<{ data: Uint8Array; eof: boolean }>('readBytes', { path: 'README.md', options: { range: { offset: 8, length: 8 } } })
    expect(new TextDecoder().decode(tail.data)).toBe('three\n')
    expect(tail.eof).toBe(true)
  })

  it('refuses a window or a whole file above the caps', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    expect(await codeOf('readBytes', { path: 'README.md', options: { range: { length: 9 } } })).toBe('workspace-file/too-large')
    await writeFile(join(harness.workspace, 'big.bin'), new Uint8Array(17))
    expect(await codeOf('readBytes', { path: 'big.bin', options: {} })).toBe('workspace-file/too-large')
  })
})

describe('stat', () => {
  it('reports size and version, and refuses a missing file', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    expect(await ok('stat', { path: 'README.md' })).toMatchObject({
      absolutePath: join(harness.workspace, 'README.md'),
      bytes: 14,
    })
    expect(await codeOf('stat', { path: 'missing.md' })).toBe('workspace-file/not-found')
  })
})

describe('changes', () => {
  const next = <T>(iterator: AsyncIterator<T>): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('timed out waiting for a watch frame')) }, 5000)
    void iterator.next().then((result) => {
      clearTimeout(timer)
      if (result.done === true) reject(new Error('the watch stream ended'))
      else resolve(result.value)
    }, (error: unknown) => {
      clearTimeout(timer)
      reject(error)
    })
  })

  it('confirms readiness per generation and reports a change after one', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const controller = new AbortController()
    const iterator = endpoint().changes(harness.scope, 'src', controller.signal)[Symbol.asyncIterator]()
    expect(await next(iterator)).toEqual({ kind: 'ready' })

    await writeFile(join(harness.workspace, 'src', 'a.ts'), 'a changed\n')
    const frame = await next<WorkspaceFileWatchFrame>(iterator)
    expect(frame.kind).toBe('change')
    if (frame.kind !== 'change') throw new Error('expected a change frame')
    expect(frame.change.absolutePath).toBe(join(harness.workspace, 'src'))

    controller.abort()
    await iterator.return?.()
  })

  it('starts a new generation after a disconnect, and a relist sees what it missed', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    const first = new AbortController()
    const before = endpoint().changes(harness.scope, 'src', first.signal)[Symbol.asyncIterator]()
    expect(await next(before)).toEqual({ kind: 'ready' })
    first.abort()
    await before.return?.()

    await writeFile(join(harness.workspace, 'src', 'b.ts'), 'b changed\n')
    const listed = await ok<{ entries: { name: string }[] }>('list', { path: 'src' })
    expect(listed.entries.map(entry => entry.name)).toEqual(['a.ts', 'b.ts'])

    const second = new AbortController()
    const after = endpoint().changes(harness.scope, 'src', second.signal)[Symbol.asyncIterator]()
    expect(await next(after)).toEqual({ kind: 'ready' })
    await writeFile(join(harness.workspace, 'src', 'b.ts'), 'b changed again\n')
    const frame = await next<WorkspaceFileWatchFrame>(after)
    expect(frame.kind).toBe('change')
    second.abort()
    await after.return?.()
  })
})

describe('a Host that owns its Sessions', () => {
  it('resolves the scope through the Host resolver, not the Session store', async () => {
    await mountWorkspaceFiles(harness.ctx, CAPS)
    // The desktop Host's Direct Chat sessions live in its own index: the Session
    // store has never seen this identity, so the store path alone answers
    // `gateway/lookup-not-found` even though the Remote is mounted and admitted.
    const storeOnly = await rpc.call('/api', 'workspaceFiles/list', {
      args: { workspaceFileScopeId: 'desktop-owned', path: '' },
    }, signal())
    expect(storeOnly.ok).toBe(false)
    if (storeOnly.ok) throw new Error('expected the store path to miss')
    expect(storeOnly.error.code).toBe('gateway/lookup-not-found')

    const release = harness.ctx.provide('workspaceFileScopes', {
      resolve: id => id === 'desktop-owned'
        ? { sessionId: id, workspaceRoot: harness.workspace }
        : undefined,
    })
    try {
      const listed = await rpc.call('/api', 'workspaceFiles/list', {
        args: { workspaceFileScopeId: 'desktop-owned', path: harness.workspace },
      }, signal())
      expect(listed.ok, JSON.stringify(listed)).toBe(true)
      if (!listed.ok) throw new Error('expected the Host resolver to answer')
      const names = (listed.value as { entries: { name: string }[] }).entries.map(entry => entry.name)
      expect(names).toContain('README.md')

      // Declining keeps the store and persistence fallbacks in charge.
      const declined = await rpc.call('/api', 'workspaceFiles/list', {
        args: { workspaceFileScopeId: 'nobody-owns-this', path: '' },
      }, signal())
      expect(declined.ok).toBe(false)
      if (declined.ok) throw new Error('expected a declined identity to fail')
      expect(declined.error.code).toBe('gateway/lookup-not-found')
    } finally {
      release()
    }
  })
})
