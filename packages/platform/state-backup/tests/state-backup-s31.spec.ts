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
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../src/hash.ts'
import { createStateBackup, restoreStateBackup, StateBackupError, StateSealUnavailableError } from '../src/index.ts'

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

/**
 * Write `llm/.credentials.yaml` the way `LocalCredentialProvider` does: a `version: 1` document
 * whose `refs` and `records` values are `tzs-sealed:<base64 envelope>` scalars.
 */
async function writeCredentialsDocument(
  stateDir: string,
  refs: Record<string, string>,
  records: Record<string, string>,
  backend: OsSealBackend,
): Promise<string> {
  const scalar = async (plaintext: string): Promise<string> => {
    const envelope = await backend.seal(plaintext)
    return `tzs-sealed:${Buffer.from(envelope, 'utf8').toString('base64')}`
  }
  const lines = ['version: 1', 'refs:']
  for (const [name, value] of Object.entries(refs)) lines.push(`  ${name}: ${await scalar(value)}`)
  lines.push('records:')
  for (const [name, value] of Object.entries(records)) lines.push(`  ${name}: ${await scalar(value)}`)
  const path = join(stateDir, 'llm', '.credentials.yaml')
  await mkdir(join(stateDir, 'llm'), { recursive: true })
  await writeFile(path, `${lines.join('\n')}\n`)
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


  it('refuses a writer that starts after preflight without replaying obsolete target bytes', async () => {
    const root = await scratchDir('recheck')
    const source = join(root, 'source')
    const target = join(root, 'target')
    const database = join(target, 'orchestrator.sqlite')
    await seedOrchestrator(source, 11, 3)
    await seedOrchestrator(target, 11, 1)
    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })

    const writer = new DatabaseSync(database)
    let locked = false
    try {
      const restore = restoreStateBackup(archive, {
        targetStateDir: target,
        passphrase: PASSPHRASE,
        faults: {
          beforeRecheck: () => {
            writer.exec("INSERT INTO notes (body) VALUES ('committed after preflight'); BEGIN IMMEDIATE")
            locked = true
          },
        },
      })
      await expect(restore).rejects.toMatchObject({ code: V03_ERROR_CODES.E29, message: expect.stringContaining('in use') })
      expect(locked).toBe(true)
      writer.exec('ROLLBACK')
    } finally {
      writer.close()
    }

    const reopened = new DatabaseSync(database, { readOnly: true })
    try {
      expect(reopened.prepare('SELECT body FROM notes ORDER BY id').all())
        .toEqual([{ body: 'note-0' }, { body: 'committed after preflight' }])
    } finally {
      reopened.close()
    }
    expect((await readdir(target)).filter(name => name.startsWith('restore-'))).toEqual([])
  })

  it.each([
    ['DELETE', 11], ['DELETE', 12], ['WAL', 11], ['WAL', 12],
  ] as const)('does not overwrite a %s commit made during preflight (target schema %i)', async (mode, schema) => {
    const root = await scratchDir('preflight-commit')
    const source = join(root, 'source')
    const target = join(root, 'target')
    const database = join(target, 'orchestrator.sqlite')
    await seedOrchestrator(source, 11, 3)
    await seedOrchestrator(target, schema, 1)
    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })
    const writer = new DatabaseSync(database)
    try {
      writer.exec('PRAGMA journal_mode=' + mode)
    } finally {
      writer.close()
    }

    const script = `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])
      db.exec("INSERT INTO notes (body) VALUES ('committed while preflighting')")
      // Leave the WAL uncheckpointed as an independent writer can on exit.
      process.exit(0)
    `
    let committed: Record<string, string> | undefined
    await expect(restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      faults: {
        beforeTargetProbe: async () => {
          execFileSync(process.execPath, ['-e', script, database])
          committed = Object.fromEntries(
            Object.entries(await digestTree(target)).filter(([name]) => name.startsWith('orchestrator.sqlite')),
          )
        },
      },
    })).rejects.toMatchObject({ code: V03_ERROR_CODES.E29 })
    expect(committed).toBeDefined()
    expect(await digestTree(target)).toEqual(committed)

    const reopened = new DatabaseSync(database)
    try {
      expect(reopened.prepare('SELECT body FROM notes ORDER BY id').all())
        .toEqual([{ body: 'note-0' }, { body: 'committed while preflighting' }])
    } finally {
      reopened.close()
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

  it.each(['DELETE', 'WAL'])('rolls back the %s database and sidecars after a partial swap', async mode => {
    const root = await scratchDir('swap')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 4)
    await writeFile(join(source, 'config.json'), JSON.stringify({ workspace: '/old/workspace' }))

    const archive = join(root, 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archive, passphrase: PASSPHRASE })


    await mkdir(target, { recursive: true })
    // Leave actual crash sidecars: an open DELETE journal or committed WAL and its index.
    const script = `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])
      db.exec('PRAGMA journal_mode=' + process.argv[2] + '; PRAGMA wal_autocheckpoint=0')
      db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES ('store.schema', '11')")
      db.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('target')")
      if (process.argv[2] === 'DELETE') db.exec("BEGIN IMMEDIATE; UPDATE notes SET body = 'not committed'")
      process.exit(0)
    `
    execFileSync(process.execPath, ['-e', script, join(target, 'orchestrator.sqlite'), mode], { windowsHide: true })
    await writeFile(join(target, 'config.json'), JSON.stringify({ workspace: '/target' }))
    const before = await digestTree(target)
    let sawReplacement = false
    const sidecars = mode === 'DELETE' ? ['-journal'] : ['-wal', '-shm']
    for (const suffix of sidecars) expect(before['orchestrator.sqlite' + suffix]).toBeDefined()

    const error = await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: fakeBackend('TARGET'),
      faults: {
        beforePlace: async (relativePath) => {
          if (relativePath !== 'config.json') return
          const installed = sha256Hex(await readFile(join(target, 'orchestrator.sqlite')))
          sawReplacement = installed !== before['orchestrator.sqlite']?.split(':')[0]
          throw new Error('EACCES: permission denied, rename')
        },
      },
    }).catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(StateBackupError)
    expect((error as StateBackupError).message).toContain('rolled back')
    expect(sawReplacement).toBe(true)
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

