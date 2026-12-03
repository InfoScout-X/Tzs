/**
 * What these tests defend:
 * Moving a state directory to another Windows user has three failure modes that the fixture
 * suite cannot see, because each only appears with the shapes the real Host writes.
 *
 * The idle probe opens every target database read-write before the swap. On a WAL database
 * that close checkpoints and drops `-wal`, so the restore's own pre-check rewrote bytes the
 * "untouched" guarantee is about. Copying the three files aside and probing the copy made it
 * worse, not better: a copy carries none of the live locks. The probe now renames a sidecar
 * aside and back, which touches no bytes at all and still sees a held handle.
 *
 * The orchestration store records its schema generation in `kv` under `store.schema` and never
 * sets `PRAGMA user_version`, so a manifest that read only the pragma recorded `0` for
 * `orchestrator.sqlite` and the restore's schema comparison became a no-op for the one
 * database the rule exists for.
 *
 * Credentials do not live in one flat `credentials.json`. The Host writes one sealed record
 * per account into `llm/our-free-model/vault/<accountId>.json`, with the envelope nested under
 * `data`, and keeps provider references as `tzs-sealed:` scalars inside `llm/.credentials.yaml`.
 * The archive carries a directory of records and a text store of scalars, and re-seals each in
 * place. An export on a machine with no sealer used to return before it even checked the path
 * flag, so a bad `--credentials` value passed on Linux and the real stores were skipped without
 * a word; both are refused or reported now.
 */

import type { OsSealBackend, SealedCredentialEnvelope, StateBackupManifest } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { packArchive, type ArchivedCredentialFile } from '../src/archive.ts'
import { encryptContainer } from '../src/crypto.ts'
import { sha256Hex } from '../src/hash.ts'
import { createStateBackup, restoreStateBackup, StateBackupError } from '../src/index.ts'
import { isDatabaseInUse, readDatabaseHealth, readSchemaVersion } from '../src/sqlite.ts'

const PASSPHRASE = 'correct horse battery staple'
const scratch: string[] = []

async function scratchDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `tzs-s31-${label}-`))
  scratch.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

/**
 * Digest of the database and any sidecars that exist.
 *
 * `-shm` is included even though it is a shared-memory index: a probe that rewrites it has
 * still changed a file the safety directory is supposed to hold unchanged.
 */
