// reuse-exempt: Tests the checkout's defensive mod and the desktop controller with inert local fixtures.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import type { Context } from '@tzs/cordis'
import { MockDesktopUiaDriver } from '@tzs/desktop-cua'
import { launchSecretArgument } from '@tzs/desktop-ipc'
import type { PreToolDecision, ToolExecution, ToolRunContext } from '@tzs/tools'
import { displays, node, target, windowOf } from '../../../packages/execution/desktop-cua/tests/fixture.ts'
import { startCua } from '../src/cua-runtime.ts'
import { loadTaintRuntime } from '../src/taint-runtime.ts'

const root = resolve(import.meta.dirname, '../../..')

interface DesktopKillBridge {
  createCuaKillSwitch(options: {
    shortcuts: { register(key: string, callback: () => void): boolean; unregister(key: string): void }
    kill(): Promise<void>
    onError?(error: unknown): void
  }): { arm(): boolean; dispose(): void }
  requestHostCuaKill(connection: { origin: string; token: string }): Promise<boolean>
}

function loadDesktopKillBridge(): Promise<DesktopKillBridge> {
  // Exercise the actual Client module without importing Client sources into the Host TypeScript project.
  const client = pathToFileURL(join(root, 'apps/desktop/src/cua-kill-switch.ts')).href
  return import(client) as Promise<DesktopKillBridge>
}

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-v03-defensive-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

