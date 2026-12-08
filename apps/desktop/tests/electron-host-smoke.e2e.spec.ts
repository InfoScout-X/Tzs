/**
 * Standalone packaged-Host smoke test: copies the self-contained `primary-runtime/index.mjs`
 * into an isolated temp directory with ZERO `node_modules` and spawns it via
 * `ELECTRON_RUN_AS_NODE=1` through the Electron binary named by `TZS_ELECTRON_PATH` (falling back
 * to `process.execPath`) to verify §8.13 IPC handshake,
 * `/api/v1/health`, `/api/v1/llm/models`, `/api/v1/llm/defaults`, and graceful shutdown.
 * The image check supplies only the packaged native dependencies after the zero-module smoke.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const BUNDLED_HOST = resolve(REPO_ROOT, 'apps/desktop/dist-runtime/primary-runtime/index.mjs')
const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist')
const ELECTRON_EXE = process.env['TZS_ELECTRON_PATH'] === undefined
  ? undefined
  : join(process.env['TZS_ELECTRON_PATH'], 'electron.exe')

const tempDirs: string[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    await new Promise<void>(resolve => {
      child.once('exit', () => resolve())
      child.kill()
    })
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('Packaged Electron Host standalone smoke', () => {
  it('exposes and writes the permission preference from the bundled profile', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'tzs-bundled-permission-'))
    tempDirs.push(stateDir)
    const runner = ELECTRON_EXE !== undefined && existsSync(ELECTRON_EXE) ? ELECTRON_EXE : process.execPath
    const secret = 's11-bundled-permission-isolated'
    const child = spawn(runner, [BUNDLED_HOST, '--state-dir', stateDir, '--port', '0', '--tzs-secret=' + secret], {
      cwd: stateDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '', NODE_OPTIONS: '--no-global-search-paths' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    try {
      const { url, token } = await new Promise<{ url: string; token: string }>((ready, fail) => {
        const timer = setTimeout(() => { fail(new Error('Bundled Host startup timed out: ' + stderr)) }, 25_000)
        child.once('exit', (code) => { clearTimeout(timer); fail(new Error('Bundled Host exited: ' + String(code) + '\n' + stderr)) })
        child.on('message', (raw: unknown) => {
          const message = raw as { type: string; url?: string; token?: string }
          if (message.type === 'starting') child.send({ type: 'secret', secret })
          if (message.type === 'url' && message.url !== undefined && message.token !== undefined) {
            clearTimeout(timer)
            ready({ url: message.url, token: message.token })
          }
        })
      })
      const rpc = async (method: string, args: object = {}) => {
        const response = await fetch(url + '/api/' + method, {
          method: 'POST',
          headers: { 'x-tzs-request': '1', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload: { args } }),
        })
        expect(response.status).toBe(200)
        return response.json()
      }
      const settings = await rpc('settings/describe')
      const permission = settings.result.value.namespaces.find((row: { ns: string }) => row.ns === 'permission')
      expect(permission, stderr).toMatchObject({ revision: expect.any(Number) })
      const update = await rpc('settings/mutate', {
        ns: 'permission', expectedRevision: permission.revision,
        ops: [{ op: 'set', path: ['defaultPreset'], value: 'danger-full-access' }],
      })
      expect(update, JSON.stringify(update)).toMatchObject({ result: { ok: true, value: { value: { defaultPreset: 'danger-full-access' } } } })
      expect(await rpc('permissionPresets/catalog')).toMatchObject({ result: { ok: true, value: { defaultPreset: 'danger-full-access' } } })
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((done) => {
          const timer = setTimeout(() => { child.kill() }, 4000)
          child.once('exit', () => { clearTimeout(timer); done() })
          if (child.connected) child.send({ type: 'shutdown' })
          else child.kill()
        })
      }
    }
  })

  it('runs primary-runtime/index.mjs in an isolated dir with zero node_modules via ELECTRON_RUN_AS_NODE=1', async () => {
    if (!existsSync(BUNDLED_HOST)) {
      throw new Error(`Missing bundled host at ${BUNDLED_HOST}. Run bundle-desktop-electron.ts first.`)
    }
    const packagePaths = JSON.parse(readFileSync(resolve(REPO_ROOT, 'apps/web/client-packages.json'), 'utf8')) as string[]
    const expectedModules = packagePaths.map(path => {
      const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages', path, 'package.json'), 'utf8')) as {
        readonly name: string
        readonly tzs?: { readonly client?: { readonly inject?: readonly string[] } }
      }
      return { id: manifest.name, inject: [...manifest.tzs?.client?.inject ?? []].sort() }
    })
    const providerModules = ['@tzs/llm-provider-byok', '@tzs/llm-provider-lm-studio', '@tzs/llm-provider-ollama']
    const ids = expectedModules.map(row => row.id)
    // Keep the original S14 roster count; require exactly the three new
    // provider client halves alongside it and reject duplicate module IDs.
    expect(ids.filter(id => !providerModules.includes(id))).toHaveLength(77)
    expect(ids.filter(id => providerModules.includes(id)).sort()).toEqual(providerModules)
    expect(new Set(ids).size).toBe(77 + providerModules.length)
    const runner = ELECTRON_EXE !== undefined && existsSync(ELECTRON_EXE) ? ELECTRON_EXE : process.execPath
    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-isolated-host-'))
    tempDirs.push(tempRoot)
    const isolatedDir = join(tempRoot, 'primary-runtime')
    const stateDir = join(tempRoot, 'state')
    mkdirSync(isolatedDir)

    const isolatedEntry = join(isolatedDir, 'index.mjs')
    copyFileSync(BUNDLED_HOST, isolatedEntry)
    // The official provider payload is an installation asset, not a
    // node_modules dependency. Recreate that sibling directory in isolation.
    cpSync(join(dirname(BUNDLED_HOST), 'model-plugins'), join(isolatedDir, 'model-plugins'), { recursive: true })

    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    const child = spawn(
      runner,
      [isolatedEntry, '--state-dir', stateDir, '--web-dist', WEB_DIST, '--port', '0', `--tzs-secret=${secret}`],
      {
        cwd: isolatedDir,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          NODE_PATH: '',
          NODE_OPTIONS: '--no-global-search-paths',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      },
    )

    children.push(child)
    const stderrChunks: string[] = []
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk.toString('utf8'))
    })

    const announced = await new Promise<{ readonly url: string; readonly token: string }>((res, rej) => {
      // The bound sits well above the ~2 s a warm machine needs, because the host boots a 6 MiB
      // bundle from cold on a 2-core runner, and this timer is here to fail loudly on a hang, not
      // to measure how fast a runner is.
      const timer = setTimeout(() => {
        child.kill()
        rej(new Error(`Handshake timed out. stderr: ${stderrChunks.join('')}`))
      }, 60_000)

      child.on('message', (raw: unknown) => {
        if (typeof raw !== 'object' || raw === null) return
        const msg = raw as { readonly type?: string; readonly url?: string; readonly token?: string }
        if (msg.type === 'starting') {
          child.send({ type: 'secret', secret })
        } else if (msg.type === 'url' && typeof msg.url === 'string' && typeof msg.token === 'string') {
          clearTimeout(timer)
          res({ url: msg.url, token: msg.token })
        }
      })

      child.once('exit', (code) => {
        clearTimeout(timer)
        rej(new Error(`Host exited early with code ${String(code)}. stderr: ${stderrChunks.join('')}`))
      })
    })

    const headers = {
      'x-tzs-request': '1',
      authorization: `Bearer ${announced.token}`,
    }

    const html = await fetch(announced.url)
    expect(html.status).toBe(200)
    const json = /globalThis\["__TZS_BOOT__"\] = (.*?)<\/script>/.exec(await html.text())?.[1]
    expect(json).toBeDefined()
    const graph = JSON.parse(json!) as {
      readonly rev: string
      readonly release: { readonly version: string; readonly commit?: string }
      readonly entries: ReadonlyArray<{ readonly id: string; readonly inject?: string[]; readonly url: string; readonly rev: string }>
      readonly batches: ReadonlyArray<{ readonly url: string; readonly rev: string; readonly entries: string[] }>
    }
    expect(graph.rev).toBeTruthy()
    expect(graph.release.version).toBeTruthy()
    const byName = (a: { readonly id: string }, b: { readonly id: string }) => a.id.localeCompare(b.id)
    expect(graph.entries.map(row => ({ id: row.id, inject: [...row.inject ?? []].sort() })).sort(byName))
      .toEqual(expectedModules.sort(byName))
    // §12.4 keeps the first screen under 6 MB by leaving non-critical rows out of every
    // initial-load batch: they stay graph entries with a single-resource URL and arrive on
    // first use, so batches cover a strict subset of the rows.
    const batched = graph.batches.flatMap(batch => batch.entries)
    expect(new Set(batched).size).toBe(batched.length)
    expect(batched.every(id => graph.entries.some(row => row.id === id))).toBe(true)
    expect(graph.entries.some(row => !batched.includes(row.id))).toBe(true)

    for (const row of graph.entries) {
      expect(row.rev).toBeTruthy()
      expect(Buffer.byteLength(row.url, 'utf8')).toBeLessThanOrEqual(3072)
      const response = await fetch(new URL(row.url, announced.url), { method: 'HEAD' })
      expect(response.status, row.id).toBe(200)
      expect(response.headers.get('content-type')).toContain('javascript')
    }

    for (const batch of graph.batches) {
      expect(Buffer.byteLength(batch.url, 'utf8')).toBeLessThanOrEqual(3072)
      expect(batch.rev).toBeTruthy()
      const response = await fetch(new URL(batch.url, announced.url))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('javascript')
      const body = await response.text()
      // Minified bundles carry a template literal id, so the quote is a capture, not a literal.
      const registrations = [...body.matchAll(/window\.__ModuleLoader__\.load\(\{\s*id:\s*(["'`])([^"'`]+)\1/gu)]
        .map(match => match[2]!)
      expect(registrations).toEqual(batch.entries)
    }

    const healthRes = await fetch(`${announced.url}/api/v1/health`, { headers })
    expect(healthRes.status).toBe(200)

    const modelsRes = await fetch(`${announced.url}/api/v1/llm/models`, { headers })
    expect(modelsRes.status).toBe(200)
    const modelsJson = (await modelsRes.json()) as {
      readonly items: ReadonlyArray<{ readonly provider: string; readonly id: string }>
    }
    expect(modelsJson.items.some((m) => m.provider === 'workbuddy')).toBe(true)
    expect(modelsJson.items.some((m) => m.provider === 'our-free-model')).toBe(true)

    const defaultsRes = await fetch(`${announced.url}/api/v1/llm/defaults`, { headers })
    expect(defaultsRes.status).toBe(200)
    const defaultsJson = (await defaultsRes.json()) as {
      readonly defaults: { readonly provider: string; readonly modelId: string } | null
    }
    expect(defaultsJson.defaults).not.toBeNull()
    expect(modelsJson.items).toContainEqual(expect.objectContaining({ provider: defaultsJson.defaults?.provider, id: defaultsJson.defaults?.modelId }))

    const packagedModules = join(dirname(BUNDLED_HOST), 'node_modules')
    const isolatedModules = join(isolatedDir, 'node_modules')
    expect(existsSync(isolatedModules)).toBe(false)
    cpSync(packagedModules, isolatedModules, { recursive: true })
    const imageBytes = readFileSync(resolve(REPO_ROOT, 'apps/web/public/tzs-logo.png'))
    const digest = createHash('sha256').update(imageBytes).digest('hex')
    const imageDir = join(stateDir, 'spill', 'attachments', 'v1', 'objects', digest.slice(0, 2))
    mkdirSync(imageDir, { recursive: true })
    writeFileSync(join(imageDir, digest), imageBytes)
    const attachment = {
      attachmentId: `sha256:${digest}`, mediaType: 'image/png', bytes: imageBytes.length,
      width: imageBytes.readUInt32BE(16), height: imageBytes.readUInt32BE(20),
    }
    const image = await fetch(`${announced.url}/api/session/attachment`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'packaged-image', method: 'session/attachment',
        payload: { args: { request: { sessionId: 'image-resource-scope', attachment } } },
      }),
    })
    const imageResult: unknown = await image.json()
    const created = await fetch(`${announced.url}/api/v1/sessions`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceDir: stateDir }),
    })
    const { sessionId } = await created.json() as { sessionId: string }
    const uploadUrl = new URL('/api/session/uploadFileBinary', announced.url)
    uploadUrl.searchParams.set('sessionId', sessionId)
    uploadUrl.searchParams.set('name', 'packaged.png')
    uploadUrl.searchParams.set('mediaType', 'image/png')
    const upload = await fetch(uploadUrl, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: imageBytes,
    })
    const uploadResult: unknown = await upload.json()

    // Graceful §8.13 shutdown over IPC
    const exitCode = await new Promise<number | null>((res, rej) => {
      let sawShutdownComplete = false
      const timer = setTimeout(() => {
        child.kill()
        rej(new Error('Timed out waiting for shutdown-complete'))
      }, 60_000)

      child.on('message', (raw: unknown) => {
        if (typeof raw === 'object' && raw !== null && (raw as { type?: string }).type === 'shutdown-complete') {
          sawShutdownComplete = true
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        expect(sawShutdownComplete).toBe(true)
        res(code)
      })
      child.send({ type: 'shutdown' })
    })

    expect(exitCode).toBe(0)
    expect(imageResult).toMatchObject({ result: { ok: true, value: { attachment, data: expect.any(String) } } })
    const encoded = (imageResult as { result: { value: { data: string } } }).result.value.data
    expect(createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('hex')).toBe(digest)
    expect(created.status).toBe(201)
    expect(upload.status).toBe(200)
    expect(uploadResult, JSON.stringify(uploadResult)).toMatchObject({ ok: true, value: {
      receiptId: expect.stringMatching(/^[0-9a-f-]{36}$/u), image: { name: 'packaged.png', width: 128, height: 128 },
    } })
    // Booting a 6 MiB bundle, then fetching the full client graph plus every batch, takes ~24 s on a
    // development machine. A shared 2-core CI runner needs several times that, and the case proves
    // the packaged host serves its module graph, not that it does so inside 30 s.
  }, 180_000)
})
