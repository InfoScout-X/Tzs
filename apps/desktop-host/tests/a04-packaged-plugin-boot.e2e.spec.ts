/**
 * A04 / F2 packaged-runtime regression: an external plugin installed beside the
 * packaged Host (`resources/primary-runtime/index.mjs`) must be discovered,
 * activated, and able to save a nested `regions` value that survives a Host
 * restart — while a broken neighbour is degraded with a diagnostic instead of
 * taking the whole Host down.
 *
 * Runs the real bundled runtime from `apps/desktop/dist-runtime` (build it with
 * `pnpm run build:desktop-electron`). The Shell itself is not involved: this pins the
 * runtime half that A04's installed-app check could not see because the Electron
 * main process used to discard the Host's stderr.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const BUNDLED_HOST = process.env['TZS_A04_BUNDLED_HOST'] ?? resolve(REPO_ROOT, 'apps/desktop/dist-runtime/primary-runtime/index.mjs')
const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist')

const SYNTHETIC = 'a04-packaged-synthetic'
const BROKEN = 'a04-packaged-broken'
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

/** A plugin that persists a nested `regions` map, written against plain node builtins. */
function writeSyntheticPlugin(root: string): void {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: SYNTHETIC, version: '1.0.0', main: 'index.js' }), 'utf8')
  writeFileSync(join(root, 'index.js'), `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const stateFile = join(import.meta.dirname, 'state.json')
const activatedFile = join(import.meta.dirname, 'activated.txt')

export const name = ${JSON.stringify(SYNTHETIC)}

function readState() {
  if (!existsSync(stateFile)) return {}
  return JSON.parse(readFileSync(stateFile, 'utf8'))
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function apply(ctx) {
  ctx.effect(() => { writeFileSync(activatedFile, String(Date.now()), 'utf8') })
  ctx.inject(['webServer'], (ctx) => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/${SYNTHETIC}/__save',
      handler: (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        const chunks = []
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const current = readState()
            const incoming = body.value ?? {}
            // Shallow per-region merge, the shape WorkBuddy posts.
            for (const [key, slot] of Object.entries(incoming)) {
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
    }), 'synthetic save route')
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/plugins/${SYNTHETIC}/__read',
      handler: (_req, res) => json(res, 200, readState()),
    }), 'synthetic read route')
  })
}
`, 'utf8')
}

/** A plugin whose entry throws: activation must fail without a Host exit. */
function writeBrokenPlugin(root: string): void {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: BROKEN, version: '1.0.0', main: 'index.js' }), 'utf8')
  writeFileSync(join(root, 'index.js'), "throw new Error('a04 packaged broken plugin boom')\n", 'utf8')
}

/** Seed the one setting the Workbench reads at boot, exactly as the UI would have written it. */
function seedRegisteredPlugins(stateDir: string, paths: readonly string[]): void {
  mkdirSync(stateDir, { recursive: true })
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

describe('A04 packaged runtime loads external plugins', () => {
  it('activates a good plugin, saves nested regions across a restart, and degrades a broken one', async () => {
    const work = mkdtempSync(join(tmpdir(), 'tzs-a04-packaged-'))
    tempDirs.push(work)
    const stateDir = join(work, 'state')
    const syntheticDir = join(work, 'plugins', SYNTHETIC)
    const brokenDir = join(work, 'plugins', BROKEN)
    writeSyntheticPlugin(syntheticDir)
    writeBrokenPlugin(brokenDir)
    seedRegisteredPlugins(stateDir, [syntheticDir, brokenDir])

    const first = await launchHost(stateDir)
    expect(existsSync(join(syntheticDir, 'activated.txt')), first.stderr.join('')).toBe(true)

    // The broken neighbour is reported, not fatal.
    const firstStderr = first.stderr.join('')
    expect(firstStderr).toContain(`plugin "${BROKEN}" failed on startup`)
    expect(firstStderr).not.toContain(`plugin "${SYNTHETIC}" failed on startup`)
    expect(first.child.exitCode).toBeNull()

    const cn = {
      enabled: true,
      directory: 'cn-a04-packaged',
      lastCatalog: [{ id: 'm-a04', name: 'A04', multiplier: 0.5, maxTokens: 8_192 }],
      pool: { enabled: false, targetModelId: '', memberAccountIds: [], probeInputTokens: 0 },
    }
    const saved = await post(first, `/plugins/${SYNTHETIC}/__save`, { field: 'regions', value: { cn } })
    const savedText = await saved.text()
    expect(saved.status, savedText).toBe(200)
    expect(JSON.parse(savedText)).toMatchObject({ ok: true, value: { cn } })

    expect(await stopHost(first)).toBe(0)

    // Restart on the same profile: the plugin is activated again and reads the saved value back.
    const second = await launchHost(stateDir)
    const readBack = await read(second, `/plugins/${SYNTHETIC}/__read`)
    expect(readBack.status).toBe(200)
    expect(await readBack.json()).toMatchObject({ cn })

    const global = { enabled: false, directory: 'global-a04-packaged' }
    const merged = await post(second, `/plugins/${SYNTHETIC}/__save`, { field: 'regions', value: { global } })
    expect(merged.status).toBe(200)
    expect(await merged.json()).toMatchObject({ ok: true, value: { cn, global } })
    expect(second.child.exitCode).toBeNull()
    expect(await stopHost(second)).toBe(0)
  }, 300_000)
})
