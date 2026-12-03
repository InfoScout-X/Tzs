// reuse-exempt: Tests cover YAML sealing through the real credential service and document lock.
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Context, Service } from '@tzs/cordis'
import { credentialKey, credentialRef } from '@tzs/credentials'
import { createLaunchEnvironmentSnapshot, LAUNCH_ENVIRONMENT_KEY } from '@tzs/launch-environment'
import LocalCredentialProvider, { type Config, type LocalSealBackend } from '../src/index.ts'

const ref = credentialRef('S24_TOKEN')
const key = credentialKey('openai', 'primary')
const secret = 's24-local-secret-密钥'
const apiKey = { kind: 'api-key' as const, key: secret, env: { ANOTHER_SECRET: 'stored-environment-value' } }
let root: string
let path: string
const contexts: Context[] = []

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tzs-local-os-seal-'))
  path = join(root, '.credentials.yaml')
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
})

function mockSealer() {
  const values = new Map<string, string>()
  return {
    kind: 'electron-safe-storage',
    isAvailable: vi.fn(async () => true),
    seal: vi.fn(async (value: string) => {
      const payloadBase64 = randomBytes(16).toString('base64')
      values.set(payloadBase64, value)
      return JSON.stringify({
        format: 'tzs-os-sealed/v1', backend: 'electron-safe-storage', keyScope: 'profile',
        payloadBase64, sealedAt: '2026-12-03T00:00:00.000Z',
      })
    }),
    unseal: vi.fn(async (json: string) => {
      const value: unknown = values.get(JSON.parse(json).payloadBase64)
      if (typeof value !== 'string') throw new Error(secret, { cause: json })
      return value
    }),
  } satisfies LocalSealBackend
}

function makeContext(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide(LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
    { source: 'user-env', values: { [ref]: 'home-dotenv-fallback' } },
    { source: 'project-env', values: { [ref]: 'project-dotenv-fallback' } },
  ]))
  return ctx
}

async function open(config: Partial<Config> = {}) {
  const ctx = makeContext()
  await ctx.plugin(LocalCredentialProvider, { path, watch: false, ...config })
  return ctx.credentials
}

it('seals references and structured credentials, then resolves them after restart', async () => {
  const sealer = mockSealer()
  const store = await open({ sealer })
  expect(await store.resolve(ref)).toMatchObject({ source: 'project-env', value: 'project-dotenv-fallback' })
  await store.set(ref, secret)
  await store.modifyRecord(key, async () => apiKey)
  const grant = credentialKey('openai', 'oauth')
  await store.modifyRecord(grant, async () => ({ kind: 'grant', payload: { refreshToken: secret } }))
  const raw = await readFile(path, 'utf8')
  expect(raw.match(/tzs-sealed:/g)).toHaveLength(3)
  expect(raw).not.toContain(secret)
  expect(raw).not.toContain('stored-environment-value')
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)

  const reopened = await open({ sealer })
  expect(await reopened.resolve(ref)).toEqual({ value: secret, source: 'file' })
  expect(await reopened.describe(ref)).toMatchObject({ configured: true, masked: expect.any(String) })
  expect(inspect(await reopened.describe(ref))).not.toContain(secret)
  expect(await reopened.readRecord(key)).toEqual(apiKey)
  expect(await reopened.readRecord(grant)).toEqual({ kind: 'grant', payload: { refreshToken: secret } })
  await reopened.deleteRecord(key)
  await reopened.unset(ref)
  expect(await reopened.resolve(ref)).toMatchObject({ source: 'project-env', value: 'project-dotenv-fallback' })
  expect(await reopened.readRecord(key)).toBeUndefined()
})

it('migrates old indexed values in place with two providers booting together', async () => {
  const raw = [
    '# credentials document', 'version: 1', 'refs:', `  S24_TOKEN: ${secret} # token description`,
    'records:', '  openai/primary:', '    kind: api-key', `    key: ${secret}`,
    'metadata: { retained: true }', '',
  ].join('\n')
  await writeFile(path, raw, { mode: 0o600 })
  const sealer = mockSealer()
  const stores = await Promise.all([open({ sealer }), open({ sealer })])
  for (const store of stores) {
    expect(await store.resolve(ref)).toMatchObject({ value: secret })
    expect(await store.readRecord(key)).toEqual({ kind: 'api-key', key: secret })
  }
  const migrated = await readFile(path, 'utf8')
  expect(migrated).not.toContain(secret)
  expect(migrated.match(/tzs-sealed:/g)).toHaveLength(2)
  expect(migrated).toContain('# token description')
  expect(migrated).toContain('metadata: { retained: true }')
  expect(sealer.seal).toHaveBeenCalledTimes(2)
})

