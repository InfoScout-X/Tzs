import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { BundleInstaller } from '@tzs/compat/src/bundle-installer.ts'
import { Engine, Queries } from '@tzs/core/src/index.ts'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store/src/index.ts'
import { listen, type Bound, type Principal } from '@tzs/api/src/index.ts'
import { TZS_BASE_ROW_IDS, TZS_BASE_GATED_ROW_IDS } from '../src/index.ts'

const run = promisify(execFile)
const ROOT = resolve(import.meta.dirname, '../../../..')
const CLI = join(ROOT, 'apps', 'cli', 'lib', 'bin.js')
const PACKAGE_DIR = resolve(import.meta.dirname, '..')
const ECHO_LINE = "- id: echo\n  name: '@tzs/echo'\n  config:\n    label: boot\n    capacity: 8\n"

const scratch: string[] = []
const stores: Store[] = []
const bounds: Bound[] = []
const TOKEN = 'm2-bundles-token'
const PRINCIPAL: Principal = 'root_user'

afterEach(async () => {
  for (const bound of bounds.splice(0)) await bound.close()
  for (const store of stores.splice(0)) store.close()
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * A disposable TZS home whose profile resolves `tzs-base` out of a junction and every
 * `@tzs/*` dependency out of the package's own node_modules. Nothing is copied, so the
 * fixture cannot drift from the package it is meant to exercise.
 */
async function makeHome(): Promise<{ home: string; profileDir: string }> {
  const home = await mkdtemp(join(tmpdir(), 'tzs-m2-'))
  scratch.push(home)
  const profileDir = join(home, 'profiles', 'm2')
  const modules = join(profileDir, 'node_modules')
  await mkdir(join(modules, '@tzs'), { recursive: true })
  await symlink(PACKAGE_DIR, join(modules, 'tzs-base'), 'junction')
  for (const scope of [join(PACKAGE_DIR, 'node_modules', '@tzs'), join(ROOT, 'node_modules', '@tzs')]) {
    for (const name of readdirSync(scope)) {
      await symlink(join(scope, name), join(modules, '@tzs', name), 'junction').catch(() => undefined)
    }
  }
  await writeFile(join(profileDir, 'cordis.yml'), ECHO_LINE)
  return { home, profileDir }
}

async function select(profileDir: string, bundles: readonly string[]): Promise<void> {
  await writeFile(
    join(profileDir, 'package.json'),
    `${JSON.stringify({ name: 'tzs-profile-m2', version: '0.0.0', private: true, tzs: { profile: { bundles } } }, undefined, 2)}\n`,
  )
}

async function boot(home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, '--profile', 'm2'], {
      env: { ...process.env, TZS_HOME: home },
      timeout: 120_000,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

/** The desktop-host's bundle port, wired the way `apps/desktop-host/src/index.ts` wires it. */
async function bundlesOverHttp(profileDir: string): Promise<Record<string, unknown>> {
  const installer = new BundleInstaller({ profileDir })
  const dir = await mkdtemp(join(tmpdir(), 'tzs-m2-api-'))
  scratch.push(dir)
  const store = new Store(join(dir, DATABASE_FILE))
  stores.push(store)
  const bound = await listen({
    engine: new Engine(store, { now: () => Date.parse('2026-12-01T00:00:00.000Z'), listed: () => true, mode: () => 'auto' }),
    queries: new Queries(store, { version: '0.0.0-test', build: 'build-test', startedAt: '2026-12-01T00:00:00.000Z' }),
    tokens: new Map<string, Principal>([[TOKEN, PRINCIPAL]]),
    pluginBundles: {
      listBundles: async () => await installer.list(),
      installBundle: async () => {
        throw new Error('M2 covers listing only')
      },
      removeBundle: async () => {
        throw new Error('M2 covers listing only')
      },
      bundleHealth: async () => await installer.summary(),
    },
  })
  bounds.push(bound)
  const response = await fetch(`${bound.origin}/api/v1/plugins/bundles`, {
    headers: { 'x-tzs-request': '1', authorization: `Bearer ${TOKEN}` },
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { items: Record<string, unknown>[] }
  expect(body.items).toHaveLength(1)
  return body.items[0] ?? {}
}

/**
 * Services the desktop host refuses to run without, plus the client registry that turns
 * `tzs.client` packages into browser modules. A boot that exits 0 while one of these is
 * missing is a boot that would fail on its first RPC, so the assertion is on the tree.
 */
const DESKTOP_SERVICES = [
  'sessions',
  'sessionProjections',
  'systemPrompt',
  'tools',
  'commands',
  'agents',
  'agentLoop',
  'llm',
  'tokenMeter',
  'typert',
  'remoteAccess',
  'typertGateway',
  'sessionPersistence',
  'sessionStatus',
  'settings',
  'settingsController',
  'configEditor',
  'clientModules',
] as const

interface Tree {
  get(name: string): unknown
  dispose(): Promise<void>
}

/**
 * Boots the profile in-process so the settled tree can be inspected. The specifier is built at
 * runtime on purpose: `apps/cli` is a program of its own, and a static import would drag its
 * sources into this package's typecheck.
 */
async function bootInProcess(home: string): Promise<{ missing: string[]; dispose(): Promise<void> }> {
  const url = pathToFileURL(join(ROOT, 'apps', 'cli', 'src', 'profile-boot.ts')).href
  const { runProfile } = (await import(/* @vite-ignore */ url)) as {
    runProfile(options: unknown): Promise<{ ctx: Tree; dispose(): Promise<void> }>
  }
  const app = await runProfile({
    profile: 'm2',
    environment: { snapshot: () => ({}) },
    patchFiles: [],
    home,
  })
  const tree = app.ctx as unknown as { get(name: string): unknown }
  const missing = DESKTOP_SERVICES.filter(name => tree.get(name) === undefined)
  return { missing, dispose: async () => await app.dispose() }
}

describe('M2: one composition root, two bundle lists', () => {
  it('boots the echo-only profile with exit code 0', async () => {
    const { home, profileDir } = await makeHome()
    await select(profileDir, [])
    const result = await boot(home)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('tzs: profile "m2" booted')
    expect(result.stderr).not.toContain('did not activate')
  }, 120_000)

  it('leaves the desktop core off when only echo is selected', async () => {
    const { home, profileDir } = await makeHome()
    await select(profileDir, [])
    const app = await bootInProcess(home)
    await app.dispose()
    expect(app.missing).toEqual([...DESKTOP_SERVICES])
  }, 120_000)

  it('activates every desktop service when tzs-base is selected', async () => {
    const { home, profileDir } = await makeHome()
    await select(profileDir, ['tzs-base'])
    const result = await boot(home)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).not.toContain('did not activate')

    const app = await bootInProcess(home)
    await app.dispose()
    expect(app.missing).toEqual([])
  }, 120_000)

  it('serves tzs-base as a selected, active, builtin bundle over the bundle route', async () => {
    const { profileDir } = await makeHome()
    await select(profileDir, ['tzs-base'])
    const item = await bundlesOverHttp(profileDir)
    expect(item).toMatchObject({ name: 'tzs-base', selected: true, active: true, source: 'builtin', lastError: null })
    expect(item['patchPath']).toEqual(expect.stringContaining('cordis.patch.yml'))
    expect(item['rows']).toBe(TZS_BASE_ROW_IDS.length + TZS_BASE_GATED_ROW_IDS.length)
  }, 60_000)

  it('leaves the route empty when tzs-base is not selected', async () => {
    const { profileDir } = await makeHome()
    await select(profileDir, [])
    const installer = new BundleInstaller({ profileDir })
    expect((await installer.list()).rows).toHaveLength(0)
  }, 60_000)

  it('falls back to echo when tzs-base leaves the bundle list, and recovers when it returns', async () => {
    const { home, profileDir } = await makeHome()
    await select(profileDir, ['tzs-base'])
    expect((await boot(home)).code).toBe(0)

    await select(profileDir, [])
    const withoutBase = await boot(home)
    expect(withoutBase.code, withoutBase.stderr).toBe(0)
    expect(withoutBase.stderr).not.toContain('did not activate')

    await select(profileDir, ['tzs-base'])
    const restored = await boot(home)
    expect(restored.code, restored.stderr).toBe(0)
    expect(restored.stderr).not.toContain('did not activate')
  }, 180_000)
})
