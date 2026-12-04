/**
 * What these tests defend:
 * A backup taken while the Host is still writing must restore complete, including rows that
 * only live in `-wal`. A restore must refuse a locked target, a corrupted container, a wrong
 * passphrase and a manifest path that escapes the state directory without touching anything
 * on disk. A swap that fails partway must put every original file back — stale `-wal`/`-shm`
 * included — and credentials sealed on the old machine must come back sealed by the new one,
 * with no plaintext anywhere in the archive or an error message.
 */

import type { OsSealBackend, SealedCredentialEnvelope, StateBackupManifest } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { packArchive } from '../src/archive.ts'
import { encryptContainer } from '../src/crypto.ts'
import { sha256Hex } from '../src/hash.ts'
import { createStateBackup, restoreStateBackup, StateBackupError } from '../src/index.ts'

const PASSPHRASE = 'correct horse battery staple'
const scratch: string[] = []

async function scratchDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `tzs-backup-${label}-`))
  scratch.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Row count, read through a fresh connection so it sees whatever is on disk. */
function countRows(path: string, table: string): number {
  const database = new DatabaseSync(path)
  try {
    const row = database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
    return typeof row?.n === 'number' ? row.n : -1
  } finally {
    database.close()
  }
}

/** Name to digest, for "nothing on disk changed" assertions. */
async function digestTree(dir: string): Promise<Record<string, string>> {
  const digests: Record<string, string> = {}
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name)
    if (!(await stat(path)).isFile()) continue
    digests[name] = `${sha256Hex(await readFile(path))}:${(await stat(path)).size}`
  }
  return digests
}

/**
 * Name to size and timestamp. Windows makes SQLite's byte-range lock mandatory, so a locked
 * database cannot be read at all — this is what "untouched" has to mean while it is held.
 */
async function statTree(dir: string): Promise<Record<string, string>> {
  const stats: Record<string, string> = {}
  for (const name of (await readdir(dir)).sort()) {
    const info = await stat(join(dir, name))
    if (info.isFile()) stats[name] = `${info.size}:${info.mtimeMs}`
  }
  return stats
}

/** Run the restore and insist it failed with `E29`, returning the error for message checks. */
async function expectE29(work: Promise<unknown>): Promise<Error> {
  try {
    await work
  } catch (error) {
    if (!(error instanceof StateBackupError)) throw error
    expect(error.code).toBe(V03_ERROR_CODES.E29)
    return error
  }
  throw new Error('expected the operation to fail with E29')
}

/** A stand-in OS seal: the payload is only readable by the backend whose scope sealed it. */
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

/** A state directory with a live WAL database and one session transcript. */
async function seedState(dir: string, rows: number): Promise<DatabaseSync> {
  await mkdir(join(dir, 'sessions'), { recursive: true })
  const writer = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  // Uncheckpointed on purpose: the rows exist only in `-wal` while this test backs up.
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
  writer.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
  writer.exec('PRAGMA user_version=7')
  const insert = writer.prepare('INSERT INTO notes (body) VALUES (?)')
  for (let index = 0; index < rows; index += 1) insert.run(`note-${index}`)
  await writeFile(join(dir, 'config.json'), JSON.stringify({ stateDir: dir, note: 'keep' }))
  await writeFile(join(dir, 'sessions', 'conversation.jsonl'), '{"role":"user"}\n')
  return writer
}

