// reuse-exempt: Exercises the built CLI against isolated state and Session v4 fixtures.
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { resolveOsSealBackend } from '@tzs/credentials-os-seal'
import { DatabaseSync } from 'node:sqlite'
import { lockDirectory } from '@tzs/orchestration-store'
import { jsonOf, scratchDirs } from './helpers/run.ts'

const root = resolve(import.meta.dirname, '../../..')
const bin = join(root, 'apps/cli/lib/bin.js')
const passphrase = 'fixture backup passphrase'

function cli(args: readonly string[], password = passphrase) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done, reject) => {
    execFile(process.execPath, [bin, ...args, '--json'], {
      cwd: root,
      env: { ...process.env, TZS_BACKUP_PASSPHRASE: password },
      timeout: 30_000,
    }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== 'number') {
        reject(error)
        return
      }
      done({ code: error?.code as number | undefined ?? 0, stdout, stderr })
    })
  })
}

async function scratch(prefix: string) {
  const dirs = scratchDirs()
  onTestFinished(dirs.cleanup)
  return await dirs.create(prefix)
}

it('S: backs up, refuses a busy database and invalid archives, then remaps and reseals', async () => {
  const dir = await scratch('v03-backup')
  const source = join(dir, 'source')
  const target = join(dir, 'target')
  const workspace = join(dir, 'workspace')
  const archive = join(dir, 'state.tzs-backup')
  const oldWorkspace = 'C:/previous-machine/workspace'
  const original = JSON.stringify({ workspace: oldWorkspace })
  const previous = '{"label":"existing target"}'
  await Promise.all([source, target, workspace].map(path => mkdir(path)))
  await writeFile(join(source, 'config.json'), original)
  await writeFile(join(target, 'config.json'), previous)

  for (const [path, label] of [[source, 'source'], [target, 'target']] as const) {
    const db = new DatabaseSync(join(path, 'autoloop.sqlite'))
    try {
      db.exec('CREATE TABLE notes (label TEXT)')
      db.prepare('INSERT INTO notes VALUES (?)').run(label)
    } finally {
      db.close()
    }
  }

  const backend = await resolveOsSealBackend()
  const available = await backend.isAvailable()
  const credential = 'sealed E2E fixture'
  const sealed = available ? await backend.seal(credential) : undefined
  if (sealed !== undefined) {
    await writeFile(join(source, 'credentials.json'), JSON.stringify({ fixture: JSON.parse(sealed) }))
  }
  const backedUp = await cli(['backup', archive, '--state-dir', source])
  expect(backedUp.code, backedUp.stderr).toBe(0)
  expect(jsonOf(backedUp)).toMatchObject({ sealedCredentialCount: available ? 1 : 0 })
  const bytes = await readFile(archive)
  expect(bytes.includes(oldWorkspace)).toBe(false)
  expect(bytes.includes(credential)).toBe(false)

  const restore = (input: string) => ['restore', input, '--target', target, '--map-workspace', oldWorkspace + '=' + workspace]
  const refused = async (result: Awaited<ReturnType<typeof cli>>) => {
    expect(result.code, result.stderr || result.stdout).toBe(1)
    expect(jsonOf(result)).toMatchObject({ code: V03_ERROR_CODES.E29 })
    expect(await readFile(join(target, 'config.json'), 'utf8')).toBe(previous)
  }
  const directoryLock = await lockDirectory(target)
  try {
    await refused(await cli(restore(archive)))
  } finally {
    await directoryLock.release()
  }

  const lock = new DatabaseSync(join(target, 'autoloop.sqlite'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
    await refused(await cli(restore(archive)))
  } finally {
    lock.close()
  }

  await refused(await cli(restore(archive), 'wrong passphrase'))
  const corrupt = join(dir, 'corrupt.tzs-backup')
  bytes[bytes.length - 1] = bytes.at(-1)! ^ 0xff
  await writeFile(corrupt, bytes)
  await refused(await cli(restore(corrupt)))

  const beforeDryRun = await readdir(target)
  const dryRun = await cli([...restore(archive), '--dry-run'])
  expect(dryRun.code, dryRun.stderr).toBe(0)
  expect(jsonOf(dryRun)).toMatchObject({ dryRun: true, missingWorkspaces: [] })
  expect(await readdir(target)).toEqual(beforeDryRun)
  expect(await readFile(join(target, 'config.json'), 'utf8')).toBe(previous)

  const written = await cli(restore(archive))
  expect(written.code, written.stderr).toBe(0)
  const data = jsonOf(written)
  expect(await readFile(join(String(data['safetyDir']), 'config.json'), 'utf8')).toBe(previous)
  expect(JSON.parse(await readFile(join(target, 'config.json'), 'utf8'))).toEqual({ workspace })
  if (sealed === undefined) {
    expect(await readdir(target)).not.toContain('credentials.json')
  } else {
    const raw = await readFile(join(target, 'credentials.json'), 'utf8')
    expect(raw).not.toContain(credential)
    const restored = JSON.stringify(JSON.parse(raw).fixture)
    expect(JSON.parse(restored).payloadBase64).not.toBe(JSON.parse(sealed).payloadBase64)
    expect(await backend.unseal(restored)).toBe(credential)
  }
})

it('R: exports a diagnostic ZIP and leaves no archive on E28', async () => {
  const dir = await scratch('v03-doctor')
  const output = join(dir, 'doctor.zip')
  const result = await cli(['doctor', '--state-dir', dir, '--bundle', output])
  expect(result.code, result.stderr).toBe(0)
  expect((await readFile(output)).subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 3, 4]))
  const synthetic = 'fA3kV0sLhW2tG8cPuN4mXe6bQ9iRjY7zD5oH1KqS'
  await mkdir(join(dir, 'profiles', synthetic), { recursive: true })
  const refused = await cli(['doctor', '--state-dir', dir, '--bundle', join(dir, 'refused.zip')])
  expect(refused.code, refused.stderr).toBe(1)
  expect(jsonOf(refused)).toMatchObject({ code: V03_ERROR_CODES.E28 })
  expect(refused.stdout + refused.stderr).not.toContain(synthetic)
  expect(await readdir(dir)).toEqual(['doctor.zip', 'profiles'])
})

