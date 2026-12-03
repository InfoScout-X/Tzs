/**
 * `tzs backup` / `tzs restore`: one encrypted round trip across two state directories,
 * plus the passphrase sources, the dry run and the tamper/wrong-passphrase refusal.
 * @module @tzs/cli/tests/backup
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { resolveOsSealBackend } from '@tzs/credentials-os-seal'
import type { OsSealBackend } from '@tzs/contracts'
import { jsonOf, runMain, scratchDirs } from './helpers/run.ts'

const PASSPHRASE_ENV = 'TZS_BACKUP_PASSPHRASE'
const PASSPHRASE = 'correct horse battery staple'
const OLD_WORKSPACE = 'C:/old/machine/workspace'
const NEW_WORKSPACE = 'C:/new/machine/workspace'

let scratch: ReturnType<typeof scratchDirs>
let stateDir: string
let restoreDir: string
let archive: string
let savedPassphrase: string | undefined

beforeEach(async () => {
  scratch = scratchDirs()
  stateDir = await scratch.create('backup-source')
  restoreDir = join(await scratch.create('backup-target-root'), 'restored')
  archive = join(stateDir, 'out', 'state.tzs-backup')
  savedPassphrase = process.env[PASSPHRASE_ENV]
  process.env[PASSPHRASE_ENV] = PASSPHRASE
  await writeFile(
    join(stateDir, 'config.json'),
    JSON.stringify({ workspace: OLD_WORKSPACE, label: 'keep me' }, null, 2),
    'utf8',
  )
  await mkdir(join(stateDir, 'sessions'), { recursive: true })
  await writeFile(join(stateDir, 'sessions', 'one.jsonl'), '{"type":"session"}\n', 'utf8')
})

afterEach(async () => {
  if (savedPassphrase === undefined) delete process.env[PASSPHRASE_ENV]
  else process.env[PASSPHRASE_ENV] = savedPassphrase
  await scratch.cleanup()
})

/** Create the archive the restore cases work from. */
async function makeArchive(): Promise<void> {
  const result = await runMain(['backup', '--out', archive, '--state-dir', stateDir, '--json'])
  expect(result.code).toBe(0)
}

