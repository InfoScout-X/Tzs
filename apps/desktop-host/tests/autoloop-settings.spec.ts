// reuse-exempt: Tests managed Autoloop settings, safe CLI probing, and real file-lock lifecycle.
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { withFileLock } from '@tzs/atomic-write'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createAutoloopSettings, parseManagedAutoloopConfig, type LarkCliApproval } from '../src/autoloop-settings.ts'

const { execute } = vi.hoisted(() => ({ execute: vi.fn<(binary: string, args: string[]) => Promise<{ stdout: string }>>() }))
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(() => { throw new Error('Unexpected invocation') }, { [promisify.custom]: execute }) }
})

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), 'tzs-autoloop-settings-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

function example(workspaceDir: string) {
  return {
    enabled: true, workspaceDir,
    feishu: { enabled: false, userId: '', answerers: [] },
    rules: [
      { enabled: false, name: 'morning', when: { cron: '0 9 * * *', timeZone: 'Asia/Shanghai' }, prompt: 'Summarize the workspace' },
      { enabled: true, name: 'issue', when: { source: 'feishu', type: 'issue.comment' }, prompt: 'Read the event' },
    ],
  }
}

async function manager(root: string, explicit?: string, approval = (): LarkCliApproval | undefined => undefined) {
  const instance = await createAutoloopSettings(root, root, explicit, () => async () => {
    throw new Error('No real dispatch in settings tests')
  }, () => {}, approval)
  const settings = instance.settings!
  onTestFinished(() => instance.close())
  return { instance, settings }
}

it('defaults to off and validates, persists, and reloads the managed document', async () => {
  const root = await scratch()
  const { instance, settings } = await manager(root)
  const before = await settings.get()
  expect(before).toMatchObject({ feishu: 'off', readOnly: false, config: { enabled: false, workspaceDir: '' } })
  const file = join(root, 'autoloop-config.json')
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
  const config = example(root)
  const saved = await settings.put(config)
  expect(saved).toMatchObject({ config, feishu: 'off', readOnly: false })
  const stored = await readFile(file, 'utf8')
  for (const invalid of [
    { ...config, workspaceDir: '' },
    { ...config, workspaceDir: '../outside' },
    { ...config, workspaceDir: join(root, 'missing-directory') },
    { ...config, feishu: { ...config.feishu, enabled: true, userId: '' } },
    { ...config, feishu: { ...config.feishu, token: 'secret-that-must-not-echo' } },
    { ...config, rules: [{ ...config.rules[0], when: { cron: '99 * * * *', timeZone: 'UTC' } }] },
    { ...config, rules: [{ ...config.rules[0], when: { cron: '0 * * * *', timeZone: 'No/Such' } }] },
  ]) {
    await expect(settings.put(invalid)).rejects.toMatchObject({ code: 'invalid-params' })
    expect(await readFile(file, 'utf8')).toBe(stored)
  }
  await instance.close()
  const restarted = await manager(root)
  expect(await restarted.settings.get()).toMatchObject({ config })
})

it('does not use stored managed settings when explicitly launched with a legacy file', async () => {
  const root = await scratch()
  const legacy = join(root, 'manual.json')
  await writeFile(join(root, 'autoloop-config.json'), JSON.stringify(example(root)))
  await writeFile(legacy, JSON.stringify({ enabled: false, workspaceDir: '.', feishu:
    { userId: 'ou_test', answerers: ['ou_test'], note: 'unrecognized legacy data' } }))
  const { settings } = await manager(root, legacy)
  const view = await settings.get()
  expect(view).toMatchObject({ readOnly: true, config: { enabled: false, feishu: { userId: 'ou_test' } } })
  expect(JSON.stringify(view)).not.toContain('unrecognized legacy data')
  await expect(settings.put(example(root))).rejects.toMatchObject({ code: 'conflict' })
})

it('requires a matching Shell pin, rechecks bytes, reports fixed probes, and never exposes CLI credentials', async () => {
  const root = await scratch()
  const binary = join(root, process.platform === 'win32' ? 'isolated-cli.exe' : 'isolated-cli')
  const bytes = 'fixture completely mocked at the process boundary'
  await writeFile(binary, bytes)
  await chmod(binary, 0o700)
  execute.mockClear()
  const approvals: { current?: LarkCliApproval } = {}
  const { instance, settings } = await manager(root, undefined, () => approvals.current)
  const probe = () => settings.probe({ larkCliPath: binary })
  expect(await probe()).toEqual({ available: false, eventConsume: false, authenticated: false, reason: 'unapproved' })
  expect(execute).not.toHaveBeenCalled()
  approvals.current = { path: binary, sha256: createHash('sha256').update(bytes).digest('hex') }
  instance.refreshCliApproval()
  execute.mockImplementation(async (_binary, args) => {
    if (args[0] === '--version') return { stdout: 'lark-cli version 1.0.99\n' }
    if (args[0] === 'event') return { stdout: 'Usage:\n  lark-cli event consume <EventKey> [flags]\n' }
    return { stdout: JSON.stringify({ appSecret: 'never-expose', identities: { bot: { available: true, status: 'ready' } } }) }
  })
  expect(await probe()).toEqual({ available: true, version: '1.0.99', eventConsume: true, authenticated: true })
  expect(execute.mock.calls.map(call => call[1])).toEqual(expect.arrayContaining([
    ['--version'], ['event', 'consume', '--help'], ['auth', 'status', '--json'],
  ]))
  expect(execute.mock.calls.every(call => call[0] === binary)).toBe(true)
  await writeFile(binary, 'replaced!')
  execute.mockClear()
  expect(await probe()).toMatchObject({ reason: 'unapproved' })
  expect(execute).not.toHaveBeenCalled()
})

it('releases the Feishu lock before reacquiring it and leaves no lock when turned off', async () => {
  const root = await scratch()
  const local = join(root, process.platform === 'win32' ? 'unlaunchable.exe' : 'unlaunchable')
  await writeFile(local, 'not a real CLI')
  await chmod(local, 0o700)
  const approval = { path: await import('node:fs/promises').then(fs => fs.realpath(local)),
    sha256: createHash('sha256').update('not a real CLI').digest('hex') }
  const { settings } = await manager(root, undefined, () => approval)
  const lock = join(root, 'autoloop-feishu')
  const config = { ...example(root), feishu: { enabled: true, userId: 'ou_test', answerers: ['ou_test'], larkCliPath: approval.path } }
  await settings.put(config)
  const before = await readFile(lock + '.lock', 'utf8')
  expect(before.trim()).toBe(String(process.pid))
  await expect(withFileLock(lock, async () => {}, { waitMs: 0 })).rejects.toMatchObject({ code: 'FILE_LOCK_TIMEOUT' })
  await settings.put({ ...config, feishu: { ...config.feishu, answerers: ['ou_second'] } })
  expect(await readFile(lock + '.lock', 'utf8')).toBe(before)
  await writeFile(local, 'CLI changed after enable')
  await settings.put({ ...config, enabled: false })
  await expect(stat(lock + '.lock')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await settings.get()).toMatchObject({ feishu: 'off' })
})

it('strictly rejects traversal-shaped rule names and legacy outbound fields from the managed schema', async () => {
  const config = example(await scratch())
  for (const rule of [{ ...config.rules[0], name: '../escape' }, { ...config.rules[0], agent: 'other' }]) {
    expect(() => parseManagedAutoloopConfig({ ...config, rules: [rule] })).toThrow()
  }
})
