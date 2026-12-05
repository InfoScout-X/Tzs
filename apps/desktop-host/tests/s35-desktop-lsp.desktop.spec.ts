/**
 * 复用形态: F4 | 来源: apps/desktop-host/tests/s29-memory-inspector.desktop.spec.ts:51
 * sync-upstream: no
 *
 * T11 / §12.1 G-LSP: the installed desktop, through its own home composer, must reach a real
 * `typescript-language-server` / `pyright` via Host → Agent Loop → the `lsp` tool. The model is a
 * local OpenAI-compatible stub on the LM Studio loopback port, so the window drives the product
 * entry (composer → session → tool) rather than a scripted Host injected by the test.
 *
 * Opt-in: `TZS_ELECTRON_PATH` (directory holding electron.exe), `TZS_LSP_TOOLS_DIR` (install root
 * with typescript-language-server and pyright in node_modules) and the desktop artifacts built by
 * `scripts/bundle-desktop-electron.ts`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MAIN_CJS = resolve(REPO_ROOT, 'apps/desktop/dist-electron/main.cjs')
const WEB_DIST = resolve(REPO_ROOT, 'apps/web/dist')
const ELECTRON_EXE = process.env['TZS_ELECTRON_PATH'] === undefined
  ? undefined
  : join(process.env['TZS_ELECTRON_PATH'], 'electron.exe')
const TOOLS_DIR = process.env['TZS_LSP_TOOLS_DIR']
const EVIDENCE_DIR = process.env['TZS_S35_EVIDENCE_DIR']

const CHILDREN: ChildProcess[] = []
const TEMP_DIRS: string[] = []

afterAll(() => {
  for (const child of CHILDREN.splice(0)) if (child.pid !== undefined) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** Minimal DevTools-protocol client: `Runtime.evaluate` plus PNG capture. */
class Session {
  readonly #socket: WebSocket
  readonly #pending = new Map<number, { res: (value: unknown) => void; rej: (error: Error) => void }>()
  #next = 0

  constructor(socket: WebSocket) {
    this.#socket = socket
    socket.onmessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: unknown }
      if (message.id === undefined) return
      const waiter = this.#pending.get(message.id)
      if (waiter === undefined) return
      this.#pending.delete(message.id)
      if (message.error === undefined) waiter.res(message.result)
      else waiter.rej(new Error(JSON.stringify(message.error)))
    }
  }

  static async open(port: number): Promise<Session> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const list = await fetch(`http://127.0.0.1:${String(port)}/json/list`).then(r => r.json(), () => undefined)
      const page = (list as Array<{ type: string; url: string; webSocketDebuggerUrl: string }> | undefined)
        ?.find(target => target.type === 'page' && target.url.startsWith('http://127.0.0.1'))
      if (page !== undefined) {
        const socket = new WebSocket(page.webSocketDebuggerUrl)
        await new Promise<void>((res, rej) => { socket.onopen = () => res(); socket.onerror = () => rej(new Error('CDP socket failed')) })
        const session = new Session(socket)
        await session.send('Runtime.enable', {})
        await session.send('Page.enable', {})
        return session
      }
      await new Promise<void>(done => setTimeout(done, 1000))
    }
    throw new Error('The Electron window never exposed a DevTools page target')
  }

  send(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = (this.#next += 1)
    return new Promise((res, rej) => {
      this.#pending.set(id, { res, rej })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as {
      result?: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } }
    }
    if (result.exceptionDetails !== undefined) {
      throw new Error(`${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ''}`)
    }
    return result.result?.value as T
  }

  async screenshot(name: string): Promise<void> {
    if (EVIDENCE_DIR === undefined) return
    mkdirSync(EVIDENCE_DIR, { recursive: true })
    const shot = await this.send('Page.captureScreenshot', { format: 'png' }) as { data: string }
    writeFileSync(join(EVIDENCE_DIR, `${name}.png`), Buffer.from(shot.data, 'base64'))
  }

  close(): void { this.#socket.close() }
}

interface Op {
  readonly operation: string
  readonly file_path: string
  readonly line: number
  readonly character: number
}

