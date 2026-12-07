/**
 * Node-half composition diagnostics: `tzs.client` declaration scan, module-graph
 * ordering, combo partitioning, boot injections, and the `/plugins` route.
 * Fixtures are real `node_modules/<pkg>/package.json` trees so resolution goes
 * through Node's own resolver exactly as it does in a running host.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, FiberState } from '@tzs/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderIndexInjections, type WebResourceRoute, type WebRoute } from '@tzs/host-webserver'
import { ClientModuleRegistry, bootInjections, orderByModuleGraph } from '../src/index.ts'
import type { WebBootEntry, WebBootGraph } from '../src/index.ts'
import * as modulesClient from '../src/client/index.ts'
import { PLATFORM_MODULES } from '../../web/src/platform.ts'

const MODULES_ID = '@tzs/client-modules'
const UI_RENDERER_ID = '@tzs/client-ui-renderer'

/** Document-relative combo reference, the form the browser sees. */
function comboReference(ids: readonly string[], rev: string, sourceMap = false): string {
  return `plugins/??${ids.map(id => `${id}/client.js${sourceMap ? '.map' : ''}`).join(',')}&rev=${rev}`
}

/** Document-relative chunk reference. */
function chunkReference(id: string, fileName: string, rev: string): string {
  return `plugins/${id}/${fileName}?rev=${rev}`
}

const BOOTSTRAP_URL = comboReference([MODULES_ID], 'boot')
const APPLICATION_URL = comboReference([UI_RENDERER_ID], 'app')

let root: string | undefined
const contexts: { ctx: Context; ready?: Promise<WebResourceRoute> }[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(async ({ ctx, ready }) => {
    await ready
    await ctx.fiber.dispose()
  }))
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  root = undefined
})

/** Create the fixture root once; every package lands under its own `node_modules/`. */
function fixtureRoot(): string {
  root ??= realpathSync(mkdtempSync(join(tmpdir(), 'tzs-client-modules-')))
  return root
}

/**
 * Write one package manifest.
 * @param packageName - package name, scoped or bare.
 * @param metadata - extra manifest fields merged after the defaults.
 * @returns absolute path of the declared `./client` bundle.
 */
function writePackage(packageName: string, metadata: Record<string, unknown> = { tzs: { client: { platform: 'web' } } }): string {
  const pkgRoot = join(fixtureRoot(), 'node_modules', ...packageName.split('/'))
  const clientPath = join(pkgRoot, 'lib', 'client.js')
  mkdirSync(pkgRoot, { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: packageName,
    exports: {
      './client': './lib/client.js',
      './package.json': './package.json',
    },
    ...metadata,
  }))
  return clientPath
}

/**
 * Write one package with a built client bundle.
 * @param packageName - package name.
 * @param client - extra `tzs.client` fields.
 * @returns absolute path of the built bundle.
 */
function writeBuiltPackage(packageName: string, client: Record<string, unknown> = {}): string {
  const clientPath = writePackage(packageName, { tzs: { client: { platform: 'web', ...client } } })
  mkdirSync(dirname(clientPath), { recursive: true })
  writeFileSync(clientPath, 'module.exports = {}\n')
  return clientPath
}

interface ConstructOptions {
  contextBaseUrl?: string
  entryBaseUrl?: string
  internal?: unknown
  onEntries?: () => void
}

