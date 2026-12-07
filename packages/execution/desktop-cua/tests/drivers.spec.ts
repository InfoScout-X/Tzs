// reuse-exempt: 用受控子进程与协议样例检验驱动适配，测试不操作日常桌面。
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { expect, it } from 'vitest'
import {
  AgentDesktopCliDriver, MockDesktopUiaDriver, selectDesktopUiaDriver, Win32UiaDriver,
  type DesktopProcessRunner, type ProcessRequest,
} from '../src/index.ts'
import { runDesktopProcess } from '../src/process.ts'
import { displays, node, target, windowOf } from './fixture.ts'

function ok(data: unknown = {}): { status: number; output: string } {
  return { status: 0, output: JSON.stringify({ ok: true, data }) }
}

it('reports a missing CLI executable and can fall back to a trusted platform driver', async () => {
  const executable = join(tmpdir(), `missing-agent-desktop-${randomUUID()}`)
  const guardDriver = new MockDesktopUiaDriver({ displays, windows: [windowOf()] })
  const signal = new AbortController().signal
  const cli = new AgentDesktopCliDriver({ executable, guardDriver })
  await expect(cli.probe(signal)).rejects.toMatchObject({ code: 'CUA_KILLED_OR_DENIED', reason: 'driver-unavailable' })
  await expect(selectDesktopUiaDriver(signal, { executable, guardDriver })).resolves.toBe(guardDriver)
})

it('force-terminates a running CLI process through AbortSignal', async () => {
  let running: (() => void) | undefined
  const spawned = new Promise<void>(resolve => { running = resolve })
  const runner: DesktopProcessRunner = request => {
    const result = runDesktopProcess({
      ...request, executable: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    })
    running?.()
    return result
  }
  const cli = new AgentDesktopCliDriver({ runner })
  const abort = new AbortController()
  const result = cli.probe(abort.signal).catch((error: unknown) => error)
  await spawned
  abort.abort(new Error('hidden abort reason'))
  const error = await result
  expect(error).toMatchObject({ reason: 'killed' })
  expect(inspect(error, { showHidden: true })).not.toContain('hidden abort reason')
})

it('binds the CLI ref to a verified snapshot and keeps typeText out of arguments', async () => {
  const button = node('button')
  const guardDriver = new MockDesktopUiaDriver({ displays, windows: [windowOf(target, [button])] })
  const requests: ProcessRequest[] = []
  const runner: DesktopProcessRunner = async request => {
    requests.push(request)
    if (request.args[0] === 'snapshot') return ok({
      snapshot_id: 'abc', window: { id: 'w-42' }, complete: true,
      tree: { role: 'window', children: [{ native_id: 'button', ref_id: '@abc:e2', bounds: button.bounds }] },
    })
    return ok()
  }
  const cli = new AgentDesktopCliDriver({ runner, guardDriver })
  const signal = new AbortController().signal
  const text = '文字 & $secret; --other'
  await cli.perform(target, { kind: 'typeText', element: button, text }, signal)
  expect(requests.map(request => request.args)).toEqual([
    ['version'], ['snapshot', '--window-id', 'w-42', '--include-bounds', '--max-depth', '8'], ['type', '@abc:e2', '--stdin'],
  ])
  expect(requests[2]?.input).toBe(text)
  expect(guardDriver.actions).toHaveLength(0)
})

it('rejects a CLI snapshot belonging to another window before any input', async () => {
  const guardDriver = new MockDesktopUiaDriver({ displays, windows: [windowOf()] })
  const calls: string[] = []
  const cli = new AgentDesktopCliDriver({
    guardDriver, runner: async request => {
      calls.push(request.args[0] ?? '')
      return ok({ window: { id: 'w-43' }, complete: true })
    },
  })
  await expect(cli.perform(target, { kind: 'typeText', element: node('button'), text: 'secret' }, new AbortController().signal))
    .rejects.toMatchObject({ reason: 'target-denied' })
  expect(calls).toEqual(['version', 'snapshot'])
  expect(guardDriver.actions).toHaveLength(0)
})

it('serializes Windows targets and input as JSON stdin and keeps the PowerShell command fixed', async () => {
  const frames: ProcessRequest[] = []
  const runner: DesktopProcessRunner = async request => { frames.push(request); return ok() }
  const driver = new Win32UiaDriver({ platform: 'win32', runner })
  const signal = new AbortController().signal
  const text = 'input with "quotes"; $literal\n中文 & |'
  const title = 'Window "title"; $literal'
  await driver.perform({ ...target, windowTitle: title }, { kind: 'typeText', text }, signal)
  await driver.perform(target, { kind: 'pressKey', key: 'Enter' }, signal)
  expect(frames).toHaveLength(2)
  const first = frames[0]
  const second = frames[1]
  expect(first?.args).toEqual(second?.args)
  expect(first?.args).toEqual(expect.arrayContaining(['-NoProfile', '-NonInteractive']))
  const script = first?.args.at(-1) ?? ''
  expect(script).toContain('ConvertFrom-Json')
  expect(script).toContain('SendInput')
  expect(script).not.toContain(title)
  expect(script).not.toContain(text)
  expect(JSON.parse(first?.input ?? '')).toEqual({
    operation: 'perform', target: {
      windowHandle: '42', processName: 'editor', windowTitle: title, processId: 101,
    },
    action: { kind: 'typeText', text },
  })
  expect(JSON.parse(second?.input ?? '')).toMatchObject({ action: { kind: 'pressKey', virtualKey: 13 } })
})

it('lists through the trusted Windows inventory protocol with no target or CLI request', async () => {
  const requests: ProcessRequest[] = []
  const guard = new Win32UiaDriver({ platform: 'win32', runner: async request => {
    requests.push(request)
    return ok([target])
  } })
  const cli = new AgentDesktopCliDriver({ guardDriver: guard, runner: () => {
    throw new Error('Discovery must not use the external CLI')
  } })
  const signal = new AbortController().signal
  await expect(cli.listWindows(signal)).resolves.toEqual([target])
  expect(requests).toHaveLength(1)
  expect(JSON.parse(requests[0]?.input ?? '')).toEqual({ operation: 'list' })
  expect(requests[0]?.args.at(-1)).toContain('EnumWindows')
})

it('does not spawn PowerShell on non-Windows and sanitizes native failures', async () => {
  let called = false
  const runner: DesktopProcessRunner = async () => {
    called = true
    throw new Error('private data from native host')
  }
  const signal = new AbortController().signal
  const other = new Win32UiaDriver({ platform: 'linux', runner })
  await expect(other.observe(target, signal)).rejects.toMatchObject({ reason: 'driver-unavailable' })
  expect(called).toBe(false)
  const win = new Win32UiaDriver({ platform: 'win32', runner })
  const error = await win.observe(target, signal).catch((failure: unknown) => failure)
  expect(error).toMatchObject({ reason: 'driver-unavailable' })
  expect(inspect(error, { showHidden: true })).not.toContain('private data')
})
