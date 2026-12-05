// reuse-exempt: S33 单屏实体 Esc 验收的独立 CUA Host 夹具，只复用候选 startCua 与 kill 路由契约。
/**
 * Standalone CUA Host for the S33 single-screen Esc acceptance.
 *
 * It is the Host half of the product wiring (`apps/desktop-host/src/cua-runtime.ts`)
 * in its own process: the same `startCua` factory, the same `desktop_cua` tool
 * entry, the same `POST /api/v1/cua/kill` contract the Shell calls. It is a
 * fixture, not the packaged Host: the packaged `v03.killCua` composition is
 * covered by `apps/desktop-host/tests/v03-security-cua.e2e.spec.ts`.
 *
 * Every line on stdout is one JSON event with a `Date.now()` timestamp, so the
 * Shell, the Host and the fixtures can be placed on one wall clock.
 */
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { startCua, type CuaRuntime } from '../../../../apps/desktop-host/src/cua-runtime.ts'
import type { DesktopAllowRule } from '../src/index.ts'

interface Command {
  readonly id: number
  readonly op: 'runtime' | 'run' | 'close'
  readonly arm?: boolean
  readonly target?: unknown
  readonly action?: unknown
}

const allowFile = process.env['TZS_ESC_ALLOW']
if (allowFile === undefined) throw new Error('TZS_ESC_ALLOW is required')

const emit = (event: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify({ t: Date.now(), ...event }) + '\n')
}

const { readFile } = await import('node:fs/promises')
const allow = JSON.parse(await readFile(allowFile, 'utf8')) as readonly DesktopAllowRule[]
const token = randomUUID()
let runtime: CuaRuntime | undefined

const server = createServer((request, response) => {
  const authorized = request.headers['x-tzs-request'] === '1' && request.headers.authorization === `Bearer ${token}`
  const reply = (status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
  if (request.url === '/health') return reply(200, { ok: true, armed: runtime !== undefined })
  if (!authorized) return reply(403, { error: 'forbidden' })
  if (request.method !== 'POST') return reply(405, { error: 'method' })
  if (request.url === '/api/v1/cua/kill') {
    emit({ ev: 'host:kill:received', armed: runtime !== undefined })
    runtime?.kill()
    emit({ ev: 'host:kill:applied', armed: runtime !== undefined })
    return reply(200, { killed: true })
  }
  return reply(404, { error: 'not-found' })
})

await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
const address = server.address()
if (address === null || typeof address === 'string') throw new Error('Host did not bind a port')
emit({ ev: 'host:ready', origin: `http://127.0.0.1:${String(address.port)}`, token })

async function handle(command: Command): Promise<void> {
  if (command.op === 'close') {
    runtime?.close()
    runtime = undefined
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    emit({ ev: 'host:closed', id: command.id })
    process.exit(0)
  }
  if (command.op === 'runtime') {
    runtime?.close()
    runtime = await startCua(allow, command.arm === true)
    emit({ ev: 'host:runtime', id: command.id, arm: command.arm === true })
    return
  }
  const active = runtime
  if (active === undefined) {
    emit({ ev: 'host:run:end', id: command.id, ok: false, reason: 'not-configured' })
    return
  }
  const tool = active.tool(() => false, async () => false)
  emit({ ev: 'host:run:begin', id: command.id })
  try {
    const result = await tool.execute({ target: command.target, action: command.action },
      { signal: AbortSignal.timeout(30_000) } as never)
    emit({ ev: 'host:run:end', id: command.id, ok: true, result })
  } catch (error) {
    const failure = error as { code?: string; reason?: string }
    emit({ ev: 'host:run:end', id: command.id, ok: false, code: failure.code ?? null, reason: failure.reason ?? String(error) })
  }
}

const input = createInterface({ input: process.stdin })
input.on('line', line => {
  if (line.trim() === '') return
  void handle(JSON.parse(line) as Command).catch(error => { emit({ ev: 'host:error', error: String(error) }) })
})
