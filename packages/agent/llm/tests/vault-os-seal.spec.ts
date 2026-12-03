// reuse-exempt: Covers the vault's S24 migration, downgrade policy, and portable backup paths.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OsSealBackend, SealedCredentialEnvelope } from '@tzs/contracts'
import { CredentialVault } from '../src/vault.ts'

const secret = 's24-vault-credential-密钥'
const account = { accountId: 'example', provider: 'openai', data: { apiKey: secret, settings: { org: 'dev' } } }
const timestamp = '2026-12-03T00:00:00.000Z'
let baseDir: string
let path: string

beforeEach(async () => {
  baseDir = await mkdtemp(join(tmpdir(), 'tzs-vault-os-seal-'))
  path = join(baseDir, 'example.json')
})

afterEach(async () => {
  await rm(baseDir, { recursive: true, force: true })
})

function sealer(keyScope: string, kind: SealedCredentialEnvelope['backend'] = 'win32-dpapi') {
  const key = randomBytes(32)
  return {
    kind,
    isAvailable: vi.fn(async () => true),
    seal: vi.fn(async (value: string) => {
      const iv = randomBytes(12)
      const encrypt = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([encrypt.update(value, 'utf8'), encrypt.final()])
      const payloadBase64 = Buffer.concat([iv, encrypt.getAuthTag(), ciphertext]).toString('base64')
      return JSON.stringify({ format: 'tzs-os-sealed/v1', backend: kind, keyScope, payloadBase64, sealedAt: timestamp })
    }),
    unseal: vi.fn(async (json: string) => {
      const envelope: SealedCredentialEnvelope = JSON.parse(json)
      const bytes = Buffer.from(envelope.payloadBase64, 'base64')
      const decrypt = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decrypt.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]).toString('utf8')
    }),
  } satisfies OsSealBackend
}

async function expectSafeError(promise: Promise<unknown>, code: string) {
  const error = await promise.catch((failure: unknown) => failure)
  expect(error).toMatchObject({ code })
  expect(inspect(error, { showHidden: true, depth: null })).not.toContain(secret)
  expect(error).not.toHaveProperty('cause')
}

it('seals the entire data field and unseals it after reopening', async () => {
  const backend = sealer('machine-a')
  const vault = new CredentialVault({ baseDir, sealer: backend })
  await expect(vault.save(account)).resolves.toMatchObject(account)
  const text = await readFile(path, 'utf8')
  expect(text).not.toContain(secret)
  expect(text).not.toContain('settings')
  expect(JSON.parse(text)).toMatchObject({
    accountId: account.accountId,
    data: { format: 'tzs-os-sealed/v1', backend: backend.kind, keyScope: 'machine-a' },
  })
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
  const reopened = new CredentialVault({ baseDir, sealer: backend })
  await expect(reopened.get(account.accountId)).resolves.toMatchObject(account)
  await expect(reopened.diagnose()).resolves.not.toHaveProperty('accounts.0.data.apiKey', secret)
  await expectSafeError(new CredentialVault({ baseDir }).get(account.accountId), 'OS_SEAL_UNAVAILABLE')
  await expectSafeError(new CredentialVault({ baseDir }).save(account), 'OS_SEAL_UNAVAILABLE')
  expect(await readFile(path, 'utf8')).toBe(text)
})

it('migrates a legacy record once and preserves timestamps and same-named business fields', async () => {
  const legacy = new CredentialVault({ baseDir, now: () => Date.parse(timestamp) })
  const data = { ...account.data, format: 'business-v1', backend: 'vendor', payloadBase64: 'metadata', keyScope: 'app', sealedAt: 'pending' }
  const original = await legacy.save({ ...account, data })
  expect(await readFile(path, 'utf8')).toContain(secret)
  const backend = sealer('machine-a')
  const vault = new CredentialVault({ baseDir, sealer: backend })
  await expect(Promise.all([vault.get(account.accountId), vault.get(account.accountId)])).resolves.toEqual([original, original])
  const text = await readFile(path, 'utf8')
  expect(text).toContain('tzs-os-sealed/v1')
  expect(text).not.toContain(secret)
  expect(backend.seal).toHaveBeenCalledTimes(1)
  await expect(vault.get(account.accountId)).resolves.toEqual(original)
  expect(await readFile(path, 'utf8')).toBe(text)
})

