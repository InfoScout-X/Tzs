/**
 * 复用形态: F4 | 来源: apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts:117
 * sync-upstream: no
 *
 * T11 / §3.2 / §12.1 G-LSP / §12.3: the Direct Chat product surface must reach a real
 * `typescript-language-server` and `pyright` through Host → Agent Loop → `lsp` tool.
 * The tool surface, definition/references/hover results, the missing-server diagnostic and
 * same-workspace concurrency are asserted here; a standalone language-server call is not evidence.
 *
 * The servers are an operator opt-in: set `TZS_LSP_TOOLS_DIR` to an install root whose
 * `node_modules` holds `typescript-language-server` and `pyright` (not `.bin`).
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startHost, type DirectSessionDetailView, type RunningHost } from '@tzs/api'
import type { LlmRequest, LlmStreamChunk, ModelDescriptor } from '@tzs/llm'
import { AgentRunStore, type CodingAgentLlmPort } from '@tzs/worker-runtime'
import { discoverLocalLspServers } from '@tzs/lsp-stdio'
import { DirectChatService } from '../src/direct-chat.ts'

const FAKE_MODEL: ModelDescriptor = {
  id: 'lsp-probe',
  provider: 'workbuddy',
  displayName: 'lsp-probe',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
  vision: false,
  isFree: true,
  wireOverheadTokens: 512,
  reasoning: {
    supported: false,
    canDisable: true,
    efforts: ['off'],
    defaultEffort: 'off',
    dialect: 'reasoning_effort',
    alwaysThinkingFactor: 1,
  },
  caching: { mode: 'none', accounting: 'inclusive', perAccountIsolated: false },
  pricing: { kind: 'free' },
  quirks: {
    disallowDeveloperRole: false,
    requireSystemHead: false,
    disallowToolChoiceNone: false,
    dsmlRecovery: false,
    requiresStreamIncludeUsage: false,
  },
}

interface Harness {
  readonly tmpDir: string
  readonly workspaceDir: string
  readonly host: RunningHost
  readonly directChat: DirectChatService
  readonly baseUrl: string
  readonly token: string
  readonly requests: LlmRequest[]
}

interface Turn {
  readonly toolName?: string
  readonly arguments?: Readonly<Record<string, unknown>>
  readonly text: string
}

const cleanups: Array<() => Promise<void> | void> = []
const previousToolsDir = process.env['TZS_LSP_TOOLS_DIR']
const TOOLS_DIR = process.env['TZS_LSP_TOOLS_DIR']
// CI has no language servers; the regression only claims a cell when the operator opted in.
const HAS_TOOLS = TOOLS_DIR !== undefined
  && existsSync(join(TOOLS_DIR, 'node_modules', 'typescript-language-server'))
  && existsSync(join(TOOLS_DIR, 'node_modules', 'pyright'))
if (!HAS_TOOLS) {
  console.warn('s35 LSP: set TZS_LSP_TOOLS_DIR to an install root with typescript-language-server and pyright to run this spec')
}

afterEach(async () => {
  const failures: unknown[] = []
  while (cleanups.length > 0) {
    try { await cleanups.pop()!() }
    catch (error) { failures.push(error) }
  }
  if (previousToolsDir === undefined) delete process.env['TZS_LSP_TOOLS_DIR']
  else process.env['TZS_LSP_TOOLS_DIR'] = previousToolsDir
  if (failures.length > 0) throw new AggregateError(failures, 'Desktop LSP fixture cleanup failed')
})

function tempDir(label: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `tzs-s35-lsp-${label}-`)))
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }) })
  return dir
}

function apiJson<T>(harness: Harness, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  return fetch(`${harness.baseUrl}${path}`, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${harness.token}`,
      'x-tzs-request': '1',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async res => {
    const text = await res.text()
    return { status: res.status, data: (text.length > 0 ? JSON.parse(text) : {}) as T }
  })
}

/** Scripted model: one `lsp` tool call per plan entry, then a closing text turn. */
function makeHarness(workspaceDir: string, plan: readonly Turn[], stateDir?: string): Promise<Harness> {
  return (async () => {
    const root = stateDir ?? tempDir('host')
    const spillDir = join(root, 'spill')
    mkdirSync(spillDir, { recursive: true })
    const runStore = new AgentRunStore(join(root, 'agent-runs.sqlite'))
    cleanups.push(() => { runStore.close() })
    const requests: LlmRequest[] = []

    const fakeLlm: CodingAgentLlmPort = {
      listProviders: () => [{ id: 'workbuddy' }],
      listModels: filter => filter?.provider === undefined || filter.provider === FAKE_MODEL.provider ? [FAKE_MODEL] : [],
      resolveModel: (provider, modelId) => provider === 'workbuddy' && modelId === FAKE_MODEL.id ? FAKE_MODEL : undefined,
      stream: (_provider, request) => {
        requests.push(request)
        // Count this turn's tool results, so two sessions interleaved on one service each
        // follow the plan from the top instead of sharing one counter.
        const completed = request.messages.filter(message => (message as { role?: string }).role === 'tool').length
        const turn = plan[completed] ?? { text: 'done' }
        const chunks: LlmStreamChunk[] = turn.toolName === undefined
          ? [{ type: 'text-delta', text: turn.text }, { type: 'finish', finishReason: 'stop' }]
          : [
            { type: 'tool-call', id: `call-${String(completed + 1)}`, name: turn.toolName, arguments: JSON.stringify(turn.arguments ?? {}) },
            { type: 'finish', finishReason: 'tool-calls' },
          ]
        return (async function* () { for (const chunk of chunks) yield chunk })()
      },
    }

    const directChat = new DirectChatService({
      stateDir: root,
      spillDir,
      runStore,
      llm: fakeLlm,
      approvalTimeoutMs: 10_000,
    })
    const hostStart = startHost({
      stateDirectory: root,
      spillDirectory: spillDir,
      activeSessions: () => directChat.countActiveSessions(),
      directChat: directChat.port,
      listen: { port: 0 },
    })
    cleanups.push(async () => {
      const started = await hostStart.catch(() => undefined)
      await started?.shutdown()
    })
    cleanups.push(() => directChat.dispose())
    const host = await hostStart
    return {
      tmpDir: root,
      workspaceDir,
      host,
      directChat,
      baseUrl: host.ready.origin,
      token: host.ready.token,
      requests,
    }
  })()
}

