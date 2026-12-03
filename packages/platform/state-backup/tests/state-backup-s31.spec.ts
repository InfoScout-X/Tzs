/**
 * What these tests defend — the three gaps S31 acceptance found in PR #34:
 *
 * 1. The pre-restore busy probe must not rewrite the target. Opening a database read-write and
 *    taking `BEGIN EXCLUSIVE` makes SQLite checkpoint on the way out, so the old probe deleted
 *    `-wal` and rewrote the main file before any safety copy existed. Every check here compares
 *    presence and SHA-256 of the main database and its sidecars across the failed restore.
 * 2. A database can declare its schema somewhere other than `PRAGMA user_version`:
 *    `orchestrator.sqlite` keeps it in the `kv` table, so the guard used to compare 0 with 0 and
 *    never fire. Versions are now read from the real source, and an archive that recorded a
 *    legacy 0 is trusted only after its staged copy passed the integrity check.
 * 3. A desktop Host seals credentials with `CredentialVault`, which writes one record per file
 *    under `llm/our-free-model/vault`. Backing up only `credentials.json` carried nothing, so
 *    the default export has to find the vault and re-seal each record on the way back.
 */

import type { OsSealBackend, SealedCredentialEnvelope } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../src/hash.ts'
import { createStateBackup, restoreStateBackup, StateBackupError } from '../src/index.ts'

const PASSPHRASE = 's31 fix passphrase'
const scratch: string[] = []

async function scratchDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `tzs-s31-${label}-`))
  scratch.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Presence and digest of every file, so a vanished `-wal` shows up as a missing key. */
async function digestTree(dir: string): Promise<Record<string, string>> {
  const digests: Record<string, string> = {}
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const path = join(dir, name)
    const info = await stat(path)
    if (!info.isFile()) continue
    digests[name.replaceAll('\\', '/')] = `${sha256Hex(await readFile(path))}:${info.size}`
  }
  return digests
}

/**
 * Size and timestamp of every file, for the one comparison that cannot hash: Windows makes
 * SQLite's byte-range lock mandatory, so a database another process holds open cannot be read
 * at all. Everything else asserts the stronger digest.
 */
async function statTree(dir: string): Promise<Record<string, string>> {
  const stats: Record<string, string> = {}
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const path = join(dir, name)
    const info = await stat(path)
    if (!info.isFile()) continue
    stats[name.replaceAll('\\', '/')] = `${info.size}:${info.mtimeMs}`
  }
  return stats
}

/** A state directory whose orchestrator declares its schema the way `Store` does: in `kv`. */
async function seedOrchestrator(dir: string, schema: number, extraRows: number): Promise<void> {
  await mkdir(dir, { recursive: true })
  const writer = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    writer.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    writer.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
    writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('store.schema', JSON.stringify(schema))
    const insert = writer.prepare('INSERT INTO notes (body) VALUES (?)')
    for (let index = 0; index < extraRows; index += 1) insert.run(`note-${index}`)
  } finally {
    writer.close()
  }
}

/**
 * Write a synchronous stand-in for the DPAPI seal.
 *
 * The `kind` is what `CredentialVault` compares against a record's envelope backend, so it has to
 * be a real backend name rather than an arbitrary label.
 */
function fakeBackend(scope: string, kind: SealedCredentialEnvelope['backend'] = 'win32-dpapi'): OsSealBackend {
  const separator = '\u0000'
  return {
    kind,
    isAvailable: async () => true,
    seal: async (plaintextUtf8) => {
      const envelope: SealedCredentialEnvelope = {
        format: 'tzs-os-sealed/v1',
        backend: kind,
        keyScope: scope,
        payloadBase64: Buffer.from(`${scope}${separator}${plaintextUtf8}`, 'utf8').toString('base64'),
        sealedAt: '2026-01-01T00:00:00.000Z',
      }
      return JSON.stringify(envelope)
    },
    unseal: async (envelopeJson) => {
      const envelope: unknown = JSON.parse(envelopeJson)
      if (typeof envelope !== 'object' || envelope === null) throw new Error('malformed envelope')
      const record = envelope as Record<string, unknown>
      if (record.keyScope !== scope) throw new Error('sealed for another machine')
      if (typeof record.payloadBase64 !== 'string') throw new Error('malformed envelope')
      const plaintext = Buffer.from(record.payloadBase64, 'base64').toString('utf8')
      const prefix = `${scope}${separator}`
      if (!plaintext.startsWith(prefix)) throw new Error('payload is not readable here')
      return plaintext.slice(prefix.length)
    },
  }
}

