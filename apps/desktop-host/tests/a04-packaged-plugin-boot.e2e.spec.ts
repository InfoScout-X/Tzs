/**
 * A04 / F2-v2 packaged-runtime regression: an external plugin installed beside the
 * packaged Host (`resources/primary-runtime/index.mjs`) must be discovered,
 * activated, and able to save a nested `regions` value that survives a Host
 * restart — while broken neighbours are degraded with diagnostics instead of
 * taking the whole Host down.
 *
 * The default fixture is shaped like the real WorkBuddy package: legacy-scope
 * peer imports resolved through the compat alias hook and a pnpm-style nested
 * `node_modules/.pnpm/...` dependency, so a pure Node-builtins stand-in cannot
 * pass this lane. `TZS_A04_WB_PLUGIN_INSTALLED` additionally runs the read-only
 * WorkBuddy install itself against the same packaged runtime.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DSH_TO_TZS_PACKAGE_ALIASES } from '@tzs/compat'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const BUNDLED_HOST = process.env['TZS_A04_BUNDLED_HOST'] ?? resolve(REPO_ROOT, 'apps/desktop/dist-runtime/primary-runtime/index.mjs')
const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist')
const REAL_WORKBUDDY = process.env['TZS_A04_WB_PLUGIN_INSTALLED']

const FIXTURE = 'a04-packaged-fixture'
const SECRET = 'a04-packaged-secret'

const tempDirs: string[] = []
const children = new Set<ChildProcess>()

afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
  children.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

interface PluginFixture {
  readonly id: string
  readonly root: string
}

function makeDir(path: string): void {
  mkdirSync(path, { recursive: true })
}

/** One nested package under `node_modules/.pnpm/...`, linked the way pnpm links it. */
function writeNestedDependency(root: string): void {
  const store = join(root, 'node_modules', '.pnpm', 'a04-fixture-util@1.0.0', 'node_modules', 'a04-fixture-util')
  makeDir(store)
  writeFileSync(join(store, 'package.json'), JSON.stringify({ name: 'a04-fixture-util', version: '1.0.0', main: 'index.js' }), 'utf8')
  writeFileSync(join(store, 'index.js'), "export const nestedLabel = 'nested-ok'\n", 'utf8')
  const link = join(root, 'node_modules', 'a04-fixture-util')
  makeDir(join(root, 'node_modules'))
  symlinkSync(store, link, process.platform === 'win32' ? 'junction' : 'dir')
}

/**
 * A plugin shaped like WorkBuddy: peer imports that only resolve through the
 * legacy package names → `@tzs/*` alias hook, plus a dependency reached through the
 * pnpm nested layout instead of a top-level link.
 */
function legacyPeer(target: string): string {
  const peer = Object.keys(DSH_TO_TZS_PACKAGE_ALIASES).find(name => DSH_TO_TZS_PACKAGE_ALIASES[name] === target)
  if (peer === undefined) throw new Error('Missing compatibility alias for ' + target)
  return peer
}
function writePeerFixture(root: string): void {
  const cordisPeer = legacyPeer('@tzs/cordis')
  const schemaPeer = legacyPeer('@tzs/schemastery')
  makeDir(root)
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: FIXTURE,
    version: '1.0.0',
    main: 'index.js',
    dependencies: { 'a04-fixture-util': '1.0.0' },
    peerDependencies: { [cordisPeer]: '*', [schemaPeer]: '*' },
  }), 'utf8')
  writeNestedDependency(root)
  writeFileSync(join(root, 'index.js'), `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as cordis from ${JSON.stringify(cordisPeer)}
import z from ${JSON.stringify(schemaPeer)}
import { nestedLabel } from 'a04-fixture-util'

const stateFile = join(import.meta.dirname, 'state.json')
const activatedFile = join(import.meta.dirname, 'activated.txt')

export const name = ${JSON.stringify(FIXTURE)}
export const Config = z.object({ label: z.string().default('fixture') })

function readState() {
  if (!existsSync(stateFile)) return {}
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function apply(ctx, config) {
  // Reaching this line proves both peer imports resolved to the Host's singletons.
  if (typeof cordis.Context !== 'function' || typeof z.object !== 'function') {
    throw new Error('peer alias did not resolve to the Host singletons')
  }
  ctx.effect(() => { writeFileSync(activatedFile, JSON.stringify({ label: config.label, nested: nestedLabel }), 'utf8') })
  ctx.inject(['webServer'], (ctx) => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/${FIXTURE}/__save',
      handler: (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        const chunks = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const current = readState()
            for (const [key, slot] of Object.entries(body.value ?? {})) {
              current[key] = slot !== null && typeof slot === 'object'
                ? { ...(current[key] ?? {}), ...slot }
                : slot
            }
            writeFileSync(stateFile, JSON.stringify(current), 'utf8')
            json(res, 200, { ok: true, value: current })
          } catch (error) {
            json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        })
      },
    }), 'fixture save route')
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/${FIXTURE}/__read',
      handler: (_req, res) => json(res, 200, readState()),
    }), 'fixture read route')
  })
}
`, 'utf8')
}