it('T: exports, replays five turns offline and flags increased token use', async () => {
  const dir = await scratch('v03-eval')
  const log = join(dir, 'session.jsonl')
  const cases = join(dir, 'cases')
  const baseline = join(dir, 'baseline.json')
  const current = join(dir, 'current.json')
  const events = [
    { type: 'session', version: 4, id: 'fixture-eval' },
    ...Array.from({ length: 5 }, (_, i) => {
      const turn = i + 1
      return [
        { type: 'turn/start', data: { turn } },
        { type: 'user/message', data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the fixture ' + turn }] } },
        { type: 'assistant/message', data: { turn, message: { content: [{ type: 'tool-call', name: 'read_file', arguments: { path: 'note.txt' } }] } } },
        { type: 'tool/call', data: { turn, name: 'read_file', callId: 'read-' + turn, arguments: { path: 'note.txt' } } },
        { type: 'tool/result', data: { turn, message: { toolCallId: 'read-' + turn, content: [{ type: 'text', text: 'fixture' }] } } },
        { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: 'Read complete.' }] }, usage: { totalTokens: 120 } } },
      ]
    }).flat(),
  ]
  await writeFile(log, events.map(event => JSON.stringify(event)).join('\n') + '\n')
  const exported = await cli(['eval', 'export', log, '--out', cases])
  expect(exported.code, exported.stderr).toBe(0)
  expect(jsonOf(exported)).toMatchObject({ cases: 5 })
  const replayed = await cli(['eval', 'run', cases, '--out', baseline])
  expect(replayed.code, replayed.stderr || replayed.stdout).toBe(0)
  const report = JSON.parse(await readFile(baseline, 'utf8')) as { cases: { status: string; tokens: number }[] }
  expect(report.cases.map(item => item.status)).toEqual(Array(5).fill('pass'))
  const first = report.cases[0]!
  first.tokens = Math.max(first.tokens * 3, 1000)
  await writeFile(current, JSON.stringify(report))
  const diff = await cli(['eval', 'diff', baseline, current])
  expect(diff.code, diff.stderr || diff.stdout).toBe(1)
  expect(jsonOf(diff)).toMatchObject({ code: V03_ERROR_CODES.E30 })
})