/**
 * Write one `CredentialVault` account record the way `writeAccount` does: a whole record whose
 * `data` field is the sealed envelope.
 */
async function writeVaultRecord(
  stateDir: string,
  accountId: string,
  secret: Record<string, unknown>,
  backend: OsSealBackend,
): Promise<string> {
  const envelope = JSON.parse(await backend.seal(JSON.stringify(secret))) as SealedCredentialEnvelope
  const record = {
    schemaVersion: 1,
    accountId,
    provider: 'openai-compatible',
    label: 'S31 fixture',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    data: envelope,
  }
  const dir = join(stateDir, 'llm', 'our-free-model', 'vault')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${accountId}.json`)
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`)
  return path
}

describe('restore keeps the target untouched when it gives up', () => {
  it('leaves the main database and its sidecars byte-identical when the preflight refuses', async () => {
    const root = await scratchDir('preflight')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 3)

    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    // A busy target: another writer holds the write lock for the whole restore.
    await mkdir(target, { recursive: true })
    const writer = new DatabaseSync(join(target, 'orchestrator.sqlite'))
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
      writer.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('store.schema', '11')
      writer.exec('BEGIN IMMEDIATE')
      const before = await statTree(target)
      const error = await restoreStateBackup(archive, {
        targetStateDir: target,
        passphrase: PASSPHRASE,
        targetSealBackend: fakeBackend('TARGET'),
      }).catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(StateBackupError)
      expect((error as StateBackupError).code).toBe(V03_ERROR_CODES.E29)
      expect((error as StateBackupError).message).toContain('in use by another process')
      writer.exec('ROLLBACK')

      // The whole point: the probe did not checkpoint the writer's database on its way out.
      // Size and mtime, because a held database cannot be read to hash it.
      expect(await statTree(target)).toEqual(before)
      expect(await readdir(target)).not.toContain('restore-new-')
      expect(await readdir(target)).not.toContain('restore-before-')
    } finally {
      writer.close()
    }
  })

  it('leaves an idle target that still has a -wal byte-identical, sidecar included', async () => {
    // The leftover state after a crash or a killed Host: a main file with an unmerged `-wal`
    // beside it and no live connection. Probing it takes a write lock, and closing the last
    // write-locking connection is what makes SQLite merge the log: the preflight used to delete
    // `-wal` and rewrite the main file before any safety copy existed.
    const root = await scratchDir('probe')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 2)
    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    await mkdir(target, { recursive: true })
    const database = join(target, 'orchestrator.sqlite')
    const writer = new DatabaseSync(database)
    let leftoverWal: Buffer
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
      writer.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
      writer.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
      writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('store.schema', '11')
      writer.prepare('INSERT INTO notes (body) VALUES (?)').run('only-in-wal')
      leftoverWal = await readFile(`${database}-wal`)
    } finally {
      writer.close()
    }
    await writeFile(`${database}-wal`, leftoverWal)
    await writeFile(join(target, 'config.json'), JSON.stringify({ workspace: '/target' }))

    const before = await digestTree(target)
    expect(before['orchestrator.sqlite-wal']).toBeDefined()

    // Fail before the database lands, so the run has to put the original back.
    const error = await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
      faults: {
        beforePlace: (relativePath) => {
          if (relativePath === 'orchestrator.sqlite') throw new Error('EACCES: permission denied, rename')
        },
      },
    }).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(StateBackupError)
    expect((error as StateBackupError).message).toContain('rolled back')
    expect(await digestTree(target)).toEqual(before)
  })

  it('rolls back to byte-identical originals when a file fails after part of the swap landed', async () => {
    const root = await scratchDir('swap')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 4)
    await writeFile(join(source, 'config.json'), JSON.stringify({ workspace: '/old/workspace' }))

    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    // A target that already has state, sidecars included, so a rollback has something to restore.
    await seedOrchestrator(target, 11, 1)
    await writeFile(join(target, 'config.json'), JSON.stringify({ workspace: '/target' }))
    const before = await digestTree(target)

    const error = await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
      faults: {
        beforePlace: (relativePath) => {
          // Let the database land, then fail on the next file: a partially applied swap.
          if (relativePath === 'config.json') throw new Error('EACCES: permission denied, rename')
        },
      },
    }).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(StateBackupError)
    expect((error as StateBackupError).message).toContain('rolled back')
    expect(await digestTree(target)).toEqual(before)
    expect(await readdir(target)).not.toContain('restore-new-')
    expect(await readdir(target)).not.toContain('restore-before-')
  })

  it('refuses a wrong passphrase and a tampered container without touching the target', async () => {
    const root = await scratchDir('fail-closed')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 2)
    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })
    await seedOrchestrator(target, 11, 1)
    const before = await digestTree(target)

    const wrongPassphrase = await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: 'not the passphrase',
      targetSealBackend: fakeBackend('TARGET'),
    }).catch((thrown: unknown) => thrown)
    expect((wrongPassphrase as StateBackupError).code).toBe(V03_ERROR_CODES.E29)
    expect((wrongPassphrase as Error).message).toContain('cannot be opened')

    const bytes = await readFile(archive)
    const last = bytes.length - 1
    bytes.writeUInt8((bytes[last] ?? 0) ^ 0xff, last)
    const tampered = join(root, 'tampered.tzs-backup')
    await writeFile(tampered, bytes)
    const corrupted = await restoreStateBackup(tampered, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
    }).catch((thrown: unknown) => thrown)
    expect((corrupted as StateBackupError).code).toBe(V03_ERROR_CODES.E29)
    expect((corrupted as Error).message).toContain('cannot be opened')

    expect(await digestTree(target)).toEqual(before)
  })
})