/** Mount a registry over a loader that yields exactly `packageNames`. */
function constructWithRoute(packageNames: readonly string[], options: ConstructOptions = {}): {
  context: Context
  service: ClientModuleRegistry
  route: Promise<WebResourceRoute>
} {
  const ctx = new Context()
  const owned: { ctx: Context; ready?: Promise<WebResourceRoute> } = { ctx }
  contexts.push(owned)
  if (options.contextBaseUrl !== undefined) ctx.baseUrl = options.contextBaseUrl
  else ctx.baseUrl = `${pathToFileURL(fixtureRoot()).href}/`
  ctx.provide('loader', {
    internal: options.internal,
    *entries() {
      options.onEntries?.()
      for (const packageName of packageNames) {
        yield {
          options: { name: packageName },
          fiber: { ctx: { fiber: {} } },
          disabled: false,
          parent: { tree: { ctx: { baseUrl: options.entryBaseUrl ?? ctx.baseUrl } } },
        }
      }
    },
  })
  const route = Promise.withResolvers<WebResourceRoute>()
  ctx.provide('webServer', {
    port: 0,
    register: (candidate: WebRoute | WebResourceRoute) => {
      if (candidate.path === '/plugins' && 'resource' in candidate) route.resolve(candidate)
      return () => {}
    },
    tapIndex: () => () => {},
  })
  const service = new ClientModuleRegistry(ctx)
  owned.ready = route.promise
  return { context: ctx, service, route: route.promise }
}

/** Mount a registry over `packageNames` without capturing the route. */
function construct(packageNames: readonly string[]): ClientModuleRegistry {
  return constructWithRoute(packageNames).service
}

/** Issue one request against the captured `/plugins` route. */
async function routeRequest(
  route: Promise<WebResourceRoute>,
  url: string,
  method = 'GET',
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const { resource } = await route
  const response = await resource(new Request(new URL(url, 'http://localhost/'), { method, headers }))
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: Buffer.from(await response.arrayBuffer()),
  }
}

/** Drive one loader entry arrival through the microtask flush. */
function emitLoaderEntryChange(context: Context, name: string): void {
  context.emit('internal/plugin', { entry: { options: { name } }, parent: { fiber: {} } } as never)
}

/** Extract the inline facade script the boot rows render into `head`. */
function facadeSource(html: string): string {
  const source = /<head><script>([\s\S]*?)<\/script>/.exec(html)?.[1]
  if (source === undefined) throw new Error('missing injected ModuleLoader facade script')
  return source
}

/** Row fixture for the ordering tests. */
function row(id: string, fields: { external?: string[] } = {}): WebBootEntry {
  return {
    id,
    url: comboReference([id], '0'),
    rev: '0',
    ...(fields.external === undefined ? {} : { external: fields.external }),
  }
}

describe('module graph order', () => {
  it('places a requested provider before its consumer', () => {
    const ordered = orderByModuleGraph([
      row('ui', { external: ['slots'] }),
      row('slots', { external: ['render'] }),
      row('render'),
    ])
    expect(ordered.map(entry => entry.id)).toEqual(['render', 'slots', 'ui'])
  })

  it('places a shared provider once, before both branches of a diamond', () => {
    const ordered = orderByModuleGraph([
      row('app', { external: ['left', 'right'] }),
      row('left', { external: ['vendor'] }),
      row('right', { external: ['vendor'] }),
      row('vendor'),
    ])
    expect(ordered.map(entry => entry.id)).toEqual(['vendor', 'left', 'right', 'app'])
  })

  it('resolves a trailing /client request to the owning package row', () => {
    const ordered = orderByModuleGraph([
      row('ui', { external: ['runtime/client'] }),
      row('runtime'),
    ])
    expect(ordered.map(entry => entry.id)).toEqual(['runtime', 'ui'])
  })

  it('leaves a static-table name in place: it adds no graph edge', () => {
    const ordered = orderByModuleGraph([
      row('consumer', { external: ['@tzs/cordis'] }),
      row('other'),
    ])
    expect(ordered.map(entry => entry.id)).toEqual(['consumer', 'other'])
  })

  it('rejects a cycle and names the packages on it', () => {
    expect(() => orderByModuleGraph([
      row('a', { external: ['b'] }),
      row('b', { external: ['a'] }),
    ])).toThrow('client-modules: module graph cycle a -> b -> a')
  })

  it('rejects a row that requests itself', () => {
    expect(() => orderByModuleGraph([row('solo', { external: ['solo'] })])).toThrow(
      'client-modules: "solo" requests module "solo" that it answers itself',
    )
  })

  it('aligns the graph order with the loader scan order', () => {
    writeBuiltPackage('@fixture/consumer', { external: ['@fixture/dependency'] })
    writeBuiltPackage('@fixture/dependency')
    const service = construct(['@fixture/consumer', '@fixture/dependency'])
    expect(service.graph().entries.map(entry => entry.id)).toEqual(['@fixture/dependency', '@fixture/consumer'])
  })

  it('reports a cross-package cycle with scoped names', () => {
    expect(() => orderByModuleGraph([
      row('@fixture/cycle-a', { external: ['@fixture/cycle-b'] }),
      row('@fixture/cycle-b', { external: ['@fixture/cycle-a'] }),
    ])).toThrow('client-modules: module graph cycle @fixture/cycle-a -> @fixture/cycle-b -> @fixture/cycle-a')
  })
})

