// 复用形态: F4 | 来源: packages/orchestration/api/tests/golden.spec.ts:1
/**
 * `§6.1` bundle routes, driven through the socket.
 *
 * The three routes are tested the way a client meets them: an HTTP request in, a status,
 * an `ETag` and an error envelope out, over a real bound listener. The bundle port behind
 * them is a real {@link BundleInstaller} over a temp profile with a `pnpm` shim on `PATH`,
 * so "how many package-manager launches happened" is an observed fact rather than a mock
 * expectation — `§13.1` S17.4 forbids replacing the real executor with an in-memory stub.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BundleInstaller, readOperationsLog } from '@tzs/compat'
import { DATABASE_FILE, Store } from '@tzs/orchestration-store'
import { Engine, Queries } from '@tzs/core'
import { listen, type Bound, type Principal } from '../src/index.ts'

const TOKEN = 'bundles-token'
const WATCHDOG_TOKEN = 'bundles-watchdog'

const scratch: string[] = []
const stores: Store[] = []
const bounds: Bound[] = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  for (const bound of bounds.splice(0)) await bound.close()
  for (const store of stores.splice(0)) store.close()
  while (cleanups.length > 0) cleanups.pop()?.()
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * A `pnpm` on `PATH` that counts its launches and performs the one side effect the transaction
 * then verifies: it materialises `node_modules/<name>/package.json` and records the dependency.
 *
 * A shim that only echoed would make every install fail at `verifyInstalled`, which would test
 * the failure path instead of the success path. This one is still a real child process resolved
 * through `PATH`, so "no in-memory stub in place of the executor" holds.
 */
interface PnpmProbe {
  calls: () => number
}

const SHIM_SOURCE = `import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const [counter, profile, ...rest] = process.argv.slice(2)
appendFileSync(counter, 'pnpm\\n')
const verb = rest[0]
const spec = rest[1] ?? ''
const at = spec.lastIndexOf('@')
const split = at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) } : { name: spec, version: '1.0.0' }
const manifestPath = join(profile, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
manifest.dependencies ??= {}
if (verb === 'add') {
  const dir = join(profile, 'node_modules', ...split.name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: split.name, version: split.version, tzs: { bundle: {} } }, null, 2) + '\\n')
  manifest.dependencies[split.name] = split.version
} else if (verb === 'remove') {
  delete manifest.dependencies[split.name]
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\\n')
`

function installPnpmProbe(): PnpmProbe {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-bundles-probe-'))
  scratch.push(dir)
  const counter = join(dir, 'calls.log')
  const shim = join(dir, 'shim.mjs')
  writeFileSync(shim, SHIM_SOURCE, 'utf8')
  // The executor passes `cwd: profileDir`, so `%CD%`/`$PWD` is the profile the shim must edit.
  writeFileSync(join(dir, 'pnpm.cmd'), `@node "${shim}" "${counter}" "%CD%" %*\r\n`, 'utf8')
  writeFileSync(
    join(dir, 'pnpm.ps1'),
    `& node '${shim}' '${counter}' (Get-Location).Path @args\n`,
    'utf8',
  )
  const posix = join(dir, 'pnpm')
  writeFileSync(posix, `#!/bin/sh\nexec node "${shim}" "${counter}" "$PWD" "$@"\n`, 'utf8')
  // `spawn('pnpm')` resolves the POSIX shim through `PATH`, which needs the executable bit.
  if (process.platform !== 'win32') chmodSync(posix, 0o755)
  const previous = process.env['PATH'] ?? ''
  process.env['PATH'] = `${dir}${delimiter}${previous}`
  // Restore in `afterEach` rather than on exit: a lingering PATH entry would let a later spec
  // file count this probe's launches.
  cleanups.push(() => {
    process.env['PATH'] = previous
  })
  return {
    calls: () =>
      existsSync(counter) ? readFileSync(counter, 'utf8').split(/\r?\n/u).filter(Boolean).length : 0,
  }
}