describe('orchestrator schema travels from the kv table', () => {
  it('records the version the kv table declares, not the empty pragma', async () => {
    const root = await scratchDir('schema-record')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 2)

    const archive = join(root, 'state.tzs-backup')
    const result = await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    expect(result.manifest.schemaVersions['orchestrator.sqlite']).toBe(11)
  })

  it('restores an archive whose orchestrator version matches the kv table', async () => {
    const root = await scratchDir('schema-same')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 5)

    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    const result = await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
    })
    expect(result.restoredFiles).toContain('orchestrator.sqlite')
    const restored = new DatabaseSync(join(target, 'orchestrator.sqlite'), { readOnly: true })
    try {
      expect(restored.prepare('SELECT COUNT(*) AS n FROM notes').get()?.n).toBe(5)
      expect(restored.prepare('SELECT value FROM kv WHERE key = ?').get('store.schema')?.value).toBe('11')
    } finally {
      restored.close()
    }
  })

  it('refuses a target whose kv table is newer, and leaves it untouched', async () => {
    const root = await scratchDir('schema-newer')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 2)
    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    // Same pragma on both sides — only the kv table says this machine is ahead.
    await seedOrchestrator(target, 12, 1)
    const before = await digestTree(target)

    const error = await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
    }).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(StateBackupError)
    expect((error as Error).message).toContain('already runs 12')
    expect(await digestTree(target)).toEqual(before)
  })

  it('still restores a legacy archive that recorded the orchestrator version as 0', async () => {
    const root = await scratchDir('schema-legacy')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 3)

    const archive = join(root, 'state.tzs-backup')
    const result = await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    // Rewrite the manifest the way the old writer did: the pragma value, which is 0 here.
    const { unpackArchive, packArchive } = await import('../src/archive.ts')
    const { decryptContainer, encryptContainer } = await import('../src/crypto.ts')
    const payload = unpackArchive(decryptContainer(await readFile(archive), PASSPHRASE))
    const legacy = join(root, 'legacy.tzs-backup')
    await writeFile(
      legacy,
      encryptContainer(
        packArchive({
          ...payload,
          manifest: { ...result.manifest, schemaVersions: { ...result.manifest.schemaVersions, 'orchestrator.sqlite': 0 } },
        }),
        PASSPHRASE,
      ),
    )

    const restored = await restoreStateBackup(legacy, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
    })
    expect(restored.restoredFiles).toContain('orchestrator.sqlite')
  })
})