async function digestDatabase(path: string): Promise<Record<string, string>> {
  const digests: Record<string, string> = {}
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${path}${suffix}`
    try {
      digests[suffix === '' ? 'db' : suffix] = sha256Hex(await readFile(file))
    } catch {
      digests[suffix === '' ? 'db' : suffix] = 'absent'
    }
  }
  return digests
}

/** A stand-in OS seal: only the backend whose scope sealed a payload can read it back. */
function fakeBackend(kind: SealedCredentialEnvelope['backend'], scope: string): OsSealBackend {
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
      const parsed: unknown = JSON.parse(envelopeJson)
      if (typeof parsed !== 'object' || parsed === null) throw new Error('malformed envelope')
      const envelope = parsed as Record<string, unknown>
      const sealedScope = envelope.keyScope
      const payload = envelope.payloadBase64
      if (typeof sealedScope !== 'string' || typeof payload !== 'string') throw new Error('malformed envelope')
      if (sealedScope !== scope) throw new Error('sealed for another machine')
      const plaintext = Buffer.from(payload, 'base64').toString('utf8')
      const prefix = `${scope}${separator}`
      if (!plaintext.startsWith(prefix)) throw new Error('payload is not readable here')
      return plaintext.slice(prefix.length)
    },
  }
}

/**
 * A WAL database left on disk with uncheckpointed rows and no live handle.
 *
 * Closing a writer checkpoints and deletes `-wal`, so the only way to get a database at rest
 * in the state a crashed Host leaves is to copy the three files out while the writer is open.
 * @returns path of the copied database.
 */
async function seedWalAtRest(root: string, rows: number): Promise<string> {
  const live = join(await scratchDir('wal-live'), 'orchestrator.sqlite')
  const writer = new DatabaseSync(live)
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
  writer.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
  const insert = writer.prepare('INSERT INTO notes (body) VALUES (?)')
  for (let index = 0; index < rows; index += 1) insert.run(`note-${index}`)
  writer.close()
  // Reopen to write a fresh `-wal`, then copy before this connection checkpoints on close.
  const reopened = new DatabaseSync(live)
  reopened.exec('PRAGMA wal_autocheckpoint=0')
  reopened.exec('INSERT INTO notes (body) VALUES (?)')
  await mkdir(root, { recursive: true })
  const target = join(root, 'orchestrator.sqlite')
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      await copyFile(`${live}${suffix}`, `${target}${suffix}`)
    } catch {
      // A missing sidecar is not a copy error; `digestDatabase` records it as absent.
    }
  }
  reopened.close()
  return target
}

/** A WAL database whose rows are still only in `-wal`, plus the rest of a usable state dir. */
async function seedState(dir: string): Promise<DatabaseSync> {
  await mkdir(join(dir, 'sessions'), { recursive: true })
  const writer = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
  // The store's own convention: a `kv` table, no `user_version` at all.
  writer.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  writer.exec("INSERT INTO kv (key, value) VALUES ('store.schema', '11')")
  await writeFile(join(dir, 'config.json'), JSON.stringify({ stateDir: dir, note: 'keep' }))
  await writeFile(join(dir, 'sessions', 'conversation.jsonl'), '{"role":"user"}\n')
  return writer
}

/** One vault record, shaped the way `CredentialVault` writes it. */
async function writeVaultRecord(
  vaultDir: string,
  accountId: string,
  backend: OsSealBackend,
  secret: string,
): Promise<void> {
  await mkdir(vaultDir, { recursive: true })
  const sealed = await backend.seal(JSON.stringify({ apiKey: secret, provider: 'our-free-model' }))
  const record = {
    schemaVersion: 1,
    accountId,
    provider: 'our-free-model',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    data: JSON.parse(sealed) as unknown,
  }
  await writeFile(join(vaultDir, `${accountId}.json`), JSON.stringify(record, null, 2))
}

describe('S31 cross-machine restore', () => {
  it('probes a target database without disturbing its bytes or sidecars', async () => {
    const root = join(await scratchDir('probe'), 'state')
    const databasePath = await seedWalAtRest(root, 200)

    const before = await digestDatabase(databasePath)
    expect(before['-wal']).not.toBe('absent')

    expect(isDatabaseInUse(databasePath)).toBe(false)

    expect(await digestDatabase(databasePath)).toEqual(before)
    const database = new DatabaseSync(databasePath)
    try {
      const row = database.prepare('SELECT COUNT(*) AS n FROM notes').get()
      expect(row?.n).toBe(201)
    } finally {
      database.close()
    }
  })

  it('still refuses a target database another connection holds', async () => {
    const root = join(await scratchDir('busy'), 'state')
    await mkdir(root, { recursive: true })
    const databasePath = join(root, 'orchestrator.sqlite')
    const holder = new DatabaseSync(databasePath)
    holder.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    holder.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
    holder.exec('INSERT INTO notes (body) VALUES (?)')
    holder.exec('BEGIN EXCLUSIVE')
    try {
      expect(isDatabaseInUse(databasePath)).toBe(true)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
  })

  it('records the orchestration store schema from its kv table', async () => {
    const root = join(await scratchDir('schema'), 'state')
    await mkdir(root, { recursive: true })
    const databasePath = join(root, 'orchestrator.sqlite')
    const writer = new DatabaseSync(databasePath)
    writer.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    writer.exec("INSERT INTO kv (key, value) VALUES ('store.schema', '11')")
    writer.close()

    // The pragma is 0 for this database; only the kv row carries the generation.
    expect(await readSchemaVersion(databasePath)).toBe(11)
    expect(readDatabaseHealth(databasePath).schemaVersion).toBe(11)

    const source = await scratchDir('schema-source')
    const sourceWriter = await seedState(source)
    sourceWriter.close()
    const archivePath = join(await scratchDir('schema-archive'), 'state.tzs-backup')
    const result = await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
    expect(result.manifest.schemaVersions).toEqual({ 'orchestrator.sqlite': 11 })
  })

  it('refuses to restore an archive whose orchestration schema is older than the target', async () => {
    const source = await scratchDir('older-source')
    const sourceWriter = await seedState(source)
    sourceWriter.close()
    const archivePath = join(await scratchDir('older-archive'), 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })

    const target = await scratchDir('older-target')
    const targetWriter = new DatabaseSync(join(target, 'orchestrator.sqlite'))
    targetWriter.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    targetWriter.exec("INSERT INTO kv (key, value) VALUES ('store.schema', '12')")
    targetWriter.close()

    try {
      await restoreStateBackup(archivePath, { targetStateDir: target, passphrase: PASSPHRASE })
      throw new Error('expected the restore to refuse an older archive')
    } catch (error) {
      if (!(error instanceof StateBackupError)) throw error
      expect(error.code).toBe(V03_ERROR_CODES.E29)
      expect(error.message).toContain('already runs 12')
    }
  })

  it('refuses to judge a schema it cannot read instead of waving the archive through', async () => {
    // Reporting "no such database" here would let a stale archive past the version gate, which
    // is exactly the case a cross-user restore runs into when the probe's temp dir is not writable.
    const target = await scratchDir('unreadable-target')
    await writeFile(join(target, 'orchestrator.sqlite'), 'not a database\n')

    await expect(readSchemaVersion(join(target, 'orchestrator.sqlite'))).rejects.toThrow(StateBackupError)
  })

  it('carries a vault directory across machines and re-seals every record', async () => {
    const source = join(await scratchDir('vault-source'), 'state')
    const writer = await seedState(source)
    const vaultDir = join(source, 'llm', 'our-free-model', 'vault')
    const backendA = fakeBackend('win32-dpapi', 'USER-A')
    await writeVaultRecord(vaultDir, 'account-one', backendA, 'sk-account-one')
    await writeVaultRecord(vaultDir, 'account-two', backendA, 'sk-account-two')
    writer.close()

    const archivePath = join(await scratchDir('vault-archive'), 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: backendA,
      credentialsFileName: 'llm/our-free-model/vault',
    })
    expect(result.sealedCredentialCount).toBe(2)

    const container = await readFile(archivePath)
    for (const secret of ['sk-account-one', 'sk-account-two']) {
      expect(container.toString('latin1')).not.toContain(secret)
      expect(container.toString('base64')).not.toContain(Buffer.from(secret).toString('base64').slice(0, 12))
    }

    const target = await scratchDir('vault-target')
    const backendB = fakeBackend('electron-safe-storage', 'USER-B')
    const restored = await restoreStateBackup(archivePath, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: backendB,
    })
    expect(restored.restoredFiles).toContain('llm/our-free-model/vault/account-one.json')
    expect(restored.restoredFiles).toContain('llm/our-free-model/vault/account-two.json')

    // Each record survived as a record: the envelope is still nested under `data`, and the
    // rest of the file — schemaVersion, accountId, provider — is byte-identical in meaning.
    for (const [accountId, secret] of [
      ['account-one', 'sk-account-one'],
      ['account-two', 'sk-account-two'],
    ] as const) {
      const text = await readFile(join(target, 'llm', 'our-free-model', 'vault', `${accountId}.json`), 'utf8')
      const record = JSON.parse(text) as Record<string, unknown>
      expect(record.schemaVersion).toBe(1)
      expect(record.accountId).toBe(accountId)
      expect(record.provider).toBe('our-free-model')
      const envelope = record.data as SealedCredentialEnvelope
      expect(envelope.backend).toBe('electron-safe-storage')
      expect(JSON.parse(await backendB.unseal(JSON.stringify(envelope)))).toEqual({
        apiKey: secret,
        provider: 'our-free-model',
      })
      // The old machine's seal no longer opens: the record is genuinely re-sealed, not copied.
      await expect(backendA.unseal(JSON.stringify(envelope))).rejects.toThrow(/another machine/)
      expect(text).not.toContain(secret)
    }
  })

  it('keeps a credential store whose names collide with the container key intact', async () => {
    // A flat store with a credential literally named `credentials` is not a wrapper. The old
    // shape check guessed by structure and got this wrong; the template has no such guess.
    const source = join(await scratchDir('flat-source'), 'state')
    const writer = await seedState(source)
    writer.close()
    const backendA = fakeBackend('win32-dpapi', 'USER-A')
    const sealed = await backendA.seal('sk-flat')
    await writeFile(
      join(source, 'credentials.json'),
      JSON.stringify({ credentials: JSON.parse(sealed) as unknown, other: JSON.parse(sealed) as unknown }, null, 2),
    )

    const archivePath = join(await scratchDir('flat-archive'), 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: backendA,
    })
    expect(result.sealedCredentialCount).toBe(2)

    const target = await scratchDir('flat-target')
    const backendB = fakeBackend('win32-dpapi', 'USER-B')
    await restoreStateBackup(archivePath, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: backendB,
    })

    const store = JSON.parse(await readFile(join(target, 'credentials.json'), 'utf8')) as Record<string, unknown>
    expect(Object.keys(store).sort()).toEqual(['credentials', 'other'])
    expect(await backendB.unseal(JSON.stringify(store.credentials))).toBe('sk-flat')
    expect(await backendB.unseal(JSON.stringify(store.other))).toBe('sk-flat')
  })

  it('leaves a target directory with no vault untouched and reports no credentials', async () => {
    // Pointing the flag at a vault that does not exist yet is the fresh-install case: the
    // export still succeeds, it just carries no credentials.
    const source = join(await scratchDir('empty-source'), 'state')
    const writer = await seedState(source)
    writer.close()

    const archivePath = join(await scratchDir('empty-archive'), 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: fakeBackend('win32-dpapi', 'USER-A'),
      credentialsFileName: 'llm/our-free-model/vault',
    })
    expect(result.sealedCredentialCount).toBe(0)

    const target = await scratchDir('empty-target')
    await restoreStateBackup(archivePath, { targetStateDir: target, passphrase: PASSPHRASE })
    expect(await readdir(target).then((names) => names.sort())).toContain('orchestrator.sqlite')
  })

  it('refuses a credentials path that resolves outside the state directory', async () => {
    const source = join(await scratchDir('escape-source'), 'state')
    const writer = await seedState(source)
    writer.close()

    const archivePath = join(await scratchDir('escape-archive'), 'state.tzs-backup')
    await expect(
      createStateBackup({
        stateDir: source,
        outputPath: archivePath,
        passphrase: PASSPHRASE,
        sourceSealBackend: fakeBackend('win32-dpapi', 'USER-A'),
        credentialsFileName: '../escaped',
      }),
    ).rejects.toThrow(/unsafe/)
  })

  it('refuses an unsafe credentials path even where no seal backend exists', async () => {
    // A machine without DPAPI (Linux CI, a container) used to return before the path was
    // checked, so the same bad flag exported happily and only failed on a Windows desktop.
    const source = join(await scratchDir('escape-nobackend-source'), 'state')
    const writer = await seedState(source)
    writer.close()

    const archivePath = join(await scratchDir('escape-nobackend-archive'), 'state.tzs-backup')
    await expect(
      createStateBackup({
        stateDir: source,
        outputPath: archivePath,
        passphrase: PASSPHRASE,
        credentialsFileName: '../escaped',
      }),
    ).rejects.toThrow(/unsafe/)
  })

  it('names the credential stores it left out when the machine cannot seal', async () => {
    // Silence here is the expensive failure: the archive looks complete and the user only
    // discovers the missing login after restoring onto the new machine.
    const source = join(await scratchDir('skip-source'), 'state')
    const writer = await seedState(source)
    const backendA = fakeBackend('win32-dpapi', 'USER-A')
    await writeVaultRecord(join(source, 'llm', 'our-free-model', 'vault'), 'account-one', backendA, 'sk-one')
    writer.close()

    const archivePath = join(await scratchDir('skip-archive'), 'state.tzs-backup')
    const result = await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
    expect(result.sealedCredentialCount).toBe(0)
    expect(result.skippedCredentials).toEqual(['llm/our-free-model/vault/account-one.json'])
  })

  it('carries the Host credential stores without being pointed at them', async () => {
    // The default has to be where the Host writes, not a file this package invented:
    // `llm/.credentials.yaml` for references and `llm/our-free-model/vault` for API keys.
    const source = join(await scratchDir('default-source'), 'state')
    const writer = await seedState(source)
    const backendA = fakeBackend('win32-dpapi', 'USER-A')
    await writeVaultRecord(join(source, 'llm', 'our-free-model', 'vault'), 'account-one', backendA, 'sk-one')
    const yamlEnvelope = await backendA.seal('sk-yaml-reference')
    await writeFile(
      join(source, 'llm', '.credentials.yaml'),
      `# written by the Host\nrefs:\n  S31_TOKEN: tzs-sealed:${Buffer.from(yamlEnvelope, 'utf8').toString('base64')}\n`,
    )
    writer.close()

    const archivePath = join(await scratchDir('default-archive'), 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: backendA,
    })
    expect(result.sealedCredentialCount).toBe(2)
    expect(result.skippedCredentials).toEqual([])
    const container = await readFile(archivePath)
    expect(container.toString('latin1')).not.toContain('sk-yaml-reference')

    const target = await scratchDir('default-target')
    const backendB = fakeBackend('electron-safe-storage', 'USER-B')
    const restored = await restoreStateBackup(archivePath, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: backendB,
    })
    expect(restored.restoredFiles).toEqual(
      expect.arrayContaining(['llm/.credentials.yaml', 'llm/our-free-model/vault/account-one.json']),
    )

    // The text store keeps its comments and indentation; only the sealed scalar is replaced.
    const yaml = await readFile(join(target, 'llm', '.credentials.yaml'), 'utf8')
    expect(yaml.startsWith('# written by the Host\nrefs:\n  S31_TOKEN: tzs-sealed:')).toBe(true)
    const sealed = yaml.slice(yaml.indexOf('tzs-sealed:') + 'tzs-sealed:'.length).trim()
    const resealed = Buffer.from(sealed, 'base64').toString('utf8')
    expect(JSON.parse(resealed).backend).toBe('electron-safe-storage')
    expect(await backendB.unseal(resealed)).toBe('sk-yaml-reference')
    await expect(backendA.unseal(resealed)).rejects.toThrow(/another machine/)

    const record = JSON.parse(
      await readFile(join(target, 'llm', 'our-free-model', 'vault', 'account-one.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(JSON.parse(await backendB.unseal(JSON.stringify(record.data)))).toEqual({
      apiKey: 'sk-one',
      provider: 'our-free-model',
    })
  })

  it('leaves no probe artifact behind beside the database it inspected', async () => {
    // The probe renames a file and renames it back; a crash mid-probe must not leave a stray
    // copy that a later export would sweep into the archive.
    const root = join(await scratchDir('probe-residue'), 'state')
    const databasePath = await seedWalAtRest(root, 20)
    expect(isDatabaseInUse(databasePath)).toBe(false)
    expect((await readdir(root)).filter((name) => name.includes('tzs-probe'))).toEqual([])
  })

  it('does not leave a partially written vault record when the swap fails', async () => {
    const source = join(await scratchDir('fault-source'), 'state')
    const writer = await seedState(source)
    const backendA = fakeBackend('win32-dpapi', 'USER-A')
    await writeVaultRecord(join(source, 'llm', 'our-free-model', 'vault'), 'account-one', backendA, 'sk-one')
    writer.close()

    const archivePath = join(await scratchDir('fault-archive'), 'state.tzs-backup')
    await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: backendA,
      credentialsFileName: 'llm/our-free-model/vault',
    })

    const target = await scratchDir('fault-target')
    const targetVault = join(target, 'llm', 'our-free-model', 'vault')
    await mkdir(targetVault, { recursive: true })
    const previous = '{"schemaVersion":1,"accountId":"account-one","provider":"old","data":{}}\n'
    await writeFile(join(targetVault, 'account-one.json'), previous)

    try {
      await restoreStateBackup(archivePath, {
        targetStateDir: target,
        passphrase: PASSPHRASE,
        targetSealBackend: fakeBackend('electron-safe-storage', 'USER-B'),
        faults: {
          beforePlace: (relativePath) => {
            if (relativePath.startsWith('llm/')) throw new Error('EACCES: permission denied, rename')
          },
        },
      })
      throw new Error('expected the restore to fail')
    } catch (error) {
      if (!(error instanceof StateBackupError)) throw error
      expect(error.message).toContain('rolled back')
    }

    // The previous record is back byte for byte, and the staged record is gone. The database
    // was placed before the vault record failed, so the rollback removed it again: the target
    // had none of its own to restore.
    expect(await readFile(join(targetVault, 'account-one.json'), 'utf8')).toBe(previous)
    expect((await readdir(target)).filter((name) => name.startsWith('restore-'))).toEqual([])
    await expect(readFile(join(target, 'orchestrator.sqlite'))).rejects.toThrow(/ENOENT/)
  })

  it('restores an archive written before credentials were carried per file', async () => {
    // Archives on disk outlive the writer that made them. The earlier writer stored one flat
    // `{fileName, entries, wrapped}` store; refusing that header would make every archive made
    // before this change un-restorable, so the reader folds it back into a template.
    const source = join(await scratchDir('legacy-source'), 'state')
    const writer = await seedState(source)
    writer.close()
    const body = await readFile(join(source, 'orchestrator.sqlite'))
    const manifest: StateBackupManifest = {
      format: 'tzs-state-backup/v1',
      createdAt: '2026-01-01T00:00:00.000Z',
      sourceStateDir: source,
      files: [{ path: 'orchestrator.sqlite', sha256: sha256Hex(body), sizeBytes: body.length }],
      schemaVersions: { 'orchestrator.sqlite': 11 },
    }
    const legacy = {
      fileName: 'credentials.json',
      entries: [{ name: 'api', plaintextUtf8: 'sk-legacy' }],
      wrapped: true,
    }
    const archivePath = join(await scratchDir('legacy-archive'), 'state.tzs-backup')
    await writeFile(
      archivePath,
      encryptContainer(
        packArchive({ manifest, credentials: [legacy] as unknown as ArchivedCredentialFile[], bodies: [body] }),
        PASSPHRASE,
      ),
    )

    const target = await scratchDir('legacy-target')
    const backendB = fakeBackend('electron-safe-storage', 'USER-B')
    await restoreStateBackup(archivePath, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: backendB,
    })

    // The wrapper the old writer used is the same one it wrote, and it still opens.
    const store = JSON.parse(await readFile(join(target, 'credentials.json'), 'utf8')) as Record<string, unknown>
    expect(Object.keys(store)).toEqual(['credentials'])
    const inner = store.credentials as Record<string, unknown>
    expect(Object.keys(inner)).toEqual(['api'])
    expect(await backendB.unseal(JSON.stringify(inner.api))).toBe('sk-legacy')
  })
})