function flattenText(request: LlmRequest): string {
  return request.messages
    .map(message => Array.isArray(message.content)
      ? message.content.map(part => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n')
      : String(message.content))
    .join('\n')
}

async function runSession(harness: Harness, text: string, finalText: string): Promise<DirectSessionDetailView> {
  const created = await apiJson<DirectSessionDetailView>(harness, 'POST', '/api/v1/sessions', {
    workspaceDir: harness.workspaceDir,
    permissionPreset: 'full-access',
  })
  expect(created.status).toBe(201)
  const sent = await apiJson(harness, 'POST', `/api/v1/sessions/${created.data.sessionId}/messages`, { text })
  expect(sent.status).toBe(202)

  const deadline = Date.now() + 150_000
  let detail: DirectSessionDetailView | undefined
  while (Date.now() < deadline) {
    detail = (await apiJson<DirectSessionDetailView>(harness, 'GET', `/api/v1/sessions/${created.data.sessionId}`)).data
    const finished = detail.events.some(event => event.kind === 'text-delta'
      && JSON.stringify(event.payload).includes(finalText))
    if (finished && detail.turnState === 'idle') return detail
    if (detail.turnState === 'idle' || detail.turnState === 'error') break
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
  }
  const tail = JSON.stringify(harness.requests.at(-1)?.messages.slice(-2) ?? []).slice(0, 600)
  const events = JSON.stringify(detail?.events.slice(-6) ?? []).slice(0, 1500)
  throw new Error(`turn did not finish: state=${detail?.turnState ?? 'unknown'} requests=${String(harness.requests.length)} last-events=${events} tail=${tail}`)
}

function requireToolsDir(): string {
  const toolsDir = process.env['TZS_LSP_TOOLS_DIR']
  if (toolsDir === undefined || toolsDir.length === 0) {
    throw new Error('TZS_LSP_TOOLS_DIR must point at an install root whose node_modules holds typescript-language-server and pyright')
  }
  const discovered = discoverLocalLspServers({ toolsDir })
  expect(discovered.detected.map(entry => entry.id)).toEqual(expect.arrayContaining(['typescript', 'python']))
  return toolsDir
}

function writeTypeScriptProject(root: string): {
  readonly appCall: { line: number; character: number }
  readonly declCall: { line: number; character: number }
} {
  const shapes = [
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
  ]
  const app = [
    "import { Circle, computeSum } from './shapes'",
    '',
    'export const total = computeSum(19, 23)',
    'export const unit = new Circle(1)',
    '',
  ]
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', module: 'commonjs', moduleResolution: 'node' },
    include: ['src/**/*'],
  }, null, 2), 'utf8')
  writeFileSync(join(root, 'src', 'shapes.ts'), shapes.join('\n'), 'utf8')
  writeFileSync(join(root, 'src', 'app.ts'), app.join('\n'), 'utf8')
  return {
    appCall: { line: 3, character: app[2]!.indexOf('computeSum') + 1 },
    // The in-file call site: a definition query here answers shapes.ts:10 without the import
    // alias hop tsserver applies to app.ts.
    declCall: { line: 14, character: shapes[13]!.indexOf('computeSum') + 1 },
  }
}