describe('boot injections', () => {
  const graph: WebBootGraph = {
    rev: 'graph',
    entries: [
      { id: MODULES_ID, url: comboReference([MODULES_ID], 'm'), rev: 'm' },
      { id: UI_RENDERER_ID, url: comboReference([UI_RENDERER_ID], 'r'), rev: 'r' },
    ],
    batches: [
      { phase: 'bootstrap', url: BOOTSTRAP_URL, rev: 'boot', entries: [MODULES_ID] },
      { phase: 'application', url: APPLICATION_URL, rev: 'app', entries: [UI_RENDERER_ID] },
    ],
  }

  it('orders the facade before preloads, blocking scripts, and the graph global', () => {
    const html = renderIndexInjections(
      '<html><head></head><body><script type="module" src="/index.js"></script></body></html>',
      bootInjections(graph),
    )
    const src = (url: string): string => url.replaceAll('&', '&amp;')
    const positions = [
      '<head><script>',
      `<link rel="preload" as="script" href="${src(APPLICATION_URL)}">`,
      `<script src="${src(BOOTSTRAP_URL)}"></script>`,
      'globalThis["__TZS_BOOT__"] = ',
      '<script type="module" src="/index.js">',
    ].map(markup => html.indexOf(markup))
    for (const position of positions) expect(position).toBeGreaterThanOrEqual(0)
    expect(positions).toEqual([...positions].sort((left, right) => left - right))
  })

  it('preloads every application batch and blocks on every bootstrap batch', () => {
    const second: WebBootGraph = {
      ...graph,
      batches: [
        ...graph.batches,
        {
          phase: 'application',
          url: comboReference([UI_RENDERER_ID, '@tzs/client-ui-chat'], 'app2'),
          rev: 'app2',
          entries: [UI_RENDERER_ID, '@tzs/client-ui-chat'],
        },
      ],
    }
    const rows = bootInjections(second)
    expect(rows.flatMap(entry => entry.kind === 'script-preload' ? [entry.src] : [])).toEqual([
      APPLICATION_URL,
      comboReference([UI_RENDERER_ID, '@tzs/client-ui-chat'], 'app2'),
    ])
    expect(rows.filter(entry => entry.kind === 'script-src').map(entry => entry.src)).toEqual([BOOTSTRAP_URL])
    expect(rows.at(-1)).toEqual({ kind: 'global', name: '__TZS_BOOT__', value: second })
  })

  it('builds the live module system from the queued bootstrap registration', () => {
    const html = renderIndexInjections('<html><head></head><body></body></html>', bootInjections(graph))
    const window: { __ModuleLoader__?: Parameters<typeof modulesClient.createClientModuleSystem>[0] } = {}
    new Function('window', facadeSource(html))(window)
    expect(window.__ModuleLoader__?.mode).toBe('queue')
    const target = window.__ModuleLoader__
    expect(target).toBeDefined()
    if (target === undefined) return
    target.load({ id: MODULES_ID, factory: () => modulesClient })
    const system = target.create({
      boot: graph,
      staticModules: [],
      loadBundle: async (url: string) => {
        expect(url).toBe(APPLICATION_URL)
        target.load({ id: UI_RENDERER_ID, factory: () => ({ marker: 'ui-renderer' }) })
      },
    })
    expect(target.mode).toBe('live')
    expect(target.pendingQueue).toEqual([])
    expect(system.manifest.rev).toBe('graph')
  })

  it('refuses a second module-system boot', () => {
    const html = renderIndexInjections('<html><head></head><body></body></html>', bootInjections(graph))
    const window: { __ModuleLoader__?: Parameters<typeof modulesClient.createClientModuleSystem>[0] } = {}
    new Function('window', facadeSource(html))(window)
    const target = window.__ModuleLoader__!
    target.load({ id: MODULES_ID, factory: () => modulesClient })
    target.create({ boot: graph, staticModules: [], loadBundle: async () => {} })
    expect(() => target.create({ boot: graph, staticModules: [], loadBundle: async () => {} })).toThrow(
      'client-modules: window.__ModuleLoader__.create called after module-system boot',
    )
  })

  it('fails when the HTML never preloaded the modules bundle', () => {
    const html = renderIndexInjections('<html><head></head><body></body></html>', bootInjections(graph))
    const window: { __ModuleLoader__?: Parameters<typeof modulesClient.createClientModuleSystem>[0] } = {}
    new Function('window', facadeSource(html))(window)
    expect(() => window.__ModuleLoader__!.create({ boot: graph, staticModules: [], loadBundle: async () => {} })).toThrow(
      `client-modules: HTML did not preload ${MODULES_ID}/client.js`,
    )
  })
})

