// 复用形态: F4 | 来源: apps/desktop-host/tests/s13-settings-service.spec.ts:63-91
/**
 * A04 / T10 / G-PLUGIN: the WorkBuddy-shaped settings write.
 *
 * The real card saves a whole `regions` map through the plugin's authenticated
 * `__save` route; the Host merges the posted region into the authoritative value
 * and calls `settings.mutate(ns, [{op: 'set', path: ['regions'], value}])`.
 * This file pins that seam with the same schema shape WorkBuddy declares
 * (a volatile dictionary of nested region state) and a synthetic profile:
 *
 * - normal: a nested CN + global value saves and survives a Host restart;
 * - failure: a Host without approval refuses to load a package that declares
 *   sensitive permissions, so its route never answers;
 * - boundary: a route that declares `auth: 'deny'` answers 403.
 *
 * Only synthetic region/account ids are used; no real profile, credential,
 * quota or account pool is read or written.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PLUGIN_ID = 'a04-workbuddy-regions'

/** Write a synthetic package whose Config mirrors WorkBuddy's volatile regions dict. */
function writePlugin(dir: string, options: { permissions?: boolean } = {}): string {
  const root = join(dir, PLUGIN_ID)
  mkdirSync(root, { recursive: true })
  // The package lives outside the workspace, so it imports the built schema by URL.
  const schemaUrl = pathToFileURL(resolve(import.meta.dirname, '../../../vendor/schemastery/lib/index.mjs')).href
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: PLUGIN_ID,
    version: '1.0.0',
    ...(options.permissions === true ? { permissions: { sensitiveServices: ['credentials'] } } : {}),
  }))
  writeFileSync(join(root, 'index.js'), `import z from ${JSON.stringify(schemaUrl)}

export const name = ${JSON.stringify(PLUGIN_ID)}

export const Config = z.object({
  regions: z.dict(z.object({
    enabled: z.boolean().default(false),
    directory: z.string().default(''),
    lastCatalog: z.array(z.object({
      id: z.string(),
      label: z.string().default(''),
      multiplier: z.number().default(1),
      maxTokens: z.number().default(0),
    })).default([]),
    pool: z.object({
      enabled: z.boolean().default(false),
      targetModelId: z.string().default(''),
      memberAccountIds: z.array(z.string()).default([]),
      probeInputTokens: z.number().default(0),
    }).default({}),
  })).default({}).volatile(),
  accounts: z.dict(z.string()).default({}).volatile(),
  keepPromptLast: z.boolean().default(false).volatile(),
})

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function apply(ctx) {
  ctx.inject(['webServer', 'settings'], (ctx) => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/${PLUGIN_ID}/__save',
      handler: (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
          void (async () => {
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              const row = ctx.settings.describe().find(r => String(r.ns).includes('workbuddy'))
              if (row === undefined) return json(res, 503, { error: 'namespace missing from describe()' })
              const current = row.value?.regions ?? {}
              const incoming = body.value ?? {}
              const merged = { ...current }
              for (const [key, slot] of Object.entries(incoming)) {
                merged[key] = slot && typeof slot === 'object' ? { ...(current[key] ?? {}), ...slot } : slot
              }
              await ctx.settings.mutate(row.ns, [{ op: 'set', path: ['regions'], value: merged }], undefined)
              return json(res, 200, { ok: true, value: merged })
            } catch (error) {
              return json(res, 500, { ok: false, errorName: error?.name, error: error?.message })
            }
          })()
        })
      },
    }), 'synthetic workbuddy save route')
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/${PLUGIN_ID}/denied',
      auth: 'deny',
      handler: (_req, res) => json(res, 200, { ok: true }),
    }), 'synthetic denied route')
  })
}
`)
  return root
}

interface Boot {
  readonly host: DesktopPluginHost
  readonly dir: string
  readonly pluginDir: string
  readonly settings: {
    describe: () => readonly { ns: string; value: Record<string, unknown> }[]
    get: (ns: string) => { ns: string; value: Record<string, unknown> } | undefined
    mutate: (ns: string, ops: readonly { op: 'set'; path: readonly string[]; value: unknown }[]) => Promise<void>
  }
}

async function boot(dir: string, options: { permissions?: boolean; approved?: boolean } = {}): Promise<Boot> {
  const host = new DesktopPluginHost(dir)
  cleanups.push(() => host.dispose())
  const pluginDir = writePlugin(dir, options)
  await host.load(pluginDir, options.approved === true ? { approved: true } : {})
  const ctx = (host as unknown as { ctx: Context | undefined }).ctx
  expect(ctx).toBeDefined()
  const settings = ctx!.get('settings') as Boot['settings'] | undefined
  expect(settings).toBeDefined()
  return { host, dir, pluginDir, settings: settings! }
}

/** Serve the real Host loopback entry on an ephemeral port. */
async function serve(host: DesktopPluginHost): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    void host.handleHttp(req, res).then((handled) => {
      // The real listener answers 404 for paths no plugin route claimed.
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not Found')
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  }))
  const { port } = server.address() as AddressInfo
  return { server, origin: `http://127.0.0.1:${String(port)}` }
}

async function save(origin: string, value: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`${origin}/plugins/${PLUGIN_ID}/__save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ field: 'regions', value }),
    ...(signal !== undefined ? { signal } : {}),
  })
}

describe('A04 WorkBuddy regions save', () => {
  it('saves a nested region map and reads it back after a Host restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-regions-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const first = await boot(dir)
    const { origin } = await serve(first.host)

    const cn = {
      enabled: true,
      directory: 'cn-synthetic',
      lastCatalog: [{ id: 'synthetic-cn-model', label: 'CN', multiplier: 0.5, maxTokens: 8192 }],
      pool: { enabled: true, targetModelId: 'synthetic-cn-model', memberAccountIds: ['synthetic-account-a'], probeInputTokens: 20_000 },
    }
    const global = {
      enabled: true,
      directory: 'global-synthetic',
      lastCatalog: [{ id: 'synthetic-global-model', label: 'GL', multiplier: 1, maxTokens: 16_384 }],
      pool: { enabled: false, targetModelId: '', memberAccountIds: [], probeInputTokens: 0 },
    }

    const response = await save(origin, { cn, global })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true })

    const namespaces = first.settings.describe().map(row => row.ns)
    expect(namespaces.some(ns => ns.includes('workbuddy'))).toBe(true)
    const live = first.settings.describe().find(row => row.ns.includes('workbuddy'))
    expect(live?.value['regions']).toMatchObject({ cn, global })

    // Restart the Host on the same profile: the saved map must come back from storage.
    await first.host.dispose()
    const second = await boot(dir)
    const reopened = second.settings.describe().find(row => row.ns.includes('workbuddy'))
    expect(reopened?.value['regions']).toEqual({ cn, global })
  })

  it('refuses to enable an unapproved package, so the save route never answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-unapproved-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const pending = await boot(dir, { permissions: true })
    const record = pending.host.getStatus(PLUGIN_ID)
    expect(record?.state).toBe('pending_approval')

    const { origin } = await serve(pending.host)
    // The unapproved package owns no route, so the listener answers 404 instead of the save.
    const response = await save(origin, { cn: { enabled: true } })
    expect(response.status).toBe(404)
  })

  it('rejects a route that declares auth: deny', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-denied-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const running = await boot(dir)
    const { origin } = await serve(running.host)
    const response = await fetch(`${origin}/plugins/${PLUGIN_ID}/denied`)
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('Forbidden')
  })
})
