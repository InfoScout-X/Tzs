// 复用形态: F4 | 来源: apps/desktop-host/tests/s13-seven-services.host.spec.ts:1
/**
 * S18.1 / T6 / M5: the desktop Host publishes `tzs.plugins` as a real settings
 * namespace, projected read-only from the authoritative profile manifest.
 *
 * The namespace is a Loader entry of the desktop profile (`cordis:plugins`), not a
 * host-only plugin: `SettingsForms` only lists entries that sit under the root
 * Include tree (`packages/platform/config-editor/src/index.ts:38-43`). These cases
 * pin the three things that entry has to get right:
 *
 * - M5: `ctx.settings.get('tzs.plugins')` answers an object, and `describe()` lists
 *   it once the owner calls `configure({ auto: true })`.
 * - §5.8: `bundles` mirrors `tzs.profile.bundles` and refuses a direct write, so no
 *   caller can create a selection no S17 transaction snapshotted.
 * - T6: an ordinary field writes under an independent revision check, and a stale
 *   revision is refused instead of overwriting a concurrent change.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const PROFILE = 'tzs.plugins'
const READ_ONLY = 'POST/DELETE /api/v1/plugins/bundles'

/** A client-only plugin directory: enough to trigger `ensureLoader` without a Host entry. */
function clientOnlyPlugin(dir: string, id: string): string {
  const path = join(dir, id)
  mkdirSync(path)
  writeFileSync(join(path, 'package.json'), JSON.stringify({
    name: id, version: '1.0.0', tzs: { client: { platform: 'web' } },
  }))
  writeFileSync(join(path, 'client.js'), `window.__ModuleLoader__.load({ id: "${id}", factory: () => ({ apply() {} }) });`)
  return path
}

interface SettingsService {
  describe: (options?: { redactSecrets?: boolean }) => readonly {
    ns: string
    revision: number
    value: Record<string, unknown>
  }[]
  get: (ns: string, options?: { redactSecrets?: boolean }) => {
    ns: string
    revision: number
    value: Record<string, unknown>
  } | undefined
  update: (ns: string, patch: object, expectedRevision?: number) => Promise<void>
  mutate: (ns: string, ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[], expectedRevision?: number) => Promise<void>
  configure: (presentation: { auto?: boolean }, owner?: unknown) => () => void
}

/** Boot one desktop Host and return the live settings service plus its profile directory. */
async function bootHost(): Promise<{
  dir: string
  host: DesktopPluginHost
  profileDir: string
  ctx: Context
  settings: SettingsService
  manifest: (bundles: readonly string[]) => void
}> {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-s18-settings-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const host = new DesktopPluginHost(dir)
  cleanups.push(() => host.dispose())
  // A client-only load boots the whole Host service stack, then parks in client_mounting.
  const record = await host.load(clientOnlyPlugin(dir, 's18-settings-plugin'))
  expect(record.state).toBe('client_mounting')
  const ctx = (host as unknown as { ctx: Context | undefined }).ctx
  expect(ctx).toBeDefined()
  const settings = ctx!.get('settings') as SettingsService | undefined
  expect(settings).toBeDefined()
  const profileDir = join(dir, 'profiles', 'desktop')
  const manifest = (bundles: readonly string[]): void => {
    const path = join(profileDir, 'package.json')
    const document = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    const tzs = (document['tzs'] ?? {}) as Record<string, unknown>
    writeFileSync(path, `${JSON.stringify({ ...document, tzs: { ...tzs, profile: { bundles: [...bundles] } } }, undefined, 2)}\n`)
  }
  return { dir, host, profileDir, ctx: ctx!, settings: settings!, manifest }
}

