/**
 * 复用形态: F2 | 来源: packages/platform/desktop-ipc:src/supervisor.ts:107
 * Exercise the packaged Host through the production supervisor and child adapter.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { abandonedLockDelay, createHostChannel, createHostTimers } from '../src/crash-recovery.ts'
import type { HostToShellMessage } from '../src/windows.ts'

type Ready = Omit<Extract<HostToShellMessage, { type: 'url' }>, 'type'>
type Supervisor = {
  readonly state: string
  readonly restarts: number
  start(): void
  stop(): Promise<void>
}

// Runtime imports keep Host-only projects out of the composite Client typecheck graph.
const { HostSupervisor } = await vi.importActual<{
  HostSupervisor: new (options: {
    secret: string
    spawn: (attempt: number) => ReturnType<typeof createHostChannel>
    timers: ReturnType<typeof createHostTimers>
    hooks: {
      onReady(ready: Ready): void
      onExit(code: number | null): void
      onGaveUp(reason: string): void
    }
  }) => Supervisor
}>('../../../packages/platform/desktop-ipc/src/supervisor.ts')
const { MAX_RESTARTS, SHUTDOWN_TIMEOUT_MS } = await vi.importActual<{
  MAX_RESTARTS: number
  SHUTDOWN_TIMEOUT_MS: number
}>('../../../packages/platform/desktop-ipc/src/protocol.ts')
const { LOCK_FILE, DEFAULT_STALE_MS } = await vi.importActual<{
  LOCK_FILE: string
  DEFAULT_STALE_MS: number
}>('../../../packages/orchestration/store/src/lock.ts')

const HOST_ENTRY = resolve(import.meta.dirname, '../dist-runtime/primary-runtime/index.mjs')
const WEB_DIST = resolve(import.meta.dirname, '../../web/dist')

function hostFixture(badSecret = false) {
  if (!existsSync(HOST_ENTRY)) throw new Error('Run pnpm run build:desktop-electron before the Host recovery E2E.')
  const stateDir = mkdtempSync(join(tmpdir(), 'tzs-host-recovery-'))
  const lockDir = join(stateDir, `${LOCK_FILE}.lock`)
  const timers = createHostTimers()
  const secret = randomBytes(32).toString('hex')
  const ready: Ready[] = []
  const exits: Array<number | null> = []
  const acknowledged: number[] = []
  const attempts: number[] = []
  const gaveUp = vi.fn<(reason: string) => void>()
  let child: ChildProcess | undefined
  let stopping = false
  const supervisor = new HostSupervisor({
    secret,
    timers,
    spawn: (attempt) => {
      attempts.push(attempt)
      const launched = spawn(process.execPath, [
        HOST_ENTRY, '--state-dir', stateDir, '--port', '0', '--web-dist', WEB_DIST,
        `--tzs-secret=${badSecret ? randomBytes(32).toString('hex') : secret}`,
      ], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '', NODE_OPTIONS: '--no-global-search-paths' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      })
      launched.on('message', (message: unknown) => {
        if (typeof message === 'object' && message !== null
          && 'type' in message && message.type === 'shutdown-complete') acknowledged.push(attempt)
      })
      child = launched
      return createHostChannel(launched, SHUTDOWN_TIMEOUT_MS)
    },
    hooks: {
      onReady: value => { ready.push(value) },
      onExit: code => {
        exits.push(code)
        if (stopping || ready.length === 0 || code === 0 || supervisor.restarts >= MAX_RESTARTS) return
        const stat = statSync(lockDir, { throwIfNoEntry: false })
        if (stat !== undefined) timers.delayNextRestart(abandonedLockDelay(Date.now(), stat.mtimeMs, DEFAULT_STALE_MS))
      },
      onGaveUp: gaveUp,
    },
  })
  return {
    stateDir, lockDir, supervisor, ready, exits, acknowledged, attempts, gaveUp,
    killHost: () => child?.kill('SIGKILL'),
    async stop(): Promise<void> {
      stopping = true
      timers.cancel()
      await supervisor.stop()
    },
    async dispose(): Promise<void> {
      try {
        await this.stop()
      } finally {
        rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    },
  }
}

function request(ready: Ready, path: string, options: RequestInit = {}): Promise<Response> {
  return fetch(`${ready.url}/api/v1${path}`, {
    ...options,
    headers: { 'x-tzs-request': '1', authorization: `Bearer ${ready.token}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
}

it('restarts a force-killed packaged Host once and keeps its durable session', async () => {
  const host = hostFixture()
  try {
    host.supervisor.start()
    await expect.poll(() => host.ready.length, { timeout: 35_000 }).toBe(1)
    const first = host.ready[0]
    if (first === undefined) throw new Error('Expected first Host handshake')
    expect(first.token.length > 0).toBe(true)
    expect((await request(first, '/health')).status).toBe(200)

    const title = 'Durable crash recovery fixture'
    const result = await request(first, '/sessions', {
      method: 'POST', body: JSON.stringify({ workspaceDir: host.stateDir, title }),
    })
    expect(result.status).toBe(201)
    const { sessionId } = await result.json() as { sessionId: string }
    expect(existsSync(host.lockDir)).toBe(true)
    expect(host.killHost()).toBe(true)

    await expect.poll(() => host.ready.length, { timeout: DEFAULT_STALE_MS + 38_000 }).toBe(2)
    const second = host.ready[1]
    if (second === undefined) throw new Error('Expected replacement Host handshake')
    expect(host.supervisor.restarts).toBe(1)
    expect(new URL(second.url).port).not.toBe(new URL(first.url).port)
    expect(second.token.length > 0 && second.token !== first.token).toBe(true)
    expect((await request(second, '/health')).status).toBe(200)
    const restored = await request(second, `/sessions/${encodeURIComponent(sessionId)}`)
    expect(restored.status).toBe(200)
    expect(await restored.json()).toMatchObject({ sessionId, title })

    await host.stop()
    expect(host.acknowledged).toEqual([1])
    expect(host.exits[1]).toBe(0)
    expect(host.supervisor.state).toBe('stopped')
    expect(existsSync(host.lockDir)).toBe(false)
  } finally {
    await host.dispose()
  }
}, 120_000)

it('gives up after exactly three real relaunches when the child rejects the launch secret', async () => {
  const host = hostFixture(true)
  try {
    host.supervisor.start()
    await expect.poll(() => host.gaveUp.mock.calls.length, { timeout: 75_000 }).toBe(1)
    expect(host.ready).toHaveLength(0)
    expect(host.supervisor.state).toBe('gave-up')
    expect(MAX_RESTARTS).toBe(3)
    expect(host.supervisor.restarts).toBe(MAX_RESTARTS)
    expect(host.attempts).toEqual([0, 1, 2, 3])
    expect(host.exits).toHaveLength(4)
  } finally {
    await host.dispose()
  }
}, 95_000)