describe('state backup', () => {
  it('backs up a live WAL database and restores every domain intact', async () => {
    const source = join(await scratchDir('source'), 'state')
    const writer = await seedState(source, 40)
    await mkdir(join(source, 'sessions', 'spill'), { recursive: true })
    await writeFile(join(source, 'sessions', 'spill', 'cache.jsonl'), 'this cache is not carried\n')

    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    const result = await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
    writer.close()

    expect(result.manifest.format).toBe('tzs-state-backup/v1')
    expect(result.manifest.sourceStateDir).toBe(source)
    expect(result.manifest.schemaVersions).toEqual({ 'orchestrator.sqlite': 7 })
    expect(result.manifest.files.map((file) => file.path)).toEqual([
      'orchestrator.sqlite',
      'config.json',
      'sessions/conversation.jsonl',
    ])
    expect(result.sealedCredentialCount).toBe(0)

    const target = join(await scratchDir('target'), 'restored-state')
    const restored = await restoreStateBackup(archivePath, { targetStateDir: target, passphrase: PASSPHRASE })

    expect(restored.restoredFiles).toEqual(['orchestrator.sqlite', 'config.json', 'sessions/conversation.jsonl'])
    // Every row, including the ones that were still in `-wal` when the copy was taken.
    expect(countRows(join(target, 'orchestrator.sqlite'), 'notes')).toBe(40)
    expect(await readFile(join(target, 'sessions', 'conversation.jsonl'), 'utf8')).toBe('{"role":"user"}\n')
    const config: unknown = JSON.parse(await readFile(join(target, 'config.json'), 'utf8'))
    expect(config).toEqual({ stateDir: target, note: 'keep' })
    expect(await stat(restored.safetyDir)).toBeTruthy()
  })

  it('refuses to restore while another process holds a target database', async () => {
    const source = join(await scratchDir('source'), 'state')
    const writer = await seedState(source, 5)
    const autoloopSource = new DatabaseSync(join(source, 'autoloop.sqlite'))
    autoloopSource.exec('CREATE TABLE ticks (id INTEGER PRIMARY KEY)')
    autoloopSource.exec('INSERT INTO ticks DEFAULT VALUES')
    autoloopSource.close()
    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
    writer.close()

    const target = join(await scratchDir('locked'), 'state')
    await mkdir(target, { recursive: true })
    const idle = new DatabaseSync(join(target, 'orchestrator.sqlite'))
    idle.exec('PRAGMA user_version=7; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
    idle.close()
    // The second database of the archive is the busy one: every `.sqlite` it lists is probed.
    const holder = new DatabaseSync(join(target, 'autoloop.sqlite'))
    holder.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    holder.exec('CREATE TABLE ticks (id INTEGER PRIMARY KEY)')
    holder.exec('INSERT INTO ticks DEFAULT VALUES')
    holder.exec('BEGIN EXCLUSIVE')

    const before = await statTree(target)
    try {
      const error = await expectE29(restoreStateBackup(archivePath, { targetStateDir: target, passphrase: PASSPHRASE }))
      expect(error.message).toContain('in use')
      // Refusing means refusing: not one byte of the target moved.
      expect(await statTree(target)).toEqual(before)
      expect((await readdir(target)).filter((name) => name.startsWith('restore-'))).toEqual([])
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
  })

  it('fails closed on a tampered archive, a wrong passphrase, and an escaping path', async () => {
    const source = join(await scratchDir('source'), 'state')
    const writer = await seedState(source, 3)
    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
    writer.close()

    const target = join(await scratchDir('tamper'), 'state')

    const container = await readFile(archivePath)
    const flipped = Buffer.from(container)
    const last = flipped.length - 1
    flipped[last] = flipped.readUInt8(last) ^ 0xff
    const tamperedPath = join(await scratchDir('tampered'), 'state.tzs-backup')
    await writeFile(tamperedPath, flipped)
    expect((await expectE29(restoreStateBackup(tamperedPath, { targetStateDir: target, passphrase: PASSPHRASE }))).message)
      .toContain('cannot be opened')

    expect((await expectE29(restoreStateBackup(archivePath, { targetStateDir: target, passphrase: 'wrong' }))).message)
      .toContain('cannot be opened')

    // A manifest is attacker-reachable data once the file leaves the machine.
    const body = Buffer.from('escaped contents\n')
    const manifest: StateBackupManifest = {
      format: 'tzs-state-backup/v1',
      createdAt: '2026-01-01T00:00:00.000Z',
      sourceStateDir: '/elsewhere/state',
      files: [{ path: '../escape.txt', sha256: sha256Hex(body), sizeBytes: body.length }],
      schemaVersions: {},
    }
    const crafted = encryptContainer(packArchive({ manifest, credentials: [], bodies: [body] }), PASSPHRASE)
    const craftedPath = join(await scratchDir('crafted'), 'state.tzs-backup')
    await writeFile(craftedPath, crafted)
    const traversal = await expectE29(restoreStateBackup(craftedPath, { targetStateDir: target, passphrase: PASSPHRASE }))
    expect(traversal.message).toContain('unsafe')
    expect(await readdir(join(target, '..'))).not.toContain('escape.txt')
  })

  it('rolls the target back byte for byte when the swap fails partway', async () => {
    const source = join(await scratchDir('source'), 'state')
    const writer = await seedState(source, 3)
    const autoloop = new DatabaseSync(join(source, 'autoloop.sqlite'))
    autoloop.exec('CREATE TABLE ticks (id INTEGER PRIMARY KEY)')
    autoloop.exec('INSERT INTO ticks DEFAULT VALUES')
    autoloop.close()
    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
    writer.close()

    const target = join(await scratchDir('target'), 'state')
    await mkdir(target, { recursive: true })
    const original = new DatabaseSync(join(target, 'orchestrator.sqlite'))
    original.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)')
    original.exec('INSERT INTO notes DEFAULT VALUES')
    // Same schema as the archive, so the swap is reached instead of a schema refusal.
    original.exec('PRAGMA user_version=7')
    original.close()
    await writeFile(join(target, 'config.json'), '{"stateDir":"old-machine"}')
    // Sidecars left behind by a database that is no longer here: they must come back too.
    await writeFile(join(target, 'autoloop.sqlite-wal'), Buffer.from('stale wal bytes'))
    await writeFile(join(target, 'autoloop.sqlite-shm'), Buffer.from('stale shm bytes'))

    const before = await digestTree(target)
    const error = await expectE29(
      restoreStateBackup(archivePath, {
        targetStateDir: target,
        passphrase: PASSPHRASE,
        faults: {
          beforePlace: (relativePath) => {
            if (relativePath === 'config.json') throw new Error('EACCES: permission denied, rename')
          },
        },
      }),
    )
    expect(error.message).toContain('rolled back')
    expect(await digestTree(target)).toEqual(before)
    expect(await readdir(target)).not.toContain('autoloop.sqlite')
    expect((await readdir(target)).filter((name) => name.startsWith('restore-'))).toEqual([])
  })

  it('re-seals credentials for the receiving machine and remaps workspace paths', async () => {
    const source = join(await scratchDir('old-machine'), 'state')
    const secret = 'sk-live-do-not-leak'
    const oldWorkspace = join(await scratchDir('old-workspace'), 'project')
    const newWorkspace = join(await scratchDir('new-machine'), 'project')
    const backendA = fakeBackend('win32-dpapi', 'MACHINE-A')
    const backendB = fakeBackend('electron-safe-storage', 'MACHINE-B')

    const writer = await seedState(source, 2)
    await writeFile(
      join(source, 'config.json'),
      JSON.stringify({ stateDir: source, workspaces: [oldWorkspace], theme: 'dark' }),
    )
    await writeFile(
      join(source, 'credentials.json'),
      JSON.stringify({ api: JSON.parse(await backendA.seal(secret)) as unknown }),
    )

    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    const result = await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: backendA,
    })
    writer.close()
    expect(result.sealedCredentialCount).toBe(1)

    // The container and every failure message must stay plaintext-free.
    const container = await readFile(archivePath)
    expect(container.toString('latin1')).not.toContain(secret)
    expect(container.toString('latin1')).not.toContain(Buffer.from(secret, 'utf8').toString('base64'))
    expect((await expectE29(restoreStateBackup(archivePath, { targetStateDir: newWorkspace, passphrase: 'nope' }))).message)
      .not.toContain(secret)

    const target = join(await scratchDir('new-machine'), 'restored-state')
    const restored = await restoreStateBackup(archivePath, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: backendB,
      workspacePathMap: { [oldWorkspace]: newWorkspace },
    })

    // The new machine has not cloned the project yet: a warning, not a refusal.
    expect(restored.missingWorkspaces).toEqual([newWorkspace])
    const config: unknown = JSON.parse(await readFile(join(target, 'config.json'), 'utf8'))
    expect(config).toEqual({ stateDir: target, workspaces: [newWorkspace], theme: 'dark' })

    const store: unknown = JSON.parse(await readFile(join(target, 'credentials.json'), 'utf8'))
    expect(typeof store).toBe('object')
    const envelope = (store as Record<string, unknown>).api as SealedCredentialEnvelope
    expect(envelope.backend).toBe('electron-safe-storage')
    expect(await backendB.unseal(JSON.stringify(envelope))).toBe(secret)
    await expect(backendA.unseal(JSON.stringify(envelope))).rejects.toThrow(/another machine/)
  })
})
