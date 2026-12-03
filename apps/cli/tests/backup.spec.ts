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

  it('refuses a --credentials path that leaves the state directory', async () => {
    const result = await runMain([
      'backup',
      '--out',
      archive,
      '--state-dir',
      stateDir,
      '--credentials',
      '../escaped',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E29)
    // The flag reaches the collector: the path is rejected as unsafe, not ignored.
    expect(String(jsonOf(result)['error'])).toContain('unsafe')
    expect(existsSync(archive)).toBe(false)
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