/** A profile whose manifest is the `§5.8` selection authority. */
function makeProfile(bundles: readonly string[] = ['@tzs/base']): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-bundles-profile-'))
  scratch.push(dir)
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify(
      { name: 'tzs-profile-fixture', version: '0.0.0', private: true, dependencies: {}, tzs: { profile: { bundles: [...bundles] } } },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return dir
}

/** Put a package on disk with a given `tzs` block, as a completed install would. */
function materialize(profileDir: string, name: string, extra: Record<string, unknown> = {}): void {
  const dir = join(profileDir, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name, version: '1.0.0', tzs: { bundle: {} }, ...extra }, null, 2)}\n`,
    'utf8',
  )
}

interface Harness {
  readonly directory: string
  readonly profileDir: string
  readonly origin: string
  readonly probe: PnpmProbe
  readonly tokens: ReadonlyMap<string, Principal>
  readonly installer: BundleInstaller
  call(path: string, init?: RequestInit, token?: string): Promise<Response>
}

interface HarnessOptions {
  /** Wired bundle port; `false` leaves the host without one so the routes answer `503`. */
  readonly wired?: boolean
  /** Permissions the port resolves before the install, to reach the `202` branch. */
  readonly permissions?: { readonly subprocess?: boolean }
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const wired = options.wired ?? true
  const directory = mkdtempSync(join(tmpdir(), 'tzs-bundles-api-'))
  scratch.push(directory)
  const profileDir = makeProfile()
  const probe = installPnpmProbe()
  const store = new Store(join(directory, DATABASE_FILE))
  stores.push(store)
  const engine = new Engine(store, { now: () => Date.parse('2026-12-01T00:00:00.000Z'), listed: () => true, mode: () => 'auto' })
  const queries = new Queries(store, {
    version: '0.0.0-test',
    build: 'build-test',
    startedAt: '2026-12-01T00:00:00.000Z',
  })
  const tokens: ReadonlyMap<string, Principal> = new Map([
    [TOKEN, 'root_user'],
    [WATCHDOG_TOKEN, 'watchdog'],
  ])
  const installer = new BundleInstaller({
    profileDir,
    pnpmCommand: 'pnpm',
    ...(options.permissions === undefined ? {} : { resolvePermissions: async () => options.permissions }),
  })
  const bound = await listen({
    engine,
    queries,
    tokens,
    ...(wired
      ? {
          pluginBundles: {
            listBundles: async () => await installer.list(),
            installBundle: async (request, context) =>
              await installer.install(request, {
                principal: context.principal,
                traceId: context.traceId,
                ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
                ...(context.ifMatch === undefined ? {} : { ifMatch: context.ifMatch }),
              }),
            removeBundle: async (name, context) =>
              await installer.remove(name, {
                principal: context.principal,
                traceId: context.traceId,
                ...(context.idempotencyKey === undefined ? {} : { idempotencyKey: context.idempotencyKey }),
                ...(context.ifMatch === undefined ? {} : { ifMatch: context.ifMatch }),
              }),
            bundleHealth: async () => await installer.summary(),
          },
        }
      : {}),
  })
  bounds.push(bound)
  return {
    directory,
    profileDir,
    origin: bound.origin,
    probe,
    tokens,
    installer,
    call: (path, init = {}, token = TOKEN) =>
      fetch(`${bound.origin}/api/v1${path}`, {
        ...init,
        headers: {
          'x-tzs-request': '1',
          authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
      }),
  }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

function envelope(body: Record<string, unknown>): Record<string, unknown> {
  return body['error'] as Record<string, unknown>
}

describe('§6.1 GET /plugins/bundles', () => {
  it('projects the profile selection with an ETag carrying the revision', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles')
    expect(response.status).toBe(200)
    expect(response.headers.get('etag')).toBe('"1"')
    const body = await json(response)
    const items = body['items'] as Record<string, unknown>[]
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      name: '@tzs/base',
      packageName: '@tzs/base',
      selected: true,
      // §5.4: a selected bundle whose package is not on disk is not active.
      active: false,
      source: 'builtin',
      patchPath: null,
      skipped: false,
    })
    expect((items[0] as Record<string, unknown>)['lastError']).toMatchObject({ code: 'not-bundle' })
  })

  it('marks a bundle active only once its package layer really exists', async () => {
    const test = await harness()
    materialize(test.profileDir, '@tzs/base')
    const items = (await json(await test.call('/plugins/bundles')))['items'] as Record<string, unknown>[]
    expect(items[0]).toMatchObject({ selected: true, active: true, version: '1.0.0', lastError: null })
  })

  it('lets watchdog read but refuses it every write', async () => {
    const test = await harness()
    expect((await test.call('/plugins/bundles', {}, WATCHDOG_TOKEN)).status).toBe(200)
    const post = await test.call(
      '/plugins/bundles',
      { method: 'POST', body: JSON.stringify({ name: '@example/tzs-tools' }) },
      WATCHDOG_TOKEN,
    )
    expect(post.status).toBe(401)
    expect(envelope(await json(post))['code']).toBe('unauthorized')
    const del = await test.call(
      '/plugins/bundles/%40tzs%2Fbase',
      { method: 'DELETE' },
      WATCHDOG_TOKEN,
    )
    expect(del.status).toBe(401)
  })

  it('refuses a missing token before it matches the path', async () => {
    const test = await harness()
    const response = await fetch(`${test.origin}/api/v1/plugins/bundles`, {
      headers: { 'x-tzs-request': '1' },
    })
    expect(response.status).toBe(401)
    expect(envelope(await json(response))['code']).toBe('unauthorized')
  })

  it('rejects any query parameter rather than ignoring it', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles?page=1')
    expect(response.status).toBe(400)
    const error = envelope(await json(response))
    expect(error['code']).toBe('invalid-params')
    expect((error['details'] as Record<string, unknown>)['field']).toBe('page')
  })

  it('answers 503 when the host has no bundle port rather than inventing rows', async () => {
    const test = await harness({ wired: false })
    const response = await test.call('/plugins/bundles')
    expect(response.status).toBe(503)
    expect(envelope(await json(response))['code']).toBe('bundle-management-unavailable')
  })
})

describe('§6.1 POST /plugins/bundles', () => {
  it('commits one install and answers with the new ETag', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base', version: '1.0.0' }),
      headers: { 'idempotency-key': 'k-install-1' },
    })
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body['status']).toBe('restart-required')
    expect(body['restartReason']).toBe('no-hmr')
    expect(typeof body['installId']).toBe('string')
    expect(response.headers.get('etag')).toBe('"2"')
    expect(test.probe.calls()).toBe(1)
    const manifest = JSON.parse(readFileSync(join(test.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    expect((manifest['tzs'] as { profile: { bundles: string[] } }).profile.bundles).toContain('@tzs/base')
  })

  it('replays the same key and the same digest without a second pnpm launch', async () => {
    const test = await harness()
    const send = async (): Promise<Response> =>
      await test.call('/plugins/bundles', {
        method: 'POST',
        body: JSON.stringify({ name: '@tzs/base' }),
        headers: { 'idempotency-key': 'k-replay' },
      })
    const first = await send()
    const second = await send()
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const a = await json(first)
    const b = await json(second)
    expect(b['installId']).toBe(a['installId'])
    expect(test.probe.calls()).toBe(1)
  })

  it('answers 409 conflict when the same key carries a different digest', async () => {
    const test = await harness()
    await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base' }),
      headers: { 'idempotency-key': 'k-differs' },
    })
    const second = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base', version: '2.0.0' }),
      headers: { 'idempotency-key': 'k-differs' },
    })
    expect(second.status).toBe(409)
    expect(envelope(await json(second))['code']).toBe('conflict')
    expect(test.probe.calls()).toBe(1)
  })

  it('answers 409 stale-revision when If-Match names an older revision', async () => {
    const test = await harness()
    await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base' }),
      headers: { 'idempotency-key': 'k-rev-1' },
    })
    const stale = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base', version: '1.0.0' }),
      headers: { 'idempotency-key': 'k-rev-2', 'if-match': '"1"' },
    })
    expect(stale.status).toBe(409)
    const error = envelope(await json(stale))
    expect(error['code']).toBe('stale-revision')
    expect(error['details']).toMatchObject({ field: 'If-Match', currentRevision: 2 })
  })

  it('rejects a malformed If-Match before the transaction opens', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base' }),
      headers: { 'if-match': 'not-a-revision' },
    })
    expect(response.status).toBe(400)
    const error = envelope(await json(response))
    expect(error['code']).toBe('invalid-params')
    expect((error['details'] as Record<string, unknown>)['field']).toBe('If-Match')
    expect(test.probe.calls()).toBe(0)
  })

  it('rejects a malformed Idempotency-Key with 400 and no pnpm launch', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base' }),
      headers: { 'idempotency-key': 'bad key with spaces' },
    })
    expect(response.status).toBe(400)
    expect((envelope(await json(response))['details'] as Record<string, unknown>)['field']).toBe(
      'Idempotency-Key',
    )
    expect(test.probe.calls()).toBe(0)
  })

  it('rejects a path-shaped name and a traversal patch with 400 before the lock', async () => {
    const test = await harness()
    for (const body of [
      { name: '../escape' },
      { name: 'C:\\Windows\\system32' },
      { name: '/abs/path' },
      { name: '@tzs/base', patch: '../../etc/passwd' },
      { name: '@tzs/base', patch: '/absolute/patch.yml' },
      { name: '@tzs/base', version: 'not a range' },
    ]) {
      const response = await test.call('/plugins/bundles', { method: 'POST', body: JSON.stringify(body) })
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(envelope(await json(response))['code']).toBe('invalid-params')
    }
    expect(test.probe.calls()).toBe(0)
  })

  it('rejects a body that is not a JSON object', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles', { method: 'POST', body: '[]' })
    expect(response.status).toBe(400)
    expect((envelope(await json(response))['details'] as Record<string, unknown>)['field']).toBe('body')
  })

  it('answers 503 when the host has no bundle port', async () => {
    const test = await harness({ wired: false })
    const response = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base' }),
    })
    expect(response.status).toBe(503)
    expect(envelope(await json(response))['code']).toBe('bundle-management-unavailable')
  })

  it('answers 202 pending-approval and holds the lock for nobody while it waits', async () => {
    // A package that asks for a sensitive permission cannot be installed on the strength of
    // the request that described it (§8.6), so the port records a binding and returns 202.
    const test = await harness({ permissions: { subprocess: true } })
    const response = await test.call('/plugins/bundles', {
      method: 'POST',
      body: JSON.stringify({ name: '@tzs/base' }),
      headers: { 'idempotency-key': 'k-approval' },
    })
    expect(response.status).toBe(202)
    const body = await json(response)
    expect(body['status']).toBe('pending-approval')
    expect(typeof body['installId']).toBe('string')
    expect(body['permissions']).toStrictEqual({ subprocess: true })
    expect(response.headers.get('etag')).toBeNull()
    expect(test.probe.calls()).toBe(0)
    // The record is persisted as a binding a later decision resumes, not a lock held open.
    const log = await readOperationsLog(test.profileDir)
    const held = log?.operations.find(entry => entry.installId === body['installId'])
    expect(held?.phase).toBe('awaiting_approval')
    expect(held?.consumed).toBe(false)
    expect(typeof held?.expiresAt).toBe('string')
  })
})

describe('§6.1 DELETE /plugins/bundles/{name}', () => {
  it('decodes a scoped name from one path segment and reports removed', async () => {
    const test = await harness()
    materialize(test.profileDir, '@tzs/base')
    const response = await test.call('/plugins/bundles/%40tzs%2Fbase', {
      method: 'DELETE',
      headers: { 'idempotency-key': 'k-remove' },
    })
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body['status']).toBe('removed')
    expect(response.headers.get('etag')).toBe('"2"')
    const manifest = JSON.parse(readFileSync(join(test.profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
    expect((manifest['tzs'] as { profile: { bundles: string[] } }).profile.bundles).toStrictEqual([])
    // §8.1 step 4: a builtin is deselected, never `pnpm remove`d.
    expect(test.probe.calls()).toBe(0)
    expect(existsSync(join(test.profileDir, 'node_modules', '@tzs', 'base', 'package.json'))).toBe(true)
  })

  it('removes an external dependency through pnpm and drops it from the selection', async () => {
    const test = await harness()
    const manifestPath = join(test.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest['dependencies'] = { '@example/tzs-tools': '1.0.0' }
    manifest['tzs'] = { profile: { bundles: ['@example/tzs-tools'] } }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    materialize(test.profileDir, '@example/tzs-tools')
    const response = await test.call('/plugins/bundles/%40example%2Ftzs-tools', { method: 'DELETE' })
    expect(response.status).toBe(200)
    expect(test.probe.calls()).toBe(1)
  })

  it('answers 404 bundle-not-found for a name that is not selected', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles/%40example%2Fnope', { method: 'DELETE' })
    expect(response.status).toBe(404)
    expect(envelope(await json(response))['code']).toBe('bundle-not-found')
    expect(test.probe.calls()).toBe(0)
  })

  it('restores the selection and never claims removed when pnpm fails', async () => {
    const test = await harness()
    const manifestPath = join(test.profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    manifest['dependencies'] = { '@example/tzs-tools': '1.0.0' }
    manifest['tzs'] = { profile: { bundles: ['@example/tzs-tools'] } }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    // Make the shim fail so `pnpm remove` reports a non-zero exit.
    const probeDir = mkdtempSync(join(tmpdir(), 'tzs-bundles-fail-'))
    scratch.push(probeDir)
    writeFileSync(join(probeDir, 'pnpm.cmd'), '@exit /b 1\r\n', 'utf8')
    writeFileSync(join(probeDir, 'pnpm.ps1'), 'exit 1\n', 'utf8')
    const failing = join(probeDir, 'pnpm')
    writeFileSync(failing, '#!/bin/sh\nexit 1\n', 'utf8')
    if (process.platform !== 'win32') chmodSync(failing, 0o755)
    const previous = process.env['PATH'] ?? ''
    process.env['PATH'] = `${probeDir}${delimiter}${previous}`
    try {
      const response = await test.call('/plugins/bundles/%40example%2Ftzs-tools', { method: 'DELETE' })
      expect(response.status).not.toBe(200)
      const body = await json(response)
      expect(JSON.stringify(body)).not.toContain('removed')
      const restored = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
      expect((restored['tzs'] as { profile: { bundles: string[] } }).profile.bundles).toStrictEqual([
        '@example/tzs-tools',
      ])
      expect((restored['dependencies'] as Record<string, string>)['@example/tzs-tools']).toBe('1.0.0')
    } finally {
      process.env['PATH'] = previous
    }
  })

  it('rejects a malformed percent-encoded name with 400', async () => {
    const test = await harness()
    const response = await test.call('/plugins/bundles/%E0%A4%A', { method: 'DELETE' })
    expect(response.status).toBe(400)
    expect((envelope(await json(response))['details'] as Record<string, unknown>)['field']).toBe('name')
  })
})

describe('§8.10 legacy POST /plugins/install', () => {
  it('delegates to the bundle transaction and keeps the legacy body shape', async () => {
    const test = await harness()
    const response = await test.call('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ spec: '@tzs/base@1.0.0' }),
      headers: { 'idempotency-key': 'k-legacy' },
    })
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(Object.keys(body).sort()).toStrictEqual(['installId', 'status'])
    expect(body['status']).toBe('installing')
    expect(test.probe.calls()).toBe(1)
  })

  it('keeps pending-approval visible through the legacy status field', async () => {
    const test = await harness()
    const profileDir = makeProfile()
    const bounded = new BundleInstaller({
      profileDir,
      pnpmCommand: 'pnpm',
      resolvePermissions: async () => ({ subprocess: true }),
    })
    const store = new Store(join(test.directory, 'legacy.sqlite'))
    stores.push(store)
    const bound = await listen({
      engine: new Engine(store, { now: () => 0, listed: () => true, mode: () => 'auto' }),
      queries: new Queries(store, {
        version: '0.0.0-test',
        build: 'build-test',
        startedAt: '2026-12-01T00:00:00.000Z',
      }),
      tokens: test.tokens,
      pluginBundles: {
        listBundles: async () => await bounded.list(),
        installBundle: async (request, context) =>
          await bounded.install(request, { principal: context.principal, traceId: context.traceId }),
        removeBundle: async (name, context) =>
          await bounded.remove(name, { principal: context.principal, traceId: context.traceId }),
      },
    })
    bounds.push(bound)
    const response = await fetch(`${bound.origin}/api/v1/plugins/install`, {
      method: 'POST',
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ spec: '@tzs/base' }),
    })
    expect(response.status).toBe(202)
    expect(await json(response)).toMatchObject({ status: 'pending-approval' })
  })

  it('still refuses a malformed spec with 400', async () => {
    const test = await harness()
    const response = await test.call('/plugins/install', {
      method: 'POST',
      body: JSON.stringify({ spec: 'rm -rf /' }),
    })
    expect(response.status).toBe(400)
    expect(envelope(await json(response))['code']).toBe('invalid-params')
    expect(test.probe.calls()).toBe(0)
  })

  it('still answers through the legacy installer port when no bundle port is wired', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'tzs-bundles-legacy-'))
    scratch.push(directory)
    const store = new Store(join(directory, DATABASE_FILE))
    stores.push(store)
    const bound = await listen({
      engine: new Engine(store, { now: () => 0, listed: () => true, mode: () => 'auto' }),
      queries: new Queries(store, {
        version: '0.0.0-test',
        build: 'build-test',
        startedAt: '2026-12-01T00:00:00.000Z',
      }),
      tokens: new Map([[TOKEN, 'root_user']]),
      pluginInstaller: () => ({ installId: 'legacy-1', status: 'installing' }),
    })
    bounds.push(bound)
    const response = await fetch(`${bound.origin}/api/v1/plugins/install`, {
      method: 'POST',
      headers: {
        'x-tzs-request': '1',
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ spec: '@tzs/base' }),
    })
    expect(response.status).toBe(202)
    expect(await json(response)).toStrictEqual({ installId: 'legacy-1', status: 'installing' })
  })
})

describe('§4.4.1 /health bundle aggregate', () => {
  it('reports the projection without paths, names or credentials', async () => {
    const test = await harness()
    materialize(test.profileDir, '@tzs/base')
    const response = await test.call('/health')
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body['status']).toBe('ok')
    expect(body['bundles']).toStrictEqual({
      available: true,
      revision: 1,
      total: 1,
      active: 1,
      selected: 1,
      failed: 0,
      recoveryRequired: false,
    })
    const text = JSON.stringify(body['bundles'])
    expect(text).not.toContain(test.profileDir)
    expect(text).not.toContain('@tzs/base')
  })

  it('degrades the whole response when a recovery is still required', async () => {
    const test = await harness()
    const logPath = join(test.profileDir, '.plugin-manager', 'operations.json')
    mkdirSync(join(test.profileDir, '.plugin-manager'), { recursive: true })
    writeFileSync(
      logPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          revision: 3,
          operations: [
            {
              installId: 'op-broken',
              principal: 'root_user',
              method: 'POST',
              target: '@example/tzs-tools',
              requestDigest: 'sha256:00',
              phase: 'recovery_required',
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const body = await json(await test.call('/health'))
    expect(body['status']).toBe('degraded')
    expect((body['bundles'] as Record<string, unknown>)['recoveryRequired']).toBe(true)
  })
})