describe('an explicitly named credential file is checked before anything is written', () => {
  it('refuses a credentials path outside the state directory even with no seal backend', async () => {
    const root = await scratchDir('named-outside')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)

    const archive = join(root, 'state.tzs-backup')
    await expect(
      createStateBackup({
        stateDir: source,
        outputPath: archive,
        passphrase: PASSPHRASE,
        credentialsFileName: '../missing-credential.json',
      }),
    ).rejects.toThrow(/unsafe/)
    // The refusal happens before the archive is opened, so no output exists at all.
    await expect(stat(archive)).rejects.toThrow(/ENOENT/)
  })

  it('refuses a named credentials file that is not in the state directory', async () => {
    const root = await scratchDir('named-absent')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)

    const archive = join(root, 'state.tzs-backup')
    const error = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      credentialsFileName: 'pinned/store.json',
    }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(StateBackupError)
    expect((error as StateBackupError).code).toBe(V03_ERROR_CODES.E29)
    expect((error as Error).message).toContain('is not in the state directory')
    await expect(stat(archive)).rejects.toThrow(/ENOENT/)
  })

  it('leaves an existing output file untouched when a named credentials path is refused', async () => {
    const root = await scratchDir('named-existing')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)

    const archive = join(root, 'state.tzs-backup')
    await writeFile(archive, 'previous archive contents')
    await expect(
      createStateBackup({
        stateDir: source,
        outputPath: archive,
        passphrase: PASSPHRASE,
        credentialsFileName: '../missing-credential.json',
      }),
    ).rejects.toThrow(/unsafe/)
    expect(await readFile(archive, 'utf8')).toBe('previous archive contents')
  })

  it('refuses a named credentials file that is a symbolic link', async () => {
    const root = await scratchDir('named-link')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)
    if (process.platform === 'win32') return // symlink creation needs a privilege the CI user lacks

    const outside = join(root, 'outside.json')
    await writeFile(outside, '{}')
    await symlink(outside, join(source, 'linked-credentials.json'))

    await expect(
      createStateBackup({
        stateDir: source,
        outputPath: join(root, 'state.tzs-backup'),
        passphrase: PASSPHRASE,
        credentialsFileName: 'linked-credentials.json',
      }),
    ).rejects.toThrow(/symbolic link/)
  })

  it('reports that a valid named credentials file was left out when no seal backend exists', async () => {
    const root = await scratchDir('named-no-backend')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)
    await writeFile(join(source, 'pinned.json'), JSON.stringify({ api: { format: 'tzs-os-sealed/v1' } }))

    const archive = join(root, 'state.tzs-backup')
    const error = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      credentialsFileName: 'pinned.json',
    }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(StateSealUnavailableError)
    expect((error as StateSealUnavailableError).code).toBe(V03_ERROR_CODES.E18)
    expect((error as Error).message).toContain('no OS seal backend')
    await expect(stat(archive)).rejects.toThrow(/ENOENT/)
  })

  it('still backs up state when no credentials file is named and no backend exists', async () => {
    const root = await scratchDir('unnamed-no-backend')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)

    // The default inventory is best-effort: without a backend nothing can be unsealed, and the
    // archive still has to be produced for the rest of the state.
    const result = await createStateBackup({
      stateDir: source,
      outputPath: join(root, 'state.tzs-backup'),
      passphrase: PASSPHRASE,
    })
    expect(result.sealedCredentialCount).toBe(0)
  })
})