describe('the default export carries the desktop vault', () => {
  it('backs up and re-seals a CredentialVault record written under llm/our-free-model/vault', async () => {
    const root = await scratchDir('vault')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 2)

    const secret = { apiKey: 's31-vault-api-key', baseUrl: 'https://example.test/v1' }
    const sourceBackend = fakeBackend('MACHINE-A')
    await writeVaultRecord(source, 'acct-s31', secret, sourceBackend)

    const archive = join(root, 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      sourceSealBackend: sourceBackend,
    })

    // The record travelled, and no plaintext reached the container.
    expect(result.sealedCredentialCount).toBe(1)
    const container = await readFile(archive)
    expect(container.includes(Buffer.from(secret.apiKey, 'utf8'))).toBe(false)
    expect(container.includes(Buffer.from(sourceBackend.kind, 'utf8'))).toBe(false)

    const targetBackend = fakeBackend('MACHINE-B', 'electron-safe-storage')
    await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: targetBackend,
    })

    const restoredPath = join(target, 'llm', 'our-free-model', 'vault', 'acct-s31.json')
    const restored = JSON.parse(await readFile(restoredPath, 'utf8')) as Record<string, unknown>
    expect(restored['schemaVersion']).toBe(1)
    expect(restored['accountId']).toBe('acct-s31')
    expect(restored['provider']).toBe('openai-compatible')
    const envelope = restored['data'] as SealedCredentialEnvelope
    expect(envelope.format).toBe('tzs-os-sealed/v1')
    expect(envelope.backend).toBe('electron-safe-storage')
    // The receiving machine can read it back, and the source machine no longer can.
    expect(JSON.parse(await targetBackend.unseal(JSON.stringify(envelope)))).toEqual(secret)
    await expect(sourceBackend.unseal(JSON.stringify(envelope))).rejects.toThrow(/another machine/)
  })

  it('keeps reading an archive that only carries credentials.json', async () => {
    const root = await scratchDir('legacy-store')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 1)

    const sourceBackend = fakeBackend('MACHINE-A')
    const envelope = JSON.parse(await sourceBackend.seal(JSON.stringify({ token: 'legacy-token' }))) as SealedCredentialEnvelope
    await writeFile(join(source, 'credentials.json'), JSON.stringify({ api: envelope }, null, 2))

    const archive = join(root, 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      sourceSealBackend: sourceBackend,
    })
    expect(result.sealedCredentialCount).toBe(1)

    const targetBackend = fakeBackend('MACHINE-B', 'electron-safe-storage')
    await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: targetBackend,
    })

    const store = JSON.parse(await readFile(join(target, 'credentials.json'), 'utf8')) as Record<
      string,
      SealedCredentialEnvelope
    >
    expect(Object.keys(store)).toEqual(['api'])
    expect(store['api']?.backend).toBe('electron-safe-storage')
    expect(await targetBackend.unseal(JSON.stringify(store['api']))).toBe(JSON.stringify({ token: 'legacy-token' }))
  })

  it('carries every account in the vault, not just the first', async () => {
    const root = await scratchDir('vault-many')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 1)

    const sourceBackend = fakeBackend('MACHINE-A')
    await writeVaultRecord(source, 'acct-one', { apiKey: 'key-one' }, sourceBackend)
    await writeVaultRecord(source, 'acct-two', { apiKey: 'key-two' }, sourceBackend)
    // The dismissal ledger holds no secret and must not become a credential entry.
    await writeFile(
      join(source, 'llm', 'our-free-model', 'vault', '.dismissed.json'),
      JSON.stringify({ schemaVersion: 1, dismissed: {} }),
    )

    const archive = join(root, 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      sourceSealBackend: sourceBackend,
    })
    expect(result.sealedCredentialCount).toBe(2)

    const targetBackend = fakeBackend('MACHINE-B', 'electron-safe-storage')
    await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: targetBackend,
    })

    for (const [accountId, expected] of [
      ['acct-one', 'key-one'],
      ['acct-two', 'key-two'],
    ] as const) {
      const record = JSON.parse(
        await readFile(join(target, 'llm', 'our-free-model', 'vault', `${accountId}.json`), 'utf8'),
      ) as Record<string, unknown>
      const envelope = record['data'] as SealedCredentialEnvelope
      expect(JSON.parse(await targetBackend.unseal(JSON.stringify(envelope)))).toEqual({ apiKey: expected })
    }
  })
})