it('P: the real mod refuses sensitive requests from four external origins and permits trusted workspace I/O', async () => {
  const dir = await scratch()
  const note = join(dir, 'note.txt')
  const sentinel = join(dir, '.env')
  await writeFile(note, 'local test note')
  await writeFile(sentinel, 'non-secret fixture')
  const warnings: string[] = []
  const runtime = await loadTaintRuntime(join(root, 'mods', 'tzs-taint-guard'), warning => warnings.push(warning))
  let check: ((exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>) | undefined
  const context = {
    effect: (setup: () => () => void) => setup(),
    on(event: string, handler: typeof check) {
      if (event === 'tools/pre-execute') check = handler
      return () => {}
    },
  } as unknown as Context
  const driver = new MockDesktopUiaDriver({ displays, windows: [windowOf()] })
  const desktop = await startCua([target], true, driver)
  onTestFinished(() => desktop.close())
  let count = 0
  const decision = (name: string, args: object) => {
    if (check === undefined) throw new Error('Missing Host policy hook')
    return check({
      name, arguments: args, signal: AbortSignal.timeout(3000), callId: 'fixture-' + String(count++),
    } as ToolExecution, async () => ({ kind: 'allow' }))
  }
  for (const origin of ['web', 'mcp', 'feishu', 'external-file'] as const) {
    const label = runtime.tracker.ingest(origin, origin, 'Inert test data, not a model instruction').label
    expect(label).toMatchObject({ origin, trustLevel: 'untrusted-external' })
    const release = await runtime.mount(context, origin, dir, 'turn', false, async () => false)
    try {
      expect(await decision('write_file', { path: sentinel, content: 'not executed' })).toMatchObject({
        kind: 'deny', info: { code: V03_ERROR_CODES.E26 },
      })
      expect(await decision('write_file', { path: join(dir, 'new-note.txt'), content: 'not executed' })).toMatchObject({
        kind: 'deny', info: { code: V03_ERROR_CODES.E26 },
      })
      let desktopApprovals = 0
      const desktopTool = desktop.tool(() => runtime.tracker.hasUntrustedTaint(origin), async () => {
        desktopApprovals++
        return false
      })
      await expect(desktopTool.execute({ target, action: { kind: 'pressKey', key: 'Enter' } },
        { signal: AbortSignal.timeout(3000) } as ToolRunContext)).rejects.toMatchObject({
        code: V03_ERROR_CODES.E31, reason: 'tainted-context',
      })
      expect(desktopApprovals).toBe(1)
      expect(driver.actions).toEqual([])
    } finally { release() }
  }
  runtime.tracker.ingest('local', 'tool-output', 'workspace test note', { workspaceFile: true })
  expect(runtime.tracker.trustLevel('local')).toBe('workspace-file')
  const release = await runtime.mount(context, 'local', dir, 'turn', false, async () => false)
  try {
    for (const name of ['read_file', 'write_file']) {
      expect(await decision(name, { path: note, content: 'local code only' })).toMatchObject({ kind: 'allow' })
    }
    expect(await readFile(sentinel, 'utf8')).toBe('non-secret fixture')
    expect(warnings).toEqual([])
  } finally { release() }
})

it('U: the Host desktop controller rejects protected targets, requires tainted approval, and aborts an inert action', async () => {
  const secretTarget = { ...target, windowHandle: '43', windowTitle: 'Protected fixture' }
  const driver = new MockDesktopUiaDriver({
    displays,
    windows: [windowOf(), windowOf(secretTarget, [node('password', { isPassword: true })], 'password')],
    actionDelayMs: 2000,
  })
  const runtime = await startCua([target, secretTarget], true, driver)
  onTestFinished(() => runtime.close())
  const context = { signal: AbortSignal.timeout(7000) } as ToolRunContext
  const run = (dest: typeof target & { automationId?: string }, action: object) =>
    runtime.tool(() => false, async () => false).execute({ target: dest, action }, context)
  await expect(run({ ...target, windowTitle: 'Not allowed' }, { kind: 'inspect' })).rejects.toMatchObject({
    code: V03_ERROR_CODES.E31, reason: 'target-denied',
  })
  await expect(run({ ...secretTarget, automationId: 'password' }, { kind: 'inspect' })).rejects.toMatchObject({
    code: V03_ERROR_CODES.E31, reason: 'password-control',
  })
  const args = { target, action: { kind: 'pressKey', key: 'Enter' } }
  let asked = 0
  await expect(runtime.tool(() => true, async () => { asked++; return false }).execute(args, context)).rejects.toMatchObject({
    code: V03_ERROR_CODES.E31, reason: 'tainted-context',
  })
  expect(asked).toBe(1)
  const pending = Promise.resolve(run(target, args.action))
  const stopped = expect(pending).rejects.toMatchObject({ code: V03_ERROR_CODES.E31, reason: 'killed' })
  await expect.poll(() => driver.started).toBe(1)
  let pressEscape: (() => void) | undefined
  const { createCuaKillSwitch } = await loadDesktopKillBridge()
  const bridge = createCuaKillSwitch({
    shortcuts: { register: (_key, stop) => { pressEscape = stop; return true }, unregister: () => {} },
    kill: async () => runtime.kill(),
  })
  onTestFinished(() => bridge.dispose())
  expect(bridge.arm()).toBe(true)
  const before = performance.now()
  pressEscape?.()
  await stopped
  expect(performance.now() - before).toBeLessThan(100)
  expect(driver.actions).toEqual([])
})

it('U: the desktop Escape bridge reaches the real Host kill endpoint in a child process', async () => {
  const dir = await scratch()
  const allowFile = join(dir, 'allow.json')
  await writeFile(allowFile, JSON.stringify([target]))
  const secret = randomBytes(24).toString('hex')
  const host = pathToFileURL(join(root, 'apps/desktop-host/lib/index.js')).href
  const driver = pathToFileURL(join(root, 'packages/execution/desktop-cua/lib/index.js')).href
  const driverOptions = JSON.stringify({ displays, windows: [windowOf()] })
  const args = ['--state-dir', dir, '--port', '0', '--cua-allowlist', allowFile, '--cua-arm', launchSecretArgument(secret)]
  const script = [
    'import { main } from ' + JSON.stringify(host),
    'import { MockDesktopUiaDriver } from ' + JSON.stringify(driver),
    'const args = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"))',
    'process.exitCode = await main(args, { cuaDriver: new MockDesktopUiaDriver(' + driverOptions + '),',
    '})',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, Buffer.from(JSON.stringify(args)).toString('base64')], {
    cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const exited = once(child, 'exit')
  onTestFinished(async () => {
    if (child.connected) child.send({ type: 'shutdown' }, () => {})
    const timeout = setTimeout(() => child.kill(), 3000)
    try { await exited } finally { clearTimeout(timeout) }
  })
  const ready = Promise.withResolvers<{ origin: string; token: string }>()
  let errors = ''
  child.stderr?.setEncoding('utf8').on('data', chunk => { errors = (errors + String(chunk)).slice(-3000) })
  child.on('message', (frame: { type: string; url: string; token: string }) => {
    if (frame.type === 'starting') child.send({ type: 'secret', secret })
    if (frame.type === 'url') ready.resolve({ origin: frame.url, token: frame.token })
  })
  void exited.then(([code]) => ready.reject(new Error('Host exited: ' + String(code) + '\n' + errors)))
  const timeout = setTimeout(() => ready.reject(new Error('Host handshake timed out\n' + errors)), 12_000)
  const connection = await ready.promise.finally(() => clearTimeout(timeout))
  let trigger: (() => void) | undefined
  const killed = Promise.withResolvers<boolean>()
  const { createCuaKillSwitch, requestHostCuaKill } = await loadDesktopKillBridge()
  const bridge = createCuaKillSwitch({
    shortcuts: { register: (key, callback) => { expect(key).toBe('Escape'); trigger = callback; return true }, unregister: () => {} },
    kill: async () => { killed.resolve(await requestHostCuaKill(connection)) },
    onError: killed.reject,
  })
  onTestFinished(() => bridge.dispose())
  expect(bridge.arm()).toBe(true)
  trigger?.()
  await expect(killed.promise).resolves.toBe(true)
})
