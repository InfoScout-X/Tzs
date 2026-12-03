/**
 * What these tests defend:
 * Nothing on either side of a backup may be redirected through a link: a junction planted at
 * `sessions` inside the state directory — or inside the restore target — must stop the
 * operation with `E29` before a byte is read or written outside it. A manifest is untrusted
 * data, so aliasing paths (case twins, sidecar names, device names, alternate data streams,
 * empty segments) are refused as a set, and a null or malformed header fails closed without
 * carrying decrypted header bytes into the error chain. An empty database must not validate,
 * a host schema newer than the archive must not be clobbered, a rewritten header must not
 * decrypt, and a credential store must come back in the shape it left in.
 */

import type { StateBackupManifest } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { packArchive } from '../src/archive.ts'
import { encryptContainer } from '../src/crypto.ts'
import { sha256Hex } from '../src/hash.ts'
import {
  assertArchivePaths,
  assertSafeRelativePath,
  createStateBackup,
  remapPaths,
  restoreStateBackup,
  StateBackupError,
} from '../src/index.ts'

const PASSPHRASE = 'correct horse battery staple'
const scratch: string[] = []

async function scratchDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `tzs-hardening-${label}-`))
  scratch.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Run the work and insist it failed with `E29`, returning the error for message checks. */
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

function seedDatabase(path: string): void {
  const database = new DatabaseSync(path)
  try {
    database.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
    database.exec('PRAGMA user_version=7')
    database.exec("INSERT INTO notes (body) VALUES ('note')")
  } finally {
    database.close()
  }
}

/** A small state directory: one database at schema 7 and one session transcript. */
async function seedState(dir: string): Promise<void> {
  await mkdir(join(dir, 'sessions'), { recursive: true })
  seedDatabase(join(dir, 'orchestrator.sqlite'))
  await writeFile(join(dir, 'sessions', 'conversation.jsonl'), '{"role":"user"}\n')
}

/** Take a real archive so the restore tests exercise the production export path. */
async function seedArchive(): Promise<string> {
  const source = join(await scratchDir('source'), 'state')
  await seedState(source)
  const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
  await createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE })
  return archivePath
}

/** A junction needs no privilege on Windows, so this is the realistic attack shape. */
async function plantJunction(linkPath: string, targetPath: string): Promise<void> {
  await mkdir(targetPath, { recursive: true })
  await symlink(targetPath, linkPath, 'junction')
}