describe('tzs backup', () => {
  it('writes an encrypted archive and reports what went in', async () => {
    const result = await runMain(['backup', '--out', archive, '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    expect(existsSync(archive)).toBe(true)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    expect(payload['outputPath']).toBe(archive)
    const files = (payload['manifest'] as { files: { path: string }[] }).files
    expect(files.map((file) => file.path)).toContain('config.json')
    // The archive is ciphertext, not a readable copy of the state directory.
    expect(await readFile(archive, 'utf8')).not.toContain(OLD_WORKSPACE)
  })

  it('accepts a positional output path', async () => {
    const positional = join(stateDir, 'positional.tzs-backup')

    const result = await runMain(['backup', positional, '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    expect(existsSync(positional)).toBe(true)
  })

  it('reads the passphrase from --passphrase-file', async () => {
    delete process.env[PASSPHRASE_ENV]
    const source = join(stateDir, 'passphrase.txt')
    await writeFile(source, `${PASSPHRASE}\n`, 'utf8')

    const result = await runMain(['backup', '--out', archive, '--state-dir', stateDir, '--passphrase-file', source])

    expect(result.code).toBe(0)
    expect(existsSync(archive)).toBe(true)
  })

  it('reads the passphrase from a custom --passphrase-env', async () => {
    delete process.env[PASSPHRASE_ENV]
    process.env['TZS_TEST_PASSPHRASE'] = PASSPHRASE
    try {
      const result = await runMain([
        'backup',
        '--out',
        archive,
        '--state-dir',
        stateDir,
        '--passphrase-env',
        'TZS_TEST_PASSPHRASE',
      ])
      expect(result.code).toBe(0)
    } finally {
      delete process.env['TZS_TEST_PASSPHRASE']
    }
  })

  it('refuses to run without any passphrase source', async () => {
    delete process.env[PASSPHRASE_ENV]

    const result = await runMain(['backup', '--out', archive, '--state-dir', stateDir])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('no passphrase')
    expect(result.stderr).toContain(PASSPHRASE_ENV)
    expect(result.stderr).not.toContain(PASSPHRASE)
  })

  it('reports an empty state directory as E29', async () => {
    const empty = await scratch.create('empty-state')

    const result = await runMain(['backup', '--out', archive, '--state-dir', empty, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E29)
    expect(existsSync(archive)).toBe(false)
  })
})

describe('tzs restore', () => {
  it('restores into another state directory and remaps the workspace path', async () => {
    await makeArchive()

    const result = await runMain([
      'restore',
      archive,
      '--target',
      restoreDir,
      '--map-workspace',
      `${OLD_WORKSPACE}=${NEW_WORKSPACE}`,
      '--json',
    ])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    expect(payload['restoredFiles']).toContain('config.json')
    const restored = JSON.parse(await readFile(join(restoreDir, 'config.json'), 'utf8')) as {
      workspace: string
      label: string
    }
    expect(restored.workspace).toBe(NEW_WORKSPACE)
    expect(restored.label).toBe('keep me')
    expect(await readFile(join(restoreDir, 'sessions', 'one.jsonl'), 'utf8')).toBe('{"type":"session"}\n')
  })

  it('warns about a workspace that is not on this machine', async () => {
    await makeArchive()

    const result = await runMain([
      'restore',
      archive,
      '--target',
      restoreDir,
      '--map-workspace',
      `${OLD_WORKSPACE}=${NEW_WORKSPACE}`,
      '--json',
    ])

    expect(result.code).toBe(0)
    // Naming a target that does not exist yet is a warning, never a failure.
    expect(jsonOf(result)['missingWorkspaces']).toEqual([NEW_WORKSPACE])
    expect(result.stderr).toContain('not on this machine')
  })

  it('keeps a safety copy of what it replaced', async () => {
    await makeArchive()

    const result = await runMain(['restore', archive, '--target', restoreDir, '--json'])

    expect(result.code).toBe(0)
    const safetyDir = String(jsonOf(result)['safetyDir'])
    expect(existsSync(safetyDir)).toBe(true)
  })

  it('leaves the target untouched under --dry-run', async () => {
    await makeArchive()

    const result = await runMain(['restore', archive, '--target', restoreDir, '--dry-run', '--json'])

    expect(result.code).toBe(0)
    expect(jsonOf(result)['dryRun']).toBe(true)
    expect(existsSync(join(restoreDir, 'config.json'))).toBe(false)
  })

  it('refuses a wrong passphrase as E29', async () => {
    await makeArchive()
    process.env[PASSPHRASE_ENV] = 'not the passphrase'

    const result = await runMain(['restore', archive, '--target', restoreDir, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E29)
    expect(existsSync(join(restoreDir, 'config.json'))).toBe(false)
  })

  it('refuses a tampered archive as E29', async () => {
    await makeArchive()
    const bytes = await readFile(archive)
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff
    await writeFile(archive, bytes)

    const result = await runMain(['restore', archive, '--target', restoreDir, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E29)
  })

  it('rejects a malformed --map-workspace and a missing archive argument', async () => {
    await makeArchive()

    const badMap = await runMain(['restore', archive, '--map-workspace', 'no-equals-sign', '--target', restoreDir])
    expect(badMap.code).toBe(2)
    expect(badMap.stderr).toContain('--map-workspace expects <old=new>')

    const noArchive = await runMain(['restore', '--target', restoreDir])
    expect(noArchive.code).toBe(2)
    expect(noArchive.stderr).toContain('an archive path is required')
  })
})

describe('tzs backup covers the desktop credential vault', () => {
  /** Write the account file `CredentialVault` writes, sealing `data` with the real OS backend. */
  async function writeVaultRecord(backend: OsSealBackend, accountId: string): Promise<string> {
    const secret = { apiKey: 'sk-s31-cli-fixture', baseUrl: 'http://127.0.0.1:1/v1' }
    const record = {
      schemaVersion: 1,
      accountId,
      provider: 'openai-compatible',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      data: JSON.parse(await backend.seal(JSON.stringify(secret))) as unknown,
    }
    const dir = join(stateDir, 'llm', 'our-free-model', 'vault')
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${accountId}.json`)
    await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    return JSON.stringify(secret)
  }

  it('seals a vault account without --credentials-file, and restores it for this machine', async () => {
    // The desktop Host keeps credentials in CredentialVault records, not in credentials.json:
    // a backup that only knows that one file silently loses every API key.
    const backend = await resolveOsSealBackend()
    if (!(await backend.isAvailable())) return
    const secret = await writeVaultRecord(backend, 'acct-s31')

    const backedUp = await runMain(['backup', '--out', archive, '--state-dir', stateDir, '--json'])
    expect(backedUp.code, backedUp.stderr).toBe(0)
    expect(jsonOf(backedUp)['sealedCredentialCount']).toBe(1)
    const files = (jsonOf(backedUp)['manifest'] as { files: { path: string }[] }).files
    expect(files.map((file) => file.path)).not.toContain('llm/our-free-model/vault/acct-s31.json')
    // The record travels inside the encrypted container, never as a loose file.
    expect(await readFile(archive, 'utf8')).not.toContain('sk-s31-cli-fixture')

    const restored = await runMain(['restore', archive, '--target', restoreDir, '--json'])
    expect(restored.code, restored.stderr).toBe(0)
    const store = join(restoreDir, 'llm', 'our-free-model', 'vault', 'acct-s31.json')
    const record = JSON.parse(await readFile(store, 'utf8')) as { accountId: string; data: unknown }
    expect(record.accountId).toBe('acct-s31')
    expect(await backend.unseal(JSON.stringify(record.data))).toBe(secret)
  })

  it('backs up only the file named by --credentials-file', async () => {
    const backend = await resolveOsSealBackend()
    if (!(await backend.isAvailable())) return
    await writeVaultRecord(backend, 'acct-s31')
    const pinned = join(stateDir, 'pinned', 'store.json')
    await mkdir(join(stateDir, 'pinned'), { recursive: true })
    await writeFile(
      pinned,
      JSON.stringify({ pinned: JSON.parse(await backend.seal(JSON.stringify({ apiKey: 'pinned-key' }))) }, null, 2),
      'utf8',
    )

    const backedUp = await runMain([
      'backup',
      '--out',
      archive,
      '--state-dir',
      stateDir,
      '--credentials-file',
      'pinned/store.json',
      '--json',
    ])

    expect(backedUp.code, backedUp.stderr).toBe(0)
    expect(jsonOf(backedUp)['sealedCredentialCount']).toBe(1)
    const restored = await runMain(['restore', archive, '--target', restoreDir, '--json'])
    expect(restored.code, restored.stderr).toBe(0)
    expect(existsSync(join(restoreDir, 'pinned', 'store.json'))).toBe(true)
    // The vault was not named, so it must not have been carried.
    expect(existsSync(join(restoreDir, 'llm', 'our-free-model', 'vault', 'acct-s31.json'))).toBe(false)
  })

  it('carries llm/.credentials.yaml the way LocalCredentialProvider writes it', async () => {
    const backend = await resolveOsSealBackend()
    if (!(await backend.isAvailable())) return
    const scalar = async (plaintext: string): Promise<string> =>
      `tzs-sealed:${Buffer.from(await backend.seal(plaintext), 'utf8').toString('base64')}`
    const document = [
      'version: 1',
      'refs:',
      `  OPENAI_API_KEY: ${await scalar('sk-s31-yaml-cli-ref')}`,
      'records:',
      `  desktop/s31: ${await scalar(JSON.stringify({ kind: 'api-key', key: 'sk-s31-yaml-cli-record' }))}`,
      '',
    ].join('\n')
    await mkdir(join(stateDir, 'llm'), { recursive: true })
    const documentPath = join(stateDir, 'llm', '.credentials.yaml')
    await writeFile(documentPath, document, 'utf8')

    const backedUp = await runMain(['backup', '--out', archive, '--state-dir', stateDir, '--json'])
    expect(backedUp.code, backedUp.stderr).toBe(0)
    expect(jsonOf(backedUp)['sealedCredentialCount']).toBe(2)
    const text = await readFile(archive, 'utf8')
    expect(text).not.toContain('sk-s31-yaml-cli-ref')
    expect(text).not.toContain('sk-s31-yaml-cli-record')

    const restored = await runMain(['restore', archive, '--target', restoreDir, '--json'])
    expect(restored.code, restored.stderr).toBe(0)
    const out = await readFile(join(restoreDir, 'llm', '.credentials.yaml'), 'utf8')
    expect(out.startsWith('version: 1\nrefs:\n')).toBe(true)
    expect(out).toContain('  desktop/s31: tzs-sealed:')
    const scalars = out
      .split('\n')
      .filter((line) => line.includes('tzs-sealed:'))
      .map((line) => line.slice(line.indexOf('tzs-sealed:') + 'tzs-sealed:'.length))
    const plaintexts = await Promise.all(
      scalars.map((value) => backend.unseal(Buffer.from(value, 'base64').toString('utf8'))),
    )
    expect(plaintexts).toStrictEqual([
      'sk-s31-yaml-cli-ref',
      JSON.stringify({ kind: 'api-key', key: 'sk-s31-yaml-cli-record' }),
    ])
  })
})

describe('a credential path named on the command line is always validated', () => {
  it('refuses a path that escapes the state directory, in text and in --json mode', async () => {
    const escaping = ['backup', '--out', archive, '--state-dir', stateDir, '--credentials-file', '../escape.json']

    const asText = await runMain(escaping)
    expect(asText.code).toBe(1)
    expect(asText.stderr).toContain('unsafe')
    expect(existsSync(archive)).toBe(false)

    const asJson = await runMain([...escaping, '--json'])
    expect(asJson.code).toBe(1)
    expect(jsonOf(asJson)).toMatchObject({ ok: false, code: V03_ERROR_CODES.E29 })
    expect(existsSync(archive)).toBe(false)
  })

  it('leaves an existing archive untouched when the named path is refused', async () => {
    await mkdir(join(stateDir, 'out'), { recursive: true })
    await writeFile(archive, 'previous archive contents', 'utf8')

    const result = await runMain([
      'backup',
      '--out',
      archive,
      '--state-dir',
      stateDir,
      '--credentials-file',
      '../escape.json',
    ])

    expect(result.code).toBe(1)
    expect(await readFile(archive, 'utf8')).toBe('previous archive contents')
  })

  it('refuses a named credentials file that is not in the state directory', async () => {
    const result = await runMain([
      'backup',
      '--out',
      archive,
      '--state-dir',
      stateDir,
      '--credentials-file',
      'pinned/missing.json',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(jsonOf(result)).toMatchObject({ ok: false, code: V03_ERROR_CODES.E29 })
    expect(existsSync(archive)).toBe(false)
  })

  it('tells the caller a valid named file was skipped when this machine cannot seal', async () => {
    const backend = await resolveOsSealBackend()
    // With a real OS seal available the CLI does carry the file, so the gap this guards
    // against only exists where sealing is unavailable — the Linux runners.
    if (await backend.isAvailable()) return
    // Written by hand: an envelope shape, without any sealing backend to seal it with.
    await writeFile(
      join(stateDir, 'named.json'),
      JSON.stringify({
        api: {
          format: 'tzs-os-sealed/v1',
          backend: 'win32-dpapi',
          keyScope: 'current-user',
          payloadBase64: 'AA==',
          sealedAt: '2026-01-01T00:00:00.000Z',
        },
      }),
      'utf8',
    )

    const result = await runMain([
      'backup',
      '--out',
      archive,
      '--state-dir',
      stateDir,
      '--credentials-file',
      'named.json',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(jsonOf(result)).toMatchObject({ ok: false, code: V03_ERROR_CODES.E18 })
    expect(existsSync(archive)).toBe(false)
  })
})