it('rereads after acquiring the migration lock so a concurrent rotation wins', async () => {
  await new CredentialVault({ baseDir }).save(account)
  const backend = sealer('machine-a')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<boolean>()
  backend.isAvailable.mockImplementationOnce(() => {
    entered.resolve()
    return release.promise
  })
  const vault = new CredentialVault({ baseDir, sealer: backend })
  const reading = vault.get(account.accountId)
  await entered.promise
  const rotated = await vault.save({ ...account, data: { apiKey: 'rotated-key' } })
  release.resolve(true)
  await expect(reading).resolves.toEqual(rotated)
  expect(backend.seal).toHaveBeenCalledTimes(1)
})

it('refuses strict writes and surfaces a warning only for explicit fallback', async () => {
  const backend = sealer('machine-a')
  backend.isAvailable.mockResolvedValue(false)
  const strict = new CredentialVault({ baseDir, sealer: backend })
  await expectSafeError(strict.save(account), 'OS_SEAL_UNAVAILABLE')
  await expect(readFile(path)).rejects.toHaveProperty('code', 'ENOENT')
  await strict.delete(account.accountId)
  await expectSafeError(strict.save(account, { allowResurrect: true }), 'OS_SEAL_UNAVAILABLE')
  await expect(strict.isDismissed(account.accountId)).resolves.toBe(true)

  const onSealWarning = vi.fn()
  const warn = new CredentialVault({ baseDir, sealer: backend, sealPolicyMode: 'warn-plaintext', onSealWarning })
  await warn.save(account, { allowResurrect: true })
  expect(onSealWarning.mock.calls).toEqual([['OS_SEAL_UNAVAILABLE']])
  expect(await readFile(path, 'utf8')).toContain(secret)
  backend.isAvailable.mockResolvedValue(true)
  backend.seal.mockRejectedValueOnce(new Error(secret, { cause: secret }))
  await expectSafeError(warn.save(account), 'OS_SEAL_UNAVAILABLE')
  expect(onSealWarning).toHaveBeenCalledTimes(1)
})

it('rejects tampering and removes causes from failed decrypts', async () => {
  const backend = sealer('machine-a')
  const vault = new CredentialVault({ baseDir, sealer: backend })
  await vault.save(account)
  const original = JSON.parse(await readFile(path, 'utf8'))
  for (const change of [{ payloadBase64: 'not valid' }, { payloadBase64: 'YQ==' }, { format: 'unknown' }]) {
    await writeFile(path, JSON.stringify({ ...original, data: { ...original.data, ...change } }), { mode: 0o600 })
    await expectSafeError(vault.get(account.accountId), 'OS_SEAL_DECRYPT_FAILED')
  }
  await writeFile(path, JSON.stringify(original), { mode: 0o600 })
  backend.unseal.mockResolvedValueOnce(secret)
  await expectSafeError(vault.get(account.accountId), 'OS_SEAL_DECRYPT_FAILED')
  backend.unseal.mockRejectedValueOnce(new Error(secret, { cause: secret }))
  await expectSafeError(vault.get(account.accountId), 'OS_SEAL_DECRYPT_FAILED')
})

it('exports a passphrase backup that reseals for a second machine', async () => {
  const a = new CredentialVault({ baseDir, sealer: sealer('machine-a') })
  await a.save(account)
  await expect(a.exportBackupJson()).rejects.toHaveProperty('code', 'INVALID_BACKUP_PAYLOAD')
  const backup = await a.exportEncryptedBackup('portable-passphrase')
  expect(JSON.stringify(backup)).not.toContain(secret)
  const destination = join(baseDir, 'other-machine')
  await mkdir(destination)
  const b = new CredentialVault({ baseDir: destination, sealer: sealer('machine-b', 'electron-safe-storage') })
  await expect(b.importEncryptedBackup(backup, 'portable-passphrase')).resolves.toMatchObject({ imported: ['example'] })
  await expect(b.get(account.accountId)).resolves.toMatchObject(account)
  const local = await readFile(join(destination, 'example.json'), 'utf8')
  expect(local).not.toContain(secret)
  expect(JSON.parse(local).data).toMatchObject({ backend: 'electron-safe-storage', keyScope: 'machine-b' })
  expect(JSON.parse(local).data.payloadBase64).not.toBe(JSON.parse(await readFile(path, 'utf8')).data.payloadBase64)
})