describe('client bundle activation', () => {
  it('scans once per flush and forgets entries that left the loader', async () => {
    const names = ['@fixture/scan-first', '@fixture/scan-second', '@fixture/scan-retained']
    for (const name of names) writeBuiltPackage(name)
    const scans = vi.fn()
    const { context, service } = constructWithRoute(names, { onEntries: scans })
    expect(service.graph().entries).toHaveLength(3)
    const afterConstruction = scans.mock.calls.length
    scans.mockClear()
    const removed = names.splice(0, 2)
    for (const name of [...removed, removed[0]!]) emitLoaderEntryChange(context, name)
    await Promise.resolve()
    expect(scans).toHaveBeenCalledTimes(1)
    expect(service.graph().entries.map(entry => entry.id)).toEqual(names)
    for (const name of removed) expect(service.clientPath(name)).toBeUndefined()
    expect(afterConstruction).toBeGreaterThan(0)
  })

  it('drops a fiber that carries no loader entry', async () => {
    writeBuiltPackage('@fixture/no-entry')
    const scans = vi.fn()
    const { context, service } = constructWithRoute(['@fixture/no-entry'], { onEntries: scans })
    scans.mockClear()
    context.emit('internal/plugin', context.fiber)
    await Promise.resolve()
    expect(scans).not.toHaveBeenCalled()
    expect(service.graph().entries.map(entry => entry.id)).toEqual(['@fixture/no-entry'])
  })

  it('publishes the release identity and reads it back from the graph', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    const mount = async (commit?: string) => {
      if (commit === undefined) vi.unstubAllEnvs()
      else vi.stubEnv('TZS_CLIENT_COMMIT_HASH', commit)
      const ctx = new Context()
      const owned: { ctx: Context } = { ctx }
      contexts.push(owned)
      ctx.provide('loader', { entries: () => [] })
      await ctx.plugin(ClientModuleRegistry)
      vi.unstubAllEnvs()
      return ctx.get('clientModules')!.graph()
    }
    const withCommit = await mount('abc1234')
    expect(withCommit.release).toEqual({ version, commit: 'abc1234' })
    expect(bootInjections(withCommit).at(-1)).toEqual({ kind: 'global', name: '__TZS_BOOT__', value: withCommit })
    expect(modulesClient.parseBootManifest(withCommit).release).toEqual({ version, commit: 'abc1234' })
    expect((await mount()).release).toEqual({ version })
  })

  it('registers the bundle route only while the Web carrier lives', async () => {
    const ctx = new Context()
    const owned: { ctx: Context } = { ctx }
    contexts.push(owned)
    ctx.provide('loader', { entries: () => [] })
    const routes = new Set<WebRoute | WebResourceRoute>()
    const mountServer = () => ctx.plugin((serverCtx) => {
      serverCtx.provide('webServer', {
        port: 0,
        register: (candidate: WebRoute | WebResourceRoute) => {
          routes.add(candidate)
          return () => { routes.delete(candidate) }
        },
        tapIndex: () => () => {},
      })
    })
    const modules = await ctx.plugin(ClientModuleRegistry)
    const service = ctx.get('clientModules')!
    expect(service.graph().entries).toEqual([])
    expect((await service.fetchBundle(new Request('http://localhost/plugins/missing'))).status).toBe(404)
    const server = mountServer()
    await expect.poll(() => routes.size).toBe(1)
    await server.dispose()
    expect(routes.size).toBe(0)
    expect(modules.state).toBe(FiberState.ACTIVE)
  })

  it('aggregates a missing bundle into one actionable composition error', () => {
    writePackage('@fixture/unbuilt')
    expect(() => construct(['@fixture/unbuilt'])).toThrow(/client-modules: 1 client package failed to compose/)
    try {
      construct(['@fixture/unbuilt'])
    } catch (error) {
      const message = (error as Error).message
      expect(message).toContain('client bundles not found; run `pnpm run build` before launch:')
      expect(message).toContain('    - package: @fixture/unbuilt')
      expect(message).toContain('      path: ')
    }
  })

  it('refuses a declaration without a ./client export', () => {
    const pkgRoot = join(fixtureRoot(), 'node_modules', '@fixture', 'no-export')
    mkdirSync(pkgRoot, { recursive: true })
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@fixture/no-export',
      exports: { './package.json': './package.json' },
      tzs: { client: { platform: 'web' } },
    }))
    expect(() => construct(['@fixture/no-export'])).toThrow(
      'client-modules: @fixture/no-export declares tzs.client but exports no "./client" bundle',
    )
  })

  it('skips a declaration whose platform is not web', () => {
    writePackage('@fixture/node-platform', { tzs: { client: { platform: 'node' } } })
    expect(construct(['@fixture/node-platform']).graph().entries).toEqual([])
  })

  it('carries the external request onto the row and omits an empty one', () => {
    writeBuiltPackage('@fixture/with-external', { external: ['react'] })
    writeBuiltPackage('@fixture/without-external')
    const graph = construct(['@fixture/with-external', '@fixture/without-external']).graph()
    const withExternal = graph.entries.find(entry => entry.id === '@fixture/with-external')
    const withoutExternal = graph.entries.find(entry => entry.id === '@fixture/without-external')
    expect(withExternal?.external).toEqual(['react'])
    expect(withoutExternal).not.toHaveProperty('external')
  })
})