function writePythonProject(root: string): { readonly appCall: { line: number; character: number } } {
  const lib = [
    'def add(a: int, b: int) -> int:',
    '    return a + b',
    '',
    'def scale(value: int) -> int:',
    '    return add(value, value)',
    '',
  ]
  const app = [
    'from lib import add',
    '',
    'total = add(19, 23)',
    '',
  ]
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'pyrightconfig.json'), JSON.stringify({ include: ['.'] }, null, 2), 'utf8')
  writeFileSync(join(root, 'lib.py'), lib.join('\n'), 'utf8')
  writeFileSync(join(root, 'app.py'), app.join('\n'), 'utf8')
  return { appCall: { line: 3, character: app[2]!.indexOf('add') + 1 } }
}

describe('s35 G-LSP: desktop Host reaches real TypeScript and Python language servers', () => {
  it.skipIf(!HAS_TOOLS)('answers cold-start cross-file references, definition and hover for TypeScript', { timeout: 240_000 }, async () => {
    requireToolsDir()
    const root = tempDir('ts')
    const workspaceDir = join(root, 'workspace')
    const { appCall } = writeTypeScriptProject(workspaceDir)

    // References first: this is the cold query that used to miss app.ts entirely, because tsserver
    // only lists occurrences in files it holds open.
    const harness = await makeHarness(workspaceDir, [
      { toolName: 'lsp', arguments: { operation: 'findReferences', file_path: 'src/shapes.ts', line: 10, character: 17 }, text: '' },
      { toolName: 'lsp', arguments: { operation: 'goToDefinition', file_path: 'src/app.ts', line: appCall.line, character: appCall.character }, text: '' },
      { toolName: 'lsp', arguments: { operation: 'hover', file_path: 'src/shapes.ts', line: 10, character: 17 }, text: '' },
      { text: 'TypeScript LSP verified.' },
    ])
    await runSession(harness, 'Navigate computeSum with the lsp tool.', 'TypeScript LSP verified.')

    const tools = harness.requests[0]?.tools?.map(tool => tool.name) ?? []
    expect(tools).toContain('lsp')

    const references = flattenText(harness.requests[1]!)
    expect(references).toContain('src/shapes.ts:10:')
    expect(references).toContain('src/shapes.ts:14:')
    expect(references).toContain('src/app.ts:1:')
    expect(references).toContain('src/app.ts:3:')

    // A call-site definition must cross the import binding to the exported declaration.
    expect(flattenText(harness.requests[2]!)).toContain('src/shapes.ts:10:')

    const hover = flattenText(harness.requests[3]!)
    expect(hover).toContain('function computeSum')
    expect(hover).toContain('number')
  })

  it.skipIf(!HAS_TOOLS)('answers definition, references and hover for Python through pyright', { timeout: 240_000 }, async () => {
    requireToolsDir()
    const root = tempDir('py')
    const workspaceDir = join(root, 'workspace')
    const { appCall } = writePythonProject(workspaceDir)

    const harness = await makeHarness(workspaceDir, [
      { toolName: 'lsp', arguments: { operation: 'goToDefinition', file_path: 'app.py', line: appCall.line, character: appCall.character }, text: '' },
      { toolName: 'lsp', arguments: { operation: 'findReferences', file_path: 'lib.py', line: 1, character: 5 }, text: '' },
      { toolName: 'lsp', arguments: { operation: 'hover', file_path: 'app.py', line: appCall.line, character: appCall.character }, text: '' },
      { text: 'Python LSP verified.' },
    ])
    await runSession(harness, 'Navigate add with the lsp tool.', 'Python LSP verified.')

    expect(flattenText(harness.requests[1]!)).toContain('lib.py:1:')
    const references = flattenText(harness.requests[2]!)
    expect(references).toContain('lib.py:1:')
    expect(references).toContain('app.py:3:')
    const hover = flattenText(harness.requests[3]!)
    expect(hover).toContain('add')
    expect(hover).toContain('int')
  })

  it.skipIf(!HAS_TOOLS)('refuses with the discovery hint when a language server is missing, never an empty success', { timeout: 120_000 }, async () => {
    const toolsRoot = requireToolsDir()
    const partial = tempDir('partial-tools')
    mkdirSync(join(partial, 'node_modules'), { recursive: true })
    symlinkSync(join(toolsRoot, 'node_modules', 'typescript-language-server'), join(partial, 'node_modules', 'typescript-language-server'), 'junction')
    process.env['TZS_LSP_TOOLS_DIR'] = partial
    const discovered = discoverLocalLspServers({ toolsDir: partial })
    expect(discovered.detected.map(entry => entry.id)).toContain('typescript')
    expect(discovered.detected.map(entry => entry.id)).not.toContain('python')
    expect(discovered.missing.map(entry => entry.id)).toContain('python')

    const root = tempDir('missing')
    const workspaceDir = join(root, 'workspace')
    const { appCall } = writePythonProject(workspaceDir)
    const harness = await makeHarness(workspaceDir, [
      { toolName: 'lsp', arguments: { operation: 'hover', file_path: 'app.py', line: appCall.line, character: appCall.character }, text: '' },
      { text: 'Python language server unavailable.' },
    ])
    const detail = await runSession(harness, 'Hover add with the lsp tool.', 'Python language server unavailable.')

    const refusal = flattenText(harness.requests[1]!)
    expect(refusal).toContain('pyright')
    expect(refusal).not.toContain('"kind":"hover"')
    expect(JSON.stringify(detail.events)).not.toContain('"locations"')
  })

  it.skipIf(!HAS_TOOLS)('serves two sessions in one workspace concurrently without cross-talk', { timeout: 180_000 }, async () => {
    requireToolsDir()
    const root = tempDir('concurrent')
    const workspaceDir = join(root, 'workspace')
    const { declCall } = writeTypeScriptProject(workspaceDir)
    const calls: Turn[] = [
      { toolName: 'lsp', arguments: { operation: 'goToDefinition', file_path: 'src/shapes.ts', line: declCall.line, character: declCall.character }, text: '' },
      { text: 'session done' },
    ]
    const harness = await makeHarness(workspaceDir, calls)
    const results = await Promise.all([
      runSession(harness, 'Definition for computeSum in the first session.', 'session done'),
      runSession(harness, 'Definition for computeSum in the second session.', 'session done'),
    ])
    expect(results.map(result => result.turnState)).toEqual(['idle', 'idle'])
    // One tool result per session, each holding only this workspace's definition.
    const toolAnswers = harness.requests.filter(request =>
      flattenText(request).includes('src/shapes.ts:10:'))
    expect(toolAnswers.length).toBeGreaterThanOrEqual(2)
    for (const answer of toolAnswers) {
      expect(answer.messages.at(-1)?.role).toBe('tool')
      expect(flattenText(answer)).not.toContain('outside the workspace')
    }
  })
})