describe('state backup hardening', () => {
  it('refuses to export through a junction planted inside the state directory', async () => {
    const outside = join(await scratchDir('outside'), 'elsewhere')
    const source = join(await scratchDir('source'), 'state')
    await mkdir(source, { recursive: true })
    seedDatabase(join(source, 'orchestrator.sqlite'))
    await plantJunction(join(source, 'sessions'), outside)
    await writeFile(join(outside, 'conversation.jsonl'), '{"role":"user"}\n')

    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    const error = await expectE29(
      createStateBackup({ stateDir: source, outputPath: archivePath, passphrase: PASSPHRASE }),
    )
    expect(error.message).toContain('symbolic link')
    expect(await readdir(join(outside, '..'))).toEqual(['elsewhere'])
  })

  it('refuses to restore through a junction planted inside the target', async () => {
    const archivePath = await seedArchive()
    const outside = join(await scratchDir('outside'), 'elsewhere')
    const target = join(await scratchDir('target'), 'state')
    await mkdir(target, { recursive: true })
    await plantJunction(join(target, 'sessions'), outside)

    const error = await expectE29(restoreStateBackup(archivePath, { targetStateDir: target, passphrase: PASSPHRASE }))
    expect(error.message).toContain('refusing to write through')
    // The transcript stayed out of the linked directory, and the target gained nothing.
    expect(await readdir(outside)).toEqual([])
    expect(await readdir(target)).toEqual(['sessions'])
  })

  it('rejects paths that alias, address a device, or name a sidecar', async () => {
    const unsafePaths = [
      '',
      'nested/',
      'nested//file.json',
      'nested/./file.json',
      '../escape.json',
      'C:/Windows/system32',
      '/etc/passwd',
      'sessions\\conversation.jsonl',
      'config.json:stream',
      'nul.json',
      'config.json ',
    ]
    for (const path of unsafePaths) expect(() => assertSafeRelativePath(path), path).toThrow(StateBackupError)
    // Sidecars travel with their database; an entry of their own would replace one alone.
    expect(() => assertArchivePaths(['orchestrator.sqlite-wal'])).toThrow(/sidecar/)
    expect(() => assertArchivePaths(['orchestrator.sqlite-shm'])).toThrow(/sidecar/)
    // Duplicates are case-insensitive on the volumes this ships to.
    expect(() => assertArchivePaths(['config.json', 'Config.JSON'])).toThrow(/listed twice/)
    expect(() => assertArchivePaths(['orchestrator.sqlite'])).not.toThrow()
    expect(() => assertArchivePaths(['config.json'], ['config.json'])).toThrow(/credentials store/)
    expect(() => assertArchivePaths(['config.json', 'sessions/a.jsonl'])).not.toThrow()
  })

  it('rejects a rewritten header and an empty passphrase', async () => {
    const archivePath = await seedArchive()
    const target = join(await scratchDir('target'), 'state')
    const container = await readFile(archivePath)
    // The header sits between the magic and its newline; its bytes are authenticated as AAD,
    // so an edit that still parses must fail at the tag, not at a lenient reader.
    const flipped = Buffer.from(container)
    const headerStart = 'TZSB1\n'.length
    const saltAt = flipped.indexOf('"salt"', headerStart) + '"salt":"'.length
    flipped[saltAt] = flipped[saltAt] === 0x41 ? 0x42 : 0x41
    const tamperedPath = join(await scratchDir('tampered'), 'state.tzs-backup')
    await writeFile(tamperedPath, flipped)
    const headerEdit = await expectE29(restoreStateBackup(tamperedPath, { targetStateDir: target, passphrase: PASSPHRASE }))
    // Either the field no longer decodes as base64 or the GCM tag rejects it: both are E29.
    expect(headerEdit.message).toMatch(/cannot be opened|is not base64|wrong length/)

    // Cosmetic-only edit: the header stays valid JSON with the same salt and IV, so only the
    // additional data can catch it. This is what "the header is authenticated" has to mean.
    const magic = container.subarray(0, 6)
    const newline = container.indexOf(0x0a, 6)
    const headerBytes = container.subarray(6, newline)
    const respaced = Buffer.concat([
      magic,
      Buffer.from([0x7b, 0x20]),
      headerBytes.subarray(1),
      container.subarray(newline),
    ])
    const respacedPath = join(await scratchDir('respaced'), 'state.tzs-backup')
    await writeFile(respacedPath, respaced)
    const respacedError = await expectE29(
      restoreStateBackup(respacedPath, { targetStateDir: target, passphrase: PASSPHRASE }),
    )
    expect(respacedError.message).toContain('cannot be opened')

    const source = join(await scratchDir('source'), 'state')
    await seedState(source)
    const blank = await expectE29(
      createStateBackup({ stateDir: source, outputPath: join(await scratchDir('blank'), 'x.tzs-backup'), passphrase: '   ' }),
    )
    expect(blank.message).toContain('must not be empty')
  })

  it('refuses a database that holds no tables', async () => {
    const emptyPath = join(await scratchDir('empty'), 'orchestrator.sqlite')
    const empty = new DatabaseSync(emptyPath)
    empty.exec('CREATE TABLE scratch (id INTEGER PRIMARY KEY)')
    empty.exec('DROP TABLE scratch')
    empty.close()
    const body = await readFile(emptyPath)
    const manifest: StateBackupManifest = {
      format: 'tzs-state-backup/v1',
      createdAt: '2026-01-01T00:00:00.000Z',
      sourceStateDir: '/elsewhere/state',
      files: [{ path: 'orchestrator.sqlite', sha256: sha256Hex(body), sizeBytes: body.length }],
      schemaVersions: { 'orchestrator.sqlite': 0 },
    }
    const crafted = encryptContainer(packArchive({ manifest, credentials: null, bodies: [body] }), PASSPHRASE)
    const craftedPath = join(await scratchDir('crafted'), 'state.tzs-backup')
    await writeFile(craftedPath, crafted)

    const target = join(await scratchDir('target'), 'state')
    const error = await expectE29(restoreStateBackup(craftedPath, { targetStateDir: target, passphrase: PASSPHRASE }))
    expect(error.message).toContain('no tables')
    expect(await readdir(target)).toEqual([])
  })

  it('refuses to overwrite a database running a newer schema', async () => {
    const archivePath = await seedArchive()
    const target = join(await scratchDir('target'), 'state')
    await mkdir(join(target, 'sessions'), { recursive: true })
    const host = new DatabaseSync(join(target, 'orchestrator.sqlite'))
    host.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, extra TEXT)')
    host.exec('PRAGMA user_version=9')
    host.close()

    const error = await expectE29(restoreStateBackup(archivePath, { targetStateDir: target, passphrase: PASSPHRASE }))
    expect(error.message).toContain('already runs 9')
    expect(await readdir(join(target, '..'))).toEqual(['state'])
  })

  it('fails closed on a null manifest and never chains decrypted header bytes', async () => {
    const target = join(await scratchDir('target'), 'state')
    const nullManifest = encryptContainer(
      packArchive({ manifest: null as unknown as StateBackupManifest, credentials: null, bodies: [] }),
      PASSPHRASE,
    )
    const nullPath = join(await scratchDir('null-manifest'), 'state.tzs-backup')
    await writeFile(nullPath, nullManifest)
    const missing = await expectE29(restoreStateBackup(nullPath, { targetStateDir: target, passphrase: PASSPHRASE }))
    expect(missing.message).toContain('no manifest')

    // A header that is not JSON at all: the message must not quote it or keep it as a cause.
    const secret = 'sk-live-do-not-leak'
    const brokenHeader = Buffer.from(`{"credentials":"${secret}"`, 'utf8')
    const frame = Buffer.alloc(4)
    frame.writeUInt32BE(brokenHeader.length, 0)
    const broken = encryptContainer(Buffer.concat([frame, brokenHeader]), PASSPHRASE)
    const brokenPath = join(await scratchDir('broken-header'), 'state.tzs-backup')
    await writeFile(brokenPath, broken)
    const unreadable = await expectE29(restoreStateBackup(brokenPath, { targetStateDir: target, passphrase: PASSPHRASE }))
    expect(unreadable.message).toContain('not readable')
    expect(unreadable.message).not.toContain(secret)
    expect(unreadable.cause).toBeUndefined()

    const absent = await expectE29(
      restoreStateBackup(join(await scratchDir('absent'), 'nope.tzs-backup'), {
        targetStateDir: target,
        passphrase: PASSPHRASE,
      }),
    )
    expect(absent.message).toContain('could not read backup')
    // Every refusal above happened before the target was even created.
    await expect(readdir(target)).rejects.toThrow(/ENOENT/)
  })

  it('keeps a wrapped credential store wrapped, and a credential named "credentials" intact', async () => {
    const source = join(await scratchDir('source'), 'state')
    await seedState(source)
    const backend = {
      kind: 'win32-dpapi' as const,
      isAvailable: async () => true,
      seal: async (plaintextUtf8: string) =>
        JSON.stringify({
          format: 'tzs-os-sealed/v1',
          backend: 'win32-dpapi',
          keyScope: 'target-machine',
          payloadBase64: Buffer.from(plaintextUtf8, 'utf8').toString('base64'),
          sealedAt: '2026-01-01T00:00:00.000Z',
        }),
      unseal: async (envelopeJson: string) => {
        const parsed = JSON.parse(envelopeJson) as { payloadBase64: string }
        return Buffer.from(parsed.payloadBase64, 'base64').toString('utf8')
      },
    }
    // The store is wrapped *and* its only credential is literally named "credentials".
    await writeFile(
      join(source, 'credentials.json'),
      JSON.stringify({ credentials: { credentials: JSON.parse(await backend.seal('sk-wrapped')) as unknown } }),
    )
    const archivePath = join(await scratchDir('archive'), 'state.tzs-backup')
    await createStateBackup({
      stateDir: source,
      outputPath: archivePath,
      passphrase: PASSPHRASE,
      sourceSealBackend: backend,
    })

    const target = join(await scratchDir('target'), 'state')
    await restoreStateBackup(archivePath, {
      targetStateDir: target,
      passphrase: PASSPHRASE,
      targetSealBackend: backend,
    })
    const store = JSON.parse(await readFile(join(target, 'credentials.json'), 'utf8')) as Record<string, unknown>
    expect(Object.keys(store)).toEqual(['credentials'])
    const inner = store.credentials as Record<string, unknown>
    expect(Object.keys(inner)).toEqual(['credentials'])
    const envelope = inner.credentials as { payloadBase64: string }
    expect(Buffer.from(envelope.payloadBase64, 'base64').toString('utf8')).toBe('sk-wrapped')
  })

  it('remaps on a separator boundary, once, and still warns without any JSON entry', async () => {
    const oldRoot = '/home/u/proj'
    const newRoot = '/home/v/proj'
    const missing = join(await scratchDir('missing'), 'not-here')
    const options = {
      sourceStateDir: '/old/state',
      targetStateDir: '/new/state',
      workspacePathMap: { [oldRoot]: newRoot },
    }
    const remapped = await remapPaths(
      JSON.stringify({ a: `${oldRoot}/src`, b: `${oldRoot}-x/src`, c: '/old/state/sessions', d: newRoot }),
      options,
    )
    expect(JSON.parse(remapped.text)).toEqual({
      a: `${newRoot}/src`,
      b: `${oldRoot}-x/src`,
      c: '/new/state/sessions',
      // No chained rewrite: the produced value is not remapped a second time.
      d: newRoot,
    })
    const warned = await remapPaths('not json at all', { ...options, workspacePathMap: { [oldRoot]: missing } })
    expect(warned.text).toBe('not json at all')
    expect(warned.missingWorkspaces).toEqual([missing])
  })
})