describe('combo partitioning', () => {
  const LIMIT = 3 * 1024

  it('keeps every generated combo URL inside the request-target limit', async () => {
    const packageNames = Array.from({ length: 48 }, (_, index) => `@fixture/combo-url-${String(index).padStart(3, '0')}-${'x'.repeat(40)}`)
    for (const packageName of packageNames) {
      const clientPath = writeBuiltPackage(packageName)
      writeFileSync(`${clientPath}.map`, JSON.stringify({ version: 3, names: [], mappings: 'AAAA', sources: ['src/index.ts'] }))
    }
    const { service, route } = constructWithRoute(packageNames)
    const batches = service.graph().batches
    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flatMap(batch => batch.entries)).toEqual(packageNames)
    for (const batch of batches) {
      expect(Buffer.byteLength(batch.url)).toBeLessThanOrEqual(LIMIT)
      expect(Buffer.byteLength(comboReference(batch.entries, batch.rev, true))).toBeLessThanOrEqual(LIMIT)
      expect((await routeRequest(route, `/${batch.url}`)).status).toBe(200)
      expect((await routeRequest(route, `/${comboReference(batch.entries, batch.rev, true)}`)).status).toBe(200)
    }
    for (let index = 1; index < batches.length; index += 1) {
      const left = batches[index - 1]!
      const right = batches[index]!
      const merged = comboReference([...left.entries, ...right.entries], left.rev, true)
      expect(Buffer.byteLength(merged)).toBeGreaterThan(LIMIT)
    }
  })

  it('keeps a single long package row in one batch that still fits', () => {
    const packageName = `@fixture/single-${'y'.repeat(180)}`
    writeBuiltPackage(packageName)
    const batches = construct([packageName]).graph().batches
    expect(batches).toHaveLength(1)
    expect(batches[0]!.entries).toEqual([packageName])
    expect(Buffer.byteLength(comboReference(batches[0]!.entries, batches[0]!.rev, true))).toBeLessThanOrEqual(LIMIT)
  })
})