it('keeps the old flat layout readable and migrates it with a single secure rewrite', async () => {
  await writeFile(path, `# legacy\nS24_TOKEN: ${secret}\n`, { mode: 0o600 })
  const sealer = mockSealer()
  sealer.isAvailable.mockResolvedValue(false)
  const store = await open({ sealer })
  expect(await store.resolve(ref)).toMatchObject({ value: secret })
  expect(await readFile(path, 'utf8')).toBe(`# legacy\nS24_TOKEN: ${secret}\n`)
  await expect(store.set(ref, secret)).rejects.toHaveProperty('code', 'OS_SEAL_UNAVAILABLE')
  sealer.isAvailable.mockResolvedValue(true)
  const reopened = await open({ sealer })
  expect(await reopened.resolve(ref)).toMatchObject({ value: secret })
  const migrated = await readFile(path, 'utf8')
  expect(migrated).toContain('version: 1')
  expect(migrated).toContain('tzs-sealed:')
  expect(migrated).not.toContain(secret)
})

it('migrates an external edit before publishing the updated watcher snapshot', async () => {
  const sealer = mockSealer()
  const store = await open({ sealer, watch: true, debounceMs: 20 })
  await store.set(ref, 'original-token')
  await writeFile(path, `version: 1\nrefs:\n  S24_TOKEN: ${secret}\n`, { mode: 0o600 })
  await expect.poll(() => store.resolve(ref), { timeout: 5_000 }).toMatchObject({ value: secret })
  const migrated = await readFile(path, 'utf8')
  expect(migrated).toContain('tzs-sealed:')
  expect(migrated).not.toContain(secret)
})

it('rejects strict writes and allows a configured warn-plaintext fallback', async () => {
  const sealer = mockSealer()
  sealer.isAvailable.mockRejectedValue(new Error(secret, { cause: secret }))
  const strict = await open({ sealer })
  const failure = await strict.set(ref, secret).catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'OS_SEAL_UNAVAILABLE' })
  expect(inspect(failure, { showHidden: true, depth: null })).not.toContain(secret)
  await expect(strict.modifyRecord(key, async () => apiKey)).rejects.toHaveProperty('code', 'OS_SEAL_UNAVAILABLE')
  await expect(readFile(path)).rejects.toHaveProperty('code', 'ENOENT')
  const warn = await open({ sealer, sealPolicyMode: 'warn-plaintext' })
  await warn.set(ref, secret)
  expect(await readFile(path, 'utf8')).toContain(secret)
})

it('fails closed on malformed and unreadable ciphertext without leaking parser or backend errors', async () => {
  const sealer = mockSealer()
  const store = await open({ sealer })
  await store.set(ref, secret)
  const sealed = await readFile(path, 'utf8')
  const malformed = Buffer.from(secret).toString('base64')
  for (const [text, backend, code] of [
    [sealed.replace(/tzs-sealed:[^\s]+/, `tzs-sealed:${malformed}`), sealer, 'OS_SEAL_DECRYPT_FAILED'],
    [sealed, mockSealer(), 'OS_SEAL_DECRYPT_FAILED'],
    [sealed, undefined, 'OS_SEAL_UNAVAILABLE'],
  ] as const) {
    await writeFile(path, text, { mode: 0o600 })
    const provider = new LocalCredentialProvider(makeContext(), { path, watch: false, ...(backend ? { sealer: backend } : {}) })
    const boot = provider[Service.init]()
    await boot.next()
    const failure = await boot.next().catch((error: unknown) => error)
    expect(failure).toMatchObject({ code })
    expect(inspect(failure, { showHidden: true, depth: null })).not.toContain(secret)
    expect(failure).not.toHaveProperty('cause')
    expect(await readFile(path, 'utf8')).toBe(text)
  }
})