describe('the default export carries the desktop credentials document', () => {
  it('backing up and restoring llm/.credentials.yaml re-seals every ref and record', async () => {
    const root = await scratchDir('yaml-document')
    const source = join(root, 'source')
    const target = join(root, 'target')
    await seedOrchestrator(source, 11, 1)

    const sourceBackend = fakeBackend('MACHINE-A')
    await writeCredentialsDocument(
      source,
      { OPENAI_API_KEY: 'sk-s31-yaml-ref' },
      { 'desktop/s31': JSON.stringify({ kind: 'api-key', key: 'sk-s31-yaml-record' }) },
      sourceBackend,
    )
    await writeVaultRecord(source, 'acct-both', { apiKey: 'sk-s31-vault-second' }, sourceBackend)

    const archive = join(root, 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      sourceSealBackend: sourceBackend,
    })
    // One ref, one record and one vault account.
    expect(result.sealedCredentialCount).toBe(3)
    const container = await readFile(archive)
    expect(container.includes(Buffer.from('sk-s31-yaml-ref', 'utf8'))).toBe(false)
    expect(container.includes(Buffer.from('sk-s31-yaml-record', 'utf8'))).toBe(false)
    // The document itself is carried, not listed as a state file.
    expect(result.manifest.files.map((file) => file.path)).not.toContain('llm/.credentials.yaml')

    const targetBackend = fakeBackend('MACHINE-B', 'electron-safe-storage')
    await restoreStateBackup(archive, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: targetBackend,
    })

    const restored = await readFile(join(target, 'llm', '.credentials.yaml'), 'utf8')
    expect(restored.startsWith('version: 1\nrefs:\n')).toBe(true)
    expect(restored).toContain('  OPENAI_API_KEY: tzs-sealed:')
    expect(restored).toContain('  desktop/s31: tzs-sealed:')
    const scalars = restored
      .split('\n')
      .filter((line) => line.includes('tzs-sealed:'))
      .map((line) => line.slice(line.indexOf('tzs-sealed:')))
    expect(scalars).toHaveLength(2)
    const plaintexts = await Promise.all(
      scalars.map(async (scalar) => {
        const envelope = Buffer.from(scalar.slice('tzs-sealed:'.length), 'base64').toString('utf8')
        return targetBackend.unseal(envelope)
      }),
    )
    expect(plaintexts).toStrictEqual([
      'sk-s31-yaml-ref',
      JSON.stringify({ kind: 'api-key', key: 'sk-s31-yaml-record' }),
    ])
    // The source machine cannot read the re-sealed scalars.
    for (const scalar of scalars) {
      const envelope = Buffer.from(scalar.slice('tzs-sealed:'.length), 'base64').toString('utf8')
      await expect(sourceBackend.unseal(envelope)).rejects.toThrow(/another machine/)
    }
  })

  it('fails loudly when the document is present but a scalar cannot be unsealed', async () => {
    const root = await scratchDir('yaml-foreign')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)

    const foreign = fakeBackend('MACHINE-Z')
    await writeCredentialsDocument(source, { OPENAI_API_KEY: 'sk-s31-yaml-foreign' }, {}, foreign)

    const archive = join(root, 'state.tzs-backup')
    const error = await createStateBackup({
      stateDir: source,
      outputPath: archive,
      passphrase: PASSPHRASE,
      sourceSealBackend: fakeBackend('MACHINE-A'),
    }).catch((thrown: unknown) => thrown)
    // No silent omission: the archive is not written at all.
    expect((error as Error).message).toContain('could not be unsealed')
    await expect(stat(archive)).rejects.toThrow(/ENOENT/)
  })

  it('fails loudly when the document is not the layout this build can carry', async () => {
    const root = await scratchDir('yaml-broken')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)
    await mkdir(join(source, 'llm'), { recursive: true })

    const backup = (): Promise<unknown> =>
      createStateBackup({
        stateDir: source,
        outputPath: join(root, 'state.tzs-backup'),
        passphrase: PASSPHRASE,
        sourceSealBackend: fakeBackend('MACHINE-A'),
      }).catch((thrown: unknown) => thrown)

    // The pre-release flat layout: no `version` key, credentials at the top level.
    await writeFile(join(source, 'llm', '.credentials.yaml'), 'OPENAI_API_KEY: sk-s31-flat-layout\n')
    expect(((await backup()) as Error).message).toContain('unsupported top-level key')

    // A document that declares a version this build does not write.
    await writeFile(join(source, 'llm', '.credentials.yaml'), 'version: 2\nrefs:\n  OPENAI_API_KEY: tzs-sealed:AA==\n')
    expect(((await backup()) as Error).message).toContain('no supported version')

    await expect(stat(join(root, 'state.tzs-backup'))).rejects.toThrow(/ENOENT/)
  })

  it('carries a credentials document named by --credentials-file on its own', async () => {
    const root = await scratchDir('yaml-named')
    const source = join(root, 'source')
    await seedOrchestrator(source, 11, 1)

    const sourceBackend = fakeBackend('MACHINE-A')
    await writeCredentialsDocument(source, { OPENAI_API_KEY: 'sk-s31-yaml-named' }, {}, sourceBackend)
    await writeVaultRecord(source, 'acct-excluded', { apiKey: 'sk-s31-vault-excluded' }, sourceBackend)

    const result = await createStateBackup({
      stateDir: source,
      outputPath: join(root, 'state.tzs-backup'),
      passphrase: PASSPHRASE,
      sourceSealBackend: sourceBackend,
      credentialsFileName: 'llm/.credentials.yaml',
    })
    // Naming the document narrows the export to it; the vault account stays out.
    expect(result.sealedCredentialCount).toBe(1)
  })
})