describe('S14: desktop web-app roster', () => {
  it('composes every specified client artifact with a complete dependency roster and serves revisioned batches', async () => {
    const repo = resolve(import.meta.dirname, '../../../..')
    const spec = readFileSync(join(repo, 'feasibility-study/19-dsh-ecosystem-integration-and-ponytail-spec.md'), 'utf8')
    const appendixStart = spec.indexOf('## 附录 A：')
    const appendixEnd = spec.indexOf('## 附录 B：', appendixStart)
    expect(appendixStart).toBeGreaterThan(-1)
    expect(appendixEnd).toBeGreaterThan(appendixStart)
    const appendix = spec.slice(appendixStart, appendixEnd)
    const namedPackages = [...appendix.matchAll(/^\| \d+ \| (.*?) \|/gm)].map((match) => {
      const path = match[1]!.replaceAll('*', '')
      return path.includes('/') ? path : `client/${path}`
    })
    const otherPackages = [...appendix.matchAll(/^\| `@deepseek-ai\/[^\x60]+` \| `([^\x60]+)`/gm)]
      .map((match) => match[1]!)
    expect(namedPackages).toHaveLength(65)
    expect(otherPackages).toHaveLength(9)

    const basePackages = ['api/gateway', 'api/remote-access', 'typert/registry']
    const modelProviders = ['agent/llm-provider-ollama', 'agent/llm-provider-lm-studio', 'agent/llm-provider-byok']
    const packagePaths = [...namedPackages, ...otherPackages, ...basePackages, ...modelProviders]
    expect(new Set(packagePaths).size).toBe(packagePaths.length)
    const desktopPackages: unknown = JSON.parse(readFileSync(join(repo, 'apps/web/client-packages.json'), 'utf8'))
    expect(desktopPackages).toStrictEqual(packagePaths)
    const sources = packagePaths.map((path) => join(repo, 'packages', path, 'package.json'))
    const names = sources.map((path) => (JSON.parse(readFileSync(path, 'utf8')) as { name: string }).name)
    const { service, route } = constructWithRoute(sources.map((source) => pathToFileURL(source).href))
    const graph = service.graph()
    expect(graph.entries.map((entry) => entry.id).sort()).toStrictEqual([...names].sort())
    const dependencies = new Set<string>([...names, ...PLATFORM_MODULES])
    for (const entry of graph.entries) {
      for (const dependency of entry.inject ?? []) {
        expect(dependencies.has(dependency), `${entry.id} injects missing ${dependency}`).toBe(true)
      }
      expect(service.clientPath(entry.id), entry.id).toBeDefined()
    }
    const manifest = modulesClient.parseBootManifest(graph)
    expect(manifest.plugins.map(({ id }) => id).sort()).toStrictEqual([...names].sort())
    // Rows outside the first screen's closure stay in the graph but join no initial batch,
    // so the batches carry exactly the roster minus the deferred tier.
    const deferred = manifest.plugins.filter(row => row.deferred).map(row => row.id)
    expect(deferred.length).toBeGreaterThan(0)
    const batched = graph.batches.flatMap(({ entries }) => entries)
    expect(batched.sort()).toStrictEqual([...names].filter(name => !deferred.includes(name)).sort())
    for (const id of deferred) expect(names).toContain(id)
    for (const batch of graph.batches) {
      expect(Buffer.byteLength(batch.url)).toBeLessThanOrEqual(3 * 1024)
      const response = await routeRequest(route, `/${batch.url}`)
      expect(response.status, batch.url).toBe(200)
      expect(response.body.length, batch.url).toBeGreaterThan(0)
      const stale = batch.url.replace(/&rev=.*/, '&rev=stale')
      expect((await routeRequest(route, `/${stale}`)).status).toBe(404)
    }
  })
})