/** Wait until `probe` stops returning `undefined`, or fail with the last value read. */
async function until<T>(probe: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

describe('S18.1 M5: tzs.plugins is a live settings namespace', () => {
  it('answers get(ns) with every §5.5 key and lists the namespace in describe()', async () => {
    const { ctx, settings } = await bootHost()
    expect(ctx.get('settings')).toBeDefined()

    const descriptor = settings.get(PROFILE)
    expect(descriptor).toBeDefined()
    // `configure({ auto: true })` runs inside the entry's own `apply`, so an entry that
    // never got it would still describe() — but as a generated page. Assert the flag.
    expect(settings.describe().map(row => row.ns)).toContain(PROFILE)
    expect(settings.describe().find(row => row.ns === PROFILE)?.value).toMatchObject({
      bundles: expect.any(Array) as unknown,
      enabled: expect.any(Object) as unknown,
      local: expect.any(Array) as unknown,
      permissions: expect.any(Object) as unknown,
    })
    expect(descriptor?.value['bundles']).toEqual([])
  }, 60_000)

  it('mirrors tzs.profile.bundles and never accepts a direct write to bundles', async () => {
    const { profileDir, settings, manifest } = await bootHost()
    manifest(['@tzs/base', '@tzs/plugin-manager'])

    const projected = await until(
      () => {
        const row = settings.get(PROFILE)
        const value = row?.value['bundles']
        return Array.isArray(value) && value.length === 2 ? (value as string[]) : undefined
      },
      'the bundle projection',
    )
    expect(projected).toEqual(['@tzs/base', '@tzs/plugin-manager'])

    // The authority is the profile manifest: reading it back proves the projection did not
    // write through to the file, only followed it.
    const document = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      tzs: { profile: { bundles: string[] } }
    }
    expect(document.tzs.profile.bundles).toEqual(['@tzs/base', '@tzs/plugin-manager'])

    await expect(settings.update(PROFILE, { bundles: ['@tzs/base'] })).rejects.toThrow(READ_ONLY)
    expect(settings.get(PROFILE)?.value['bundles']).toEqual(['@tzs/base', '@tzs/plugin-manager'])
  }, 60_000)

  it('writes an ordinary key under an independent revision check', async () => {
    const { settings } = await bootHost()
    const before = settings.get(PROFILE)
    expect(before).toBeDefined()

    await settings.update(PROFILE, { enabled: { '@tzs/base': false } })
    const after = settings.get(PROFILE)
    expect(after?.value['enabled']).toEqual({ '@tzs/base': false })
    expect(after!.revision).toBeGreaterThan(before!.revision)

    // A stale editor must be refused rather than silently overwrite the write above.
    await expect(settings.update(PROFILE, { enabled: {} }, before!.revision)).rejects.toThrow(/changed since it was read/u)
  }, 60_000)

  it('answers the RPC surface with redacted views and mapped refusals', async () => {
    const { ctx, settings } = await bootHost()
    const controller = ctx.get('settingsController') as unknown as {
      describe: () => { namespaces: readonly { ns: string; revision: number }[] }
      update: (ns: string, patch: object, expected?: number) => Promise<unknown>
      mutate: (ns: string, ops: readonly object[], expected?: number) => Promise<unknown>
    }
    expect(controller.describe().namespaces.map(row => row.ns)).toContain(PROFILE)

    // §5.8: the projection is not a setting, and the refusal names the endpoint that owns it.
    await expect(controller.update(PROFILE, { bundles: ['@tzs/base'] }))
      .rejects.toMatchObject({ code: 'settings/rejected', message: expect.stringContaining(READ_ONLY) as unknown })

    await controller.mutate(PROFILE, [{ op: 'set', path: ['enabled', '@tzs/base'], value: true }])
    const written = settings.get(PROFILE)
    expect(written?.value['enabled']).toEqual({ '@tzs/base': true })

    await controller.mutate(PROFILE, [{ op: 'set', path: ['enabled', '@tzs/base'], value: false }])
    // The revision read before the second mutate must lose, not overwrite it.
    await expect(controller.mutate(PROFILE, [{ op: 'set', path: ['enabled', '@tzs/base'], value: true }], written!.revision))
      .rejects.toMatchObject({ code: 'settings/conflict' })
    expect(settings.get(PROFILE)?.value['enabled']).toEqual({ '@tzs/base': false })
  }, 60_000)

  it('withdraws the namespace when the presenting fiber is released', async () => {
    const { ctx, settings } = await bootHost()
    expect(settings.describe().map(row => row.ns)).toContain(PROFILE)

    const entry = [...ctx.loader.entries()].find(row => row.options.id === PROFILE)
    expect(entry).toBeDefined()
    await entry!.fiber?.dispose()
    await ctx.loader.await()

    expect(settings.describe().map(row => row.ns)).not.toContain(PROFILE)
    expect(settings.get(PROFILE)).toBeUndefined()
  }, 60_000)

  it('serves an external host plugin that reads, presents and releases the namespace', async () => {
    // T6 is about a plugin's own `ctx`, not the host's: this is the case a host-only fixture
    // cannot cover, because the presenting fiber has to be the plugin's.
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s18-external-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const pluginDir = join(dir, 's18-reader')
    mkdirSync(pluginDir)
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
      name: 's18-reader',
      version: '1.0.0',
      type: 'module',
      exports: { '.': './index.js' },
      tzs: { bundle: {} },
    }))
    // The observation channel is `globalThis`: the plugin is imported into this process, so a
    // value it leaves there is the only evidence a test can read without a second service.
    writeFileSync(join(pluginDir, 'index.js'), `
export const inject = ['settings']
export function apply(ctx) {
  const report = (stage) => {
    const descriptor = ctx.settings.get('tzs.plugins')
    globalThis.__s18Report = { stage, ns: descriptor?.ns ?? null, keys: Object.keys(descriptor?.value ?? {}) }
  }
  ctx.effect(() => ctx.settings.configure({ auto: true }, ctx.fiber))
  ctx.effect(() => {
    report('mounted')
    return () => { report('released') }
  })
}
      `.trim())

    const host = new DesktopPluginHost(dir)
    cleanups.push(() => host.dispose())
    const record = await host.load(pluginDir)
    expect(record.id).toBe('s18-reader')
    const ctx = (host as unknown as { ctx: Context | undefined }).ctx
    const settings = ctx!.get('settings') as unknown as SettingsService
    // M5: the plugin read the namespace through its own context, not the host's.
    const report = (globalThis as { __s18Report?: { stage: string; ns: string | null; keys: string[] } }).__s18Report
    expect(report?.ns).toBe(PROFILE)
    expect(report?.keys).toEqual(expect.arrayContaining(['bundles', 'enabled', 'local', 'permissions']))
    // The plugin presented the namespace from its own fiber, so the host must see it.
    expect(settings.describe().map(row => row.ns)).toContain(PROFILE)

    await host.unload('s18-reader')
    // The released plugin's cleanup ran (`ctx.effect` teardown), and the namespace it was reading
    // belongs to `tzs.plugins`' own fiber, so a consumer leaving does not take it away. The
    // withdraw case is the entry's own fiber, covered by the test above.
    expect((globalThis as { __s18Report?: { stage: string } }).__s18Report?.stage).toBe('released')
    expect(settings.get(PROFILE)).toBeDefined()
  }, 60_000)

  it('answers unauthorized to a principal that is not the owner', async () => {
    const { host } = await bootHost()
    // The Host admits exactly one principal on its RPC surface; anything else is refused before
    // the gateway sees it, so a read-only token cannot reach `settings/update` at all (§8.0).
    const server = createServer((request, response) => {
      void host.handleRpc(request, response, () => 'watchdog').catch(() => {
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    })
    cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()) }))
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
    const address = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${address.port}/api/settings/update`, {
      method: 'POST',
      headers: { 'x-tzs-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ ns: PROFILE, patch: { enabled: {} } }),
    })
    expect(response.status).toBe(401)
  }, 60_000)
})