const TS_PLAN: readonly Op[] = [
  { operation: 'goToDefinition', file_path: 'src/shapes.ts', line: 14, character: 27 },
  { operation: 'findReferences', file_path: 'src/shapes.ts', line: 10, character: 17 },
  { operation: 'hover', file_path: 'src/shapes.ts', line: 10, character: 17 },
]
const PY_PLAN: readonly Op[] = [
  { operation: 'goToDefinition', file_path: 'app.py', line: 3, character: 9 },
  { operation: 'findReferences', file_path: 'lib.py', line: 1, character: 5 },
  { operation: 'hover', file_path: 'app.py', line: 3, character: 9 },
]

/**
 * LM Studio-shaped loopback stub: `/api/v1/models` advertises one tool-capable model and
 * `/v1/chat/completions` walks the plan by counting tool results in the request, so one window
 * turn drives definition, references and hover of the real language server.
 */
async function startModelStub(): Promise<{
  readonly server: Server
  readonly requests: number
  readonly probes: number
  readonly toolOutputs: readonly string[]
  readonly toolRequests: readonly string[]
}> {
  const state = { requests: 0, probes: 0, toolOutputs: [] as string[], toolRequests: [] as string[] }
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/v1/models') {
      state.probes += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        models: [{
          key: 's35-lsp-stub',
          display_name: 'S35 LSP Stub',
          type: 'llm',
          max_context_length: 32768,
          capabilities: { trained_for_tool_use: true },
          loaded_instances: [{ config: { context_length: 16384 } }],
        }],
      }))
      return
    }
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      const chunks: string[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')))
      request.on('end', () => {
        state.requests += 1
        const body = JSON.parse(chunks.join('') || '{}') as { messages?: Array<{ role?: string; content?: unknown }> }
        const messages = body.messages ?? []
        // The tool result the Agent Loop fed back is the only place the window can prove the
        // language server answered through Host → Agent Loop rather than the stub guessing.
        for (const message of messages) {
          if (message.role === 'tool') state.toolOutputs.push(JSON.stringify(message.content))
          // Assistant tool_calls the Agent Loop actually sent to the `lsp` tool.
          for (const call of (message as { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> }).tool_calls ?? []) {
            if (call.function?.name === 'lsp') state.toolRequests.push(call.function.arguments ?? '')
          }
        }
        const toolCount = messages.filter(message => message.role === 'tool').length
        const firstUser = messages.find(message => message.role === 'user')
        const prompt = typeof firstUser?.content === 'string'
          ? firstUser.content
          : JSON.stringify(firstUser?.content ?? '')
        const python = prompt.toLowerCase().includes('python')
        const plan = python ? PY_PLAN : TS_PLAN
        const finalText = python ? 'Python LSP verified.' : 'TypeScript LSP verified.'
        const op = plan[toolCount]
        const frames: string[] = []
        if (op === undefined) {
          frames.push(JSON.stringify({ id: 'stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: finalText }, finish_reason: null }] }))
          frames.push(JSON.stringify({ id: 'stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
        } else {
          frames.push(JSON.stringify({
            id: 'stub',
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: { tool_calls: [{ index: 0, id: `call_${String(toolCount + 1)}`, type: 'function', function: { name: 'lsp', arguments: JSON.stringify(op) } }] },
              finish_reason: null,
            }],
          }))
          frames.push(JSON.stringify({ id: 'stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }))
        }
        response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive', 'cache-control': 'no-cache' })
        for (const frame of frames) response.write(`data: ${frame}\n\n`)
        response.write('data: [DONE]\n\n')
        response.end()
      })
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(done => server.listen(1234, '127.0.0.1', done))
  return {
    server,
    get requests() { return state.requests },
    get probes() { return state.probes },
    get toolOutputs() { return state.toolOutputs },
    get toolRequests() { return state.toolRequests },
  }
}

function launch(stateDir: string, port: number): ChildProcess {
  if (ELECTRON_EXE === undefined) throw new Error('TZS_ELECTRON_PATH is unset')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TZS_STATE_DIR: stateDir,
    TZS_DISABLE_GPU: '1',
    ...(TOOLS_DIR === undefined ? {} : { TZS_LSP_TOOLS_DIR: TOOLS_DIR }),
  }
  delete env['ELECTRON_RUN_AS_NODE']
  const child = spawn(ELECTRON_EXE, [
    MAIN_CJS,
    `--remote-debugging-port=${String(port)}`,
    `--user-data-dir=${join(stateDir, 'userdata', String(port))}`,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  CHILDREN.push(child)
  return child
}

async function shutdown(session: Session, child: ChildProcess): Promise<void> {
  try { await session.eval('window.close()') } catch { /* the page may already be gone */ }
  session.close()
  const exited = await new Promise<boolean>(done => {
    const timer = setTimeout(() => done(false), 25_000)
    child.once('exit', () => { clearTimeout(timer); done(true) })
  })
  if (!exited && child.pid !== undefined) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
}

function writeWorkspace(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'commonjs', moduleResolution: 'node' },
    include: ['src/**/*'],
  }, null, 2), 'utf8')
  writeFileSync(join(root, 'src', 'shapes.ts'), [
    'export interface Shape {',
    '  area(): number',
    '}',
    '',
    'export class Circle implements Shape {',
    '  constructor(private readonly r: number) {}',
    '  area(): number { return Math.PI * this.r * this.r }',
    '}',
    '',
    'export function computeSum(a: number, b: number): number {',
    '  return a + b',
    '}',
    '',
    'export const selfCheck = computeSum(3, 4)',
    '',
  ].join('\n'), 'utf8')
  writeFileSync(join(root, 'src', 'app.ts'), [
    "import { Circle, computeSum } from './shapes'",
    '',
    'export const total = computeSum(19, 23)',
    'export const unit = new Circle(1)',
    '',
  ].join('\n'), 'utf8')
  writeFileSync(join(root, 'pyrightconfig.json'), JSON.stringify({ include: ['.'] }, null, 2), 'utf8')
  writeFileSync(join(root, 'lib.py'), [
    'def add(a: int, b: int) -> int:',
    '    return a + b',
    '',
    'def scale(value: int) -> int:',
    '    return add(value, value)',
    '',
  ].join('\n'), 'utf8')
  writeFileSync(join(root, 'app.py'), [
    'from lib import add',
    '',
    'total = add(19, 23)',
    '',
  ].join('\n'), 'utf8')
}

interface DetailEvent {
  readonly kind: string
  readonly payload?: unknown
}

interface SessionDetail {
  readonly sessionId: string
  readonly workspaceDir: string
  readonly turnState: string
  readonly events: readonly DetailEvent[]
}

describe('s35 desktop G-LSP: home composer reaches real TypeScript and Python language servers', () => {
  it('answers definition, references and hover from the installed window', { timeout: 420_000 }, async () => {
    if (ELECTRON_EXE === undefined || !existsSync(ELECTRON_EXE)) {
      throw new Error('Set TZS_ELECTRON_PATH to a directory holding electron.exe.')
    }
    if (TOOLS_DIR === undefined) throw new Error('Set TZS_LSP_TOOLS_DIR to the language-server install root.')
    for (const [label, path] of [['main.cjs', MAIN_CJS], ['apps/web/dist', WEB_DIST]] as const) {
      if (!existsSync(path)) throw new Error(`Missing ${label} at ${path}. Run the desktop bundle first.`)
    }

    const workDir = mkdtempSync(join(tmpdir(), 'tzs-s35-desktop-'))
    TEMP_DIRS.push(workDir)
    const stateDir = join(workDir, 'state')
    const workspace = join(workDir, 'workspace')
    writeWorkspace(workspace)

    const stub = await startModelStub()
    const child = launch(stateDir, 9411)
    let session: Session | undefined
    try {
      session = await Session.open(9411)
      await new Promise<void>(done => setTimeout(done, 5000))
      const connection = await session.eval<{ origin: string; token: string }>('window.tzsShell.getHostConnection()')
      const call = async <T>(path: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T }> => {
        const response = await fetch(`${connection.origin}/api/v1${path}`, {
          method,
          headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}`, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const text = await response.text()
        return { status: response.status, data: (text.length > 0 ? JSON.parse(text) : {}) as T }
      }

      const added = await call<{ path: string }>('/workspaces', 'POST', { path: workspace })
      expect([200, 201]).toContain(added.status)
      // The window's model menu writes the same default; new sessions then route to the loopback stub.
      const probed = await call('/llm/local/probe', 'POST', { provider: 'lm-studio' })
      console.log('S35-PROBE', probed.status, JSON.stringify(probed.data).slice(0, 300), 'probes=' + String(stub.probes))
      expect([200, 201]).toContain(probed.status)
      const catalog = await call<{ items?: Array<{ provider?: string; id?: string }> }>('/llm/models')
      console.log('S35-CATALOG', JSON.stringify(catalog.data).slice(0, 700), 'probes=' + String(stub.probes))
      const localCatalog = await call<{ items?: Array<{ provider?: string; id?: string }> }>('/llm/models?provider=lm-studio')
      console.log('S35-LOCAL-CATALOG', JSON.stringify(localCatalog.data).slice(0, 500), 'probes=' + String(stub.probes))
      const defaults = await call<{ defaults?: unknown; error?: unknown }>('/llm/defaults', 'PUT', { provider: 'lm-studio', modelId: 's35-lsp-stub' })
      console.log('S35-DEFAULTS', defaults.status, JSON.stringify(defaults.data).slice(0, 300))
      expect(defaults.status).toBe(200)
      // Approvals stay in the loop: the operator preference the window exposes grants full access.
      const preference = await call('/preferences', 'PUT', { defaultPermissionPreset: 'full-access' })
      expect(preference.status).toBe(200)

      const listSessions = async (): Promise<Array<{ sessionId: string; workspaceDir: string }>> =>
        (await call<{ items: Array<{ sessionId: string; workspaceDir: string }> }>(
          `/sessions?workspaceDir=${encodeURIComponent(workspace)}`,
        )).data.items ?? []

      const runTurn = async (prompt: string, finalText: string): Promise<SessionDetail> => {
        await session!.eval('location.reload()')
        await new Promise<void>(done => setTimeout(done, 6000))
        const before = new Set((await listSessions()).map(item => item.sessionId))
        // Product entry: the sidebar action that opens a new session in this workspace.
        const opened = await session!.eval<string>(`(() => {
          const button = [...document.querySelectorAll('button')].find(candidate => (candidate.getAttribute('aria-label') || '').includes('新建会话') && (candidate.getAttribute('aria-label') || '').includes('workspace'))
          if (button === undefined) return 'no-button:' + [...document.querySelectorAll('button')].map(b => b.getAttribute('aria-label')).join('|')
          button.click()
          return 'clicked'
        })()`)
        if (opened !== 'clicked') console.log('S35-OPENED', opened)
        expect(opened).toBe('clicked')

        let sessionId: string | undefined
        for (let attempt = 0; attempt < 60 && sessionId === undefined; attempt += 1) {
          await new Promise<void>(done => setTimeout(done, 500))
          sessionId = (await listSessions()).find(item => !before.has(item.sessionId))?.sessionId
        }
        if (sessionId === undefined) throw new Error('the window did not create a session in the workspace')
        console.log('S35-CREATED', JSON.stringify((await call(`/sessions/${sessionId}`)).data).slice(0, 400))

        await new Promise<void>(done => setTimeout(done, 1500))
        const focused = await session!.eval<string>(`(() => {
          const editor = document.querySelector('[contenteditable="true"]')
          if (editor === null) return 'no-editor'
          editor.focus()
          return 'focused'
        })()`)
        expect(focused).toBe('focused')
        await session!.send('Input.insertText', { text: prompt })
        await new Promise<void>(done => setTimeout(done, 800))
        const sent = await session!.eval<string>(`(() => {
          const button = [...document.querySelectorAll('button')].find(candidate => {
            const label = candidate.getAttribute('aria-label') || ''
            return label.includes('发送消息') || label === 'Send message'
          })
          if (button === undefined) return 'no-send'
          button.click()
          return 'sent'
        })()`)
        if (sent !== 'sent') console.log('S35-SENT', sent)
        expect(sent).toBe('sent')

        const deadline = Date.now() + 90_000
        let detail: SessionDetail | undefined
        const approved = new Set<string>()
        while (Date.now() < deadline) {
          detail = (await call<SessionDetail>(`/sessions/${sessionId}`)).data
          // The window raises the same approval prompt an operator answers; approve the session once.
          for (const event of detail.events) {
            if (event.kind !== 'approval-required') continue
            const approvalId = (event.payload as { value?: { approval?: { approvalId?: string } } } | undefined)
              ?.value?.approval?.approvalId
            if (approvalId === undefined || approved.has(approvalId)) continue
            approved.add(approvalId)
            const res = await call(`/sessions/${sessionId}/approvals/${approvalId}`, 'POST', { outcome: 'approve-session' })
            console.log('S35-APPROVAL', approvalId, res.status)
          }
          const answered = detail.events.some(event => event.kind === 'text-delta'
            && JSON.stringify(event.payload).includes(finalText))
          if (answered && detail.turnState === 'idle') {
            console.log('S35-EVENTS', detail.events.map(event => event.kind).join(','))
            console.log('S35-TOOL-EVENTS', JSON.stringify(detail.events.filter(event => event.kind.includes('tool')))
              .slice(0, 4000))
            return detail
          }
          if (detail.turnState === 'error') break
          await new Promise<void>(done => setTimeout(done, 500))
        }
        console.log('S35-TURN', JSON.stringify(detail?.events.slice(-5) ?? []).slice(0, 1200))
        throw new Error(`turn did not finish; last=${JSON.stringify(detail?.events.slice(-2) ?? [])}`)
      }

      const tsFrom = stub.toolOutputs.length
      const tsReqFrom = stub.toolRequests.length
      const typescript = await runTurn('Navigate computeSum with the lsp tool.', 'TypeScript LSP verified.')
      await session.screenshot('s35-desktop-01-typescript')
      const tsOutputs = stub.toolOutputs.slice(tsFrom).join('\n')
      const tsRequests = stub.toolRequests.slice(tsReqFrom).join('\n')
      expect(tsOutputs).toContain('src/shapes.ts:10:')
      expect(tsOutputs).toContain('src/shapes.ts:14:')
      expect(tsOutputs).toContain('computeSum')
      expect(tsRequests).toContain('"operation":"goToDefinition"')
      expect(tsRequests).toContain('"operation":"findReferences"')
      expect(tsRequests).toContain('"operation":"hover"')

      const pyFrom = stub.toolOutputs.length
      const pyReqFrom = stub.toolRequests.length
      const python = await runTurn('Navigate add with the lsp tool for python.', 'Python LSP verified.')
      await session.screenshot('s35-desktop-02-python')
      const pyOutputs = stub.toolOutputs.slice(pyFrom).join('\n')
      const pyRequests = stub.toolRequests.slice(pyReqFrom).join('\n')
      expect(pyOutputs).toContain('lib.py:1:')
      expect(pyOutputs).toContain('app.py:3:')
      expect(pyOutputs).toContain('int')

      // The window really asked one loopback model and got three tool results per turn.
      expect(stub.requests).toBeGreaterThanOrEqual(8)
      expect(tsOutputs + pyOutputs).not.toContain('LSP_SERVER_UNAVAILABLE')
      if (EVIDENCE_DIR !== undefined) {
        mkdirSync(EVIDENCE_DIR, { recursive: true })
        writeFileSync(join(EVIDENCE_DIR, 's35-lsp-tool-results.txt'), [
          'TS lsp tool calls (arguments as the Agent Loop sent them):',
          tsRequests.split(workspace).join('<workspace>'),
          '',
          'TS tool results (workspace path redacted):',
          tsOutputs.split(workspace).join('<workspace>'),
          '',
          'PY lsp tool calls:',
          pyRequests.split(workspace).join('<workspace>'),
          '',
          'PY tool results (workspace path redacted):',
          pyOutputs.split(workspace).join('<workspace>'),
          '',
        ].join('\n'), 'utf8')
      }
      console.log('S35-DESKTOP-EVIDENCE', JSON.stringify({
        workspace, requests: stub.requests,
        typescript: typescript.events.length, python: python.events.length,
        tsToolResults: stub.toolOutputs.length,
      }))
      expect(readFileSync(join(workspace, 'src', 'shapes.ts'), 'utf8')).toContain('computeSum')
    } finally {
      if (session !== undefined) await shutdown(session, child)
      await new Promise<void>(done => stub.server.close(() => done()))
    }
  })
})