describe('plugin route', () => {
  it('serves the combo script with a map reference and never reads maps for scripts', async () => {
    const packageName = '@fixture/combo'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(clientPath, 'module.exports = { marker: "combo" }\n//# sourceMappingURL=client.js.map\n')
    writeFileSync(`${clientPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['../../../packages/client/demo/src/index.tsx', 'https://cdn.example.test/library.js'],
    }))
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const script = await routeRequest(route, `/${row.url}`)
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const text = script.body.toString('utf8')
    expect(text).toContain('module.exports = { marker: "combo" }')
    // The trailer resolves against the script's own directory, so it is the bare combo search.
    expect(text).toContain(`//# sourceMappingURL=??${packageName}/client.js.map&rev=${row.rev}`)
    expect(text).not.toContain('sourceMappingURL=client.js.map')
  })

  it('relocates authored map sources against the plugin route', async () => {
    const packageName = '@fixture/source-map'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(`${clientPath}.map`, JSON.stringify({
      version: 3,
      names: [],
      mappings: 'AAAA',
      sources: ['../../../packages/client/demo/src/index.tsx', 'https://cdn.example.test/library.js'],
    }))
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const response = await routeRequest(route, `/${comboReference([packageName], row.rev, true)}`)
    expect(response.status).toBe(200)
    expect(response.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
    })
    const map = JSON.parse(response.body.toString('utf8')) as {
      version: number
      file: string
      sections: { offset: { line: number; column: number }; map: { sources: string[] } }[]
    }
    expect(map.version).toBe(3)
    expect(map.file).toBe('client.js')
    expect(map.sections).toHaveLength(1)
    expect(map.sections[0]!.offset).toEqual({ line: 0, column: 0 })
    expect(map.sections[0]!.map.sources).toEqual([
      '/packages/client/demo/src/index.tsx',
      'https://cdn.example.test/library.js',
    ])
  })

  it('answers HEAD without a body and rejects other methods', async () => {
    const packageName = '@fixture/methods'
    writeBuiltPackage(packageName)
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const head = await routeRequest(route, `/${row.url}`, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.body).toHaveLength(0)
    expect(head.headers['content-type']).toBe('text/javascript; charset=utf-8')
    const post = await routeRequest(route, `/${row.url}`, 'POST')
    expect(post.status).toBe(405)
  })

  it('rejects a stale revision and an unknown path', async () => {
    const packageName = '@fixture/stale'
    writeBuiltPackage(packageName)
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    expect((await routeRequest(route, `/${comboReference([packageName], 'stale')}`)).status).toBe(404)
    expect((await routeRequest(route, '/plugins/@fixture/stale/client.js')).status).toBe(404)
    expect((await routeRequest(route, '/plugins/@fixture/unknown/client.js')).status).toBe(404)
    expect((await routeRequest(route, `/${row.url}`)).status).toBe(200)
  })

  it('serves a package-local chunk only after it exists on disk', async () => {
    const packageName = '@fixture/chunk'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(clientPath, 'module.exports = { load: () => require.async("./client.terminal.js") }\n')
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    expect((await routeRequest(route, `/${chunkReference(packageName, 'client.terminal.js', row.rev)}`)).status).toBe(404)
    writeFileSync(join(dirname(clientPath), 'client.terminal.js'), 'module.exports = { marker: "terminal chunk" }\n')
    const served = await routeRequest(route, `/${chunkReference(packageName, 'client.terminal.js', row.rev)}`)
    expect(served.status).toBe(200)
    expect(served.body.toString('utf8')).toContain('terminal chunk')
  })

  it('never serves the Node client bundle as a browser chunk', async () => {
    const packageName = '@fixture/node-half'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(join(dirname(clientPath), 'client.node.js'), 'module.exports = {}\n')
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    expect((await routeRequest(route, `/${chunkReference(packageName, 'client.node.js', row.rev)}`)).status).toBe(404)
  })

  it('keeps a scoped package named "assets" on the chunk route', async () => {
    const packageName = '@fixture/assets'
    const clientPath = writeBuiltPackage(packageName)
    writeFileSync(join(dirname(clientPath), 'client.extra.js'), 'module.exports = { marker: "extra chunk" }\n')
    const { service, route } = constructWithRoute([packageName])
    const row = service.graph().entries[0]!
    const response = await routeRequest(route, `/${chunkReference(packageName, 'client.extra.js', row.rev)}`)
    expect(response.status).toBe(200)
    expect(response.body.toString('utf8')).toContain('extra chunk')
  })

  it('serves a package asset with an entity tag and answers 304 for it', async () => {
    const packageName = '@fixture/asset-host'
    const clientPath = writeBuiltPackage(packageName)
    const assetDir = join(dirname(clientPath), 'assets')
    mkdirSync(assetDir, { recursive: true })
    writeFileSync(join(assetDir, 'logo.png'), 'png-bytes')
    const manifestPath = join(dirname(clientPath), '..', 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { exports: Record<string, string> }
    writeFileSync(manifestPath, JSON.stringify({
      ...manifest,
      exports: { ...manifest.exports, './assets/*': './lib/assets/*' },
    }))
    const { route } = constructWithRoute([packageName])
    const url = `plugins/${packageName}/assets/logo.png`
    const first = await routeRequest(route, `/${url}`)
    expect(first.status).toBe(200)
    expect(first.headers['content-type']).toBe('image/png')
    expect(first.headers['x-content-type-options']).toBe('nosniff')
    expect(first.headers.etag).toBe('"logo.png"')
    expect(first.body.toString('utf8')).toBe('png-bytes')
    const cached = await routeRequest(route, `/${url}`, 'GET', { 'if-none-match': '"logo.png"' })
    expect(cached.status).toBe(304)
    expect(cached.body).toHaveLength(0)
    expect((await routeRequest(route, `plugins/${packageName}/assets/missing.png`)).status).toBe(404)
  })

  it('publishes a new revision when the built bundle changes', async () => {
    const packageName = '@fixture/rebuild'
    const clientPath = writeBuiltPackage(packageName)
    const { service, route } = constructWithRoute([packageName])
    const first = service.graph().entries[0]!
    const rebuilt = service.rebuilt(packageName)
    expect(rebuilt).toBe(first.rev)
    writeFileSync(clientPath, 'module.exports = { marker: "rebuilt with more bytes" }\n')
    const future = new Date(Date.now() + 5_000)
    utimesSync(clientPath, future, future)
    const next = service.rebuilt(packageName)
    expect(next).not.toBe(first.rev)
    const refreshed = service.graph().entries[0]!
    expect(refreshed.rev).toBe(next)
    expect((await routeRequest(route, `/${refreshed.url}`)).status).toBe(200)
    expect((await routeRequest(route, `/${first.url}`)).status).toBe(404)
  })

  it('reports an unknown id from rebuilt', () => {
    expect(construct([]).rebuilt('@fixture/absent')).toBeUndefined()
  })
})