/** Every failure a third-party package can throw at the Host, one directory each. */
function writeBrokenNeighbours(root: string): PluginFixture[] {
  const fixtures: PluginFixture[] = []
  const add = (id: string, entry: (dir: string) => void): void => {
    const dir = join(root, id)
    makeDir(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0', main: 'index.js' }), 'utf8')
    entry(dir)
    fixtures.push({ id, root: dir })
  }
  add('a04-bad-syntax', dir => { writeFileSync(join(dir, 'index.js'), 'export function apply( {\n', 'utf8') })
  add('a04-bad-missing-dep', dir => { writeFileSync(join(dir, 'index.js'), "import 'a04-not-installed-anywhere'\nexport function apply() {}\n", 'utf8') })
  add('a04-bad-bare-path', dir => { writeFileSync(join(dir, 'index.js'), "import 'D:\\\\Tzs\\\\local-plugins\\\\dsh-connect-workbuddy\\\\lib\\\\index.js'\nexport function apply() {}\n", 'utf8') })
  add('a04-bad-apply', dir => { writeFileSync(join(dir, 'index.js'), "export function apply() { throw new Error('a04 apply exploded') }\n", 'utf8') })
  add('a04-bad-rejection', dir => { writeFileSync(join(dir, 'index.js'), "export function apply() { setTimeout(() => { Promise.reject(new Error('a04 async rejection exploded')) }, 10) }\n", 'utf8') })
  add('a04-bad-duplicate-service', dir => { writeFileSync(join(dir, 'index.js'), "export function apply(ctx) { ctx.provide('llm', {}) }\n", 'utf8') })
  return fixtures
}

/** Seed the one setting the Workbench reads at boot, exactly as the UI would have written it. */
function seedRegisteredPlugins(stateDir: string, paths: readonly string[]): void {
  makeDir(stateDir)
  const db = new DatabaseSync(join(stateDir, 'agent-runs.sqlite'))
  db.exec('CREATE TABLE IF NOT EXISTS runtime_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
  db.prepare(
    "INSERT INTO runtime_setting (key, value, updated_at) VALUES ('registered_local_plugins', ?, ?) "
    + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(JSON.stringify(paths), new Date().toISOString())
  db.close()
}

interface RunningHost {
  readonly child: ChildProcess
  readonly url: string
  readonly token: string
  readonly stderr: string[]
}

/** Boot the bundled runtime and complete the §8.13 IPC handshake. */
async function launchHost(stateDir: string): Promise<RunningHost> {
  if (!existsSync(BUNDLED_HOST)) {
    throw new Error(`Missing bundled host at ${BUNDLED_HOST}. Run "pnpm run build:desktop-electron" first.`)
  }
  const child = spawn(process.execPath, [
    BUNDLED_HOST,
    '--state-dir', stateDir,
    '--port', '0',
    '--version', '0.2.0',
    '--build', 'desktop-win',
    `--tzs-secret=${SECRET}`,
    ...(existsSync(WEB_DIST) ? ['--web-dist', WEB_DIST] : []),
  ], {
    cwd: stateDir,
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '--no-global-search-paths' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  })
  children.add(child)
  const stderr: string[] = []
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => { stderr.push(chunk) })
  const ready = await new Promise<{ url: string; token: string }>((accept, reject) => {
    const timer = setTimeout(() => { reject(new Error(`Host handshake timed out. stderr: ${stderr.join('')}`)) }, 120_000)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Host exited early with code ${String(code)}. stderr: ${stderr.join('')}`))
    })
    child.on('message', (raw: unknown) => {
      if (typeof raw !== 'object' || raw === null) return
      const message = raw as { readonly type?: string; readonly url?: string; readonly token?: string }
      if (message.type === 'starting') child.send({ type: 'secret', secret: SECRET })
      if (message.type === 'url' && typeof message.url === 'string' && typeof message.token === 'string') {
        clearTimeout(timer)
        accept({ url: message.url, token: message.token })
      }
    })
  })
  return { child, ...ready, stderr }
}

async function stopHost(host: RunningHost): Promise<number | null> {
  if (host.child.exitCode !== null || host.child.signalCode !== null) return host.child.exitCode
  return await new Promise<number | null>((accept, reject) => {
    const timer = setTimeout(() => { host.child.kill(); reject(new Error('Host did not shut down')) }, 60_000)
    host.child.once('exit', (code) => { clearTimeout(timer); accept(code) })
    host.child.send({ type: 'shutdown' })
  })
}

function headers(token: string): Record<string, string> {
  return { 'x-tzs-request': '1', authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

async function post(host: RunningHost, path: string, body: unknown): Promise<Response> {
  return fetch(new URL(path, host.url), { method: 'POST', headers: headers(host.token), body: JSON.stringify(body) })
}

async function read(host: RunningHost, path: string): Promise<Response> {
  return fetch(new URL(path, host.url), { headers: headers(host.token) })
}

function failureLog(stateDir: string): string {
  const file = join(stateDir, 'plugin-failures.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

/** Size + mtime of every file beneath `root`, to prove the read-only plugin was not touched. */
async function snapshotTree(root: string): Promise<string[]> {
  const paths: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else paths.push(full)
    }
  }
  walk(root)
  // Stat in parallel: WorkBuddy ships 16k files, and one sync stat per file makes the
  // read-only assertion itself dominate the lane on Windows.
  return (await Promise.all(paths.map(async (path) => {
    const statResult = await stat(path)
    return `${relative(root, path)}|${String(statResult.size)}|${String(statResult.mtimeMs)}`
  }))).sort()
}

const CN = {
  enabled: true,
  directory: 'cn-a04-packaged',
  lastCatalog: [{ id: 'm-a04', name: 'A04', multiplier: 0.5, maxTokens: 8_192 }],
  pool: { enabled: false, targetModelId: '', memberAccountIds: [], probeInputTokens: 0 },
}

describe('A04 packaged runtime loads external plugins', () => {
  it('activates a peer-shaped plugin, saves nested regions across a restart, and degrades every broken neighbour', async () => {
    const work = mkdtempSync(join(tmpdir(), 'tzs-a04-packaged-'))
    tempDirs.push(work)
    const stateDir = join(work, 'state')
    const fixtureDir = join(work, 'plugins', FIXTURE)
    writePeerFixture(fixtureDir)
    const broken = writeBrokenNeighbours(join(work, 'plugins'))
    seedRegisteredPlugins(stateDir, [fixtureDir, ...broken.map(item => item.root)])

    const first = await launchHost(stateDir)
    expect(JSON.parse(readFileSync(join(fixtureDir, 'activated.txt'), 'utf8'))).toStrictEqual({
      label: 'fixture',
      nested: 'nested-ok',
    })

    const firstStderr = first.stderr.join('')
    expect(firstStderr).not.toContain(`plugin "${FIXTURE}" failed on startup`)
    expect(firstStderr).toContain('plugin "a04-bad-syntax" failed on startup')
    expect(firstStderr).toContain('plugin "a04-bad-apply" failed on startup')
    const firstFailures = failureLog(stateDir)
    for (const id of ['a04-bad-syntax', 'a04-bad-missing-dep', 'a04-bad-bare-path', 'a04-bad-apply', 'a04-bad-duplicate-service']) {
      expect(firstFailures, id).toContain(id)
    }
    // The rejection fires after apply() returned; the process guard files it instead of exiting.
    await new Promise<void>(accept => setTimeout(() => { accept() }, 1_500))
    expect(firstFailures).toContain('a04 async rejection exploded')
    expect(first.child.exitCode).toBeNull()

    const saved = await post(first, `/plugins/${FIXTURE}/__save`, { field: 'regions', value: { cn: CN } })
    const savedText = await saved.text()
    expect(saved.status, savedText).toBe(200)
    expect(JSON.parse(savedText)).toMatchObject({ ok: true, value: { cn: CN } })

    expect(await stopHost(first)).toBe(0)

    // Restart on the same profile: the plugin is activated again and reads the saved value back.
    const second = await launchHost(stateDir)
    const readBack = await read(second, `/plugins/${FIXTURE}/__read`)
    expect(readBack.status).toBe(200)
    expect(await readBack.json()).toMatchObject({ cn: CN })

    const global = { enabled: false, directory: 'global-a04-packaged' }
    const merged = await post(second, `/plugins/${FIXTURE}/__save`, { field: 'regions', value: { global } })
    expect(merged.status).toBe(200)
    expect(await merged.json()).toMatchObject({ ok: true, value: { cn: CN, global } })
    expect(second.child.exitCode).toBeNull()
    expect(await stopHost(second)).toBe(0)
  }, 300_000)

  it.skipIf(REAL_WORKBUDDY === undefined || REAL_WORKBUDDY === '')(
    'activates the read-only WorkBuddy install, saves nested regions across a restart, and leaves it byte-for-byte untouched',
    async () => {
      const work = mkdtempSync(join(tmpdir(), 'tzs-a04-workbuddy-'))
      tempDirs.push(work)
      const stateDir = join(work, 'state')
      seedRegisteredPlugins(stateDir, [REAL_WORKBUDDY!])
      const before = await snapshotTree(REAL_WORKBUDDY!)

      const first = await launchHost(stateDir)
      const plugins = await fetch(new URL('/api/v1/plugins', first.url), { headers: headers(first.token) })
      expect(plugins.status).toBe(200)
      const listed = await plugins.json() as { items: { id: string; sourcePath?: string; hostLoaded?: boolean; state?: string }[] }
      const workbuddy = listed.items.find(item => item.id === 'dsh-connect-workbuddy')
      expect(workbuddy, first.stderr.join('').slice(-4_000)).toMatchObject({ hostLoaded: true })
      expect(resolve(workbuddy!.sourcePath!)).toBe(resolve(REAL_WORKBUDDY!))

      const saved = await post(first, '/plugins/dsh-connect-workbuddy/__save', { field: 'regions', value: { cn: CN } })
      const savedText = await saved.text()
      expect(saved.status, savedText).toBe(200)
      expect(JSON.parse(savedText)).toMatchObject({ ok: true })

      expect(await stopHost(first)).toBe(0)

      const second = await launchHost(stateDir)
      const readBack = await post(second, '/plugins/dsh-connect-workbuddy/__save', {
        field: 'regions',
        value: { global: { enabled: false, directory: 'global-a04-workbuddy' } },
      })
      const readBackText = await readBack.text()
      expect(readBack.status, readBackText).toBe(200)
      const merged = JSON.parse(readBackText) as { value: Record<string, { directory?: string }> }
      expect(merged.value['cn']?.directory).toBe(CN.directory)
      expect(merged.value['global']?.directory).toBe('global-a04-workbuddy')
      expect(await stopHost(second)).toBe(0)

      expect(await snapshotTree(REAL_WORKBUDDY!)).toStrictEqual(before)
    },
    600_000,
  )
})
