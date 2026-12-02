import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import Loader from '@tzs/cordis-plugin-loader'
import AgentRegistry from '@tzs/agent'
import AgentLoop from '@tzs/agent-loop'
import { brandString } from '@tzs/brand'
import BrowserUseRegistry, {
  defaultWindowsBrowserCandidates,
  discoverBrowserExecutable,
} from '@tzs/browser-use'
import type { BrowserUseProviderName } from '@tzs/browser-use/types'
import * as BrowserUsePlaywrightMcp from '@tzs/experimental-browser-use-playwright-mcp'
import { validateBrowserMcpConfig } from '@tzs/experimental-browser-use-runtime/mcp'
import LocalFileSystem from '@tzs/fs-local'
import LlmService, {
  createUserMessage,
  type LlmProviderAdapter,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelDescriptor,
} from '@tzs/llm'
import * as LlmRetryModule from '@tzs/llm-retry'
import Lsp, { LspError } from '@tzs/lsp'
import * as LspStdioModule from '@tzs/lsp-stdio'
import { DEFAULT_LSP_TOOLS_DIR, discoverLocalLspServers } from '@tzs/lsp-stdio'
import { McpResourceRuntime } from '@tzs/mcp-resources'
import SandboxPolicyService from '@tzs/sandbox-policy'
import SessionStore, { SessionId } from '@tzs/session'
import * as SqlitePersistenceModule from '@tzs/session-persistence-sqlite'
import SessionProjectionRegistry from '@tzs/session-projection'
import LocalSubprocessRuntime from '@tzs/subprocess-local'
import SystemPrompt from '@tzs/system-prompt'
import TokenMeter from '@tzs/token-meter'
import * as ToolCallTimeoutPolicy from '@tzs/tool-call-timeout-policy'
import * as NativeExecutorModule from '@tzs/tool-executor-native'
import * as ToolLspModule from '@tzs/tool-lsp'
import { ToolRuntime } from '@tzs/tools'
import WorkingDirectoryService from '@tzs/working-directory'

function makeDescriptor(provider: string, id: string): ModelDescriptor {
  return {
    id,
    provider,
    displayName: `${provider}/${id}`,
    wire: 'openai-chat',
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    vision: false,
    isFree: true,
    wireOverheadTokens: 512,
    reasoning: {
      supported: true,
      canDisable: true,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      dialect: 'reasoning_effort',
      alwaysThinkingFactor: 1,
    },
    caching: {
      mode: 'implicit-prefix',
      accounting: 'inclusive',
      perAccountIsolated: false,
    },
    pricing: { kind: 'free' },
    quirks: {
      disallowDeveloperRole: false,
      requireSystemHead: false,
      disallowToolChoiceNone: false,
      dsmlRecovery: false,
      requiresStreamIncludeUsage: false,
    },
  }
}

function makeUsage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalPromptTokens: inputTokens,
    totalTokens: inputTokens + outputTokens,
  }
}

function registerDynamicScriptedProvider(
  ctx: Context,
  provider: string,
  modelId: string,
  responder: (req: LlmRequest, callIndex: number) => LlmStreamChunk[],
): { getCallCount: () => number; observed: LlmRequest[] } {
  let index = 0
  const observed: LlmRequest[] = []
  const descriptor = makeDescriptor(provider, modelId)
  const adapter: LlmProviderAdapter = {
    id: provider,
    displayName: `Scripted (${provider})`,
    routes: [provider],
    listModels: () => [descriptor],
    resolveModel: id => (id === modelId ? descriptor : undefined),
    complete: async () => {
      throw new Error('unused')
    },
    async * stream(req: LlmRequest): AsyncIterable<LlmStreamChunk> {
      observed.push(req)
      const callIdx = index
      index += 1
      for (const chunk of responder(req, callIdx)) {
        yield chunk
      }
    },
  }
  ctx.llm.registerProvider(adapter)
  return { getCallCount: () => index, observed }
}

function flattenText(req: LlmRequest): string {
  return req.messages
    .map(m =>
      Array.isArray(m.content)
        ? m.content
            .map(part => (part.type === 'text' ? part.text : JSON.stringify(part)))
            .join('\n')
        : String(m.content),
    )
    .join('\n')
}

async function setupS7CoreContext(
  rootDir: string,
  workspaceDir: string,
  cleanups: Array<() => Promise<void> | void>,
): Promise<Context> {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(LocalFileSystem, { cwd: workspaceDir })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SqlitePersistenceModule, {
    root: join(rootDir, 'sessions'),
    compression: 'none',
    listConcurrency: 2,
    frameEvents: 64,
  })
  await ctx.plugin(WorkingDirectoryService)
  await ctx.plugin(LlmService)
  await ctx.plugin(LlmRetryModule)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ToolCallTimeoutPolicy)
  await ctx.plugin(NativeExecutorModule)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir })
  return ctx
}

describe('Slice S7: Browser-Use + LSP Semantic Engine', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('discovers local TypeScript/Python LSP servers from TZS_LSP_TOOLS_DIR and executes definition, references, and hover via ReactLoopAgent (Golden K2)', { timeout: 60_000 }, async () => {
    expect(DEFAULT_LSP_TOOLS_DIR).toBeUndefined()
    const toolsDir = process.env['TZS_LSP_TOOLS_DIR']
    if (toolsDir === undefined) {
      // No implicit tools directory: every server reports unavailable instead of probing a fixed path.
      const bare = discoverLocalLspServers({ env: {} })
      expect(bare.detected).toEqual([])
      expect(bare.missing.map(entry => entry.id)).toEqual(['typescript', 'python', 'rust', 'go', 'java'])
      console.warn('s7 K2 body skipped: set TZS_LSP_TOOLS_DIR to a directory holding typescript-language-server and pyright.')
      return
    }
    const discovered = discoverLocalLspServers({ toolsDir })
    expect(discovered.servers['typescript']).toBeDefined()
    expect(discovered.servers['python']).toBeDefined()
    expect(discovered.detected.some(entry => entry.id === 'typescript' && entry.source === 'tools-dir')).toBe(true)
    expect(discovered.detected.some(entry => entry.id === 'python' && entry.source === 'tools-dir')).toBe(true)

    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'tzs-s7-lsp-')))
    const workspaceDir = join(tempRoot, 'workspace')
    mkdirSync(join(tempRoot, 'sessions'), { recursive: true })
    mkdirSync(join(workspaceDir, 'src'), { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const shapesLines = [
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
    const shapesSource = shapesLines.join('\n')
    const appLines = [
      "import { Circle, computeSum } from './shapes'",
      '',
      'export const total = computeSum(19, 23)',
      'export const unit = new Circle(1)',
      '',
    ]
    const appSource = appLines.join('\n')

    writeFileSync(
      join(workspaceDir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'commonjs',
          moduleResolution: 'node',
        },
        include: ['src/**/*'],
      }, null, 2),
      'utf8',
    )
    writeFileSync(join(workspaceDir, 'src', 'shapes.ts'), shapesSource, 'utf8')
    writeFileSync(join(workspaceDir, 'src', 'app.ts'), appSource, 'utf8')

    const shapeCol = shapesLines[0]!.indexOf('Shape') + 1
    const sumDeclCol = shapesLines[9]!.indexOf('computeSum') + 1
    const sumCallInShapesCol = shapesLines[13]!.indexOf('computeSum') + 1
    const appCallCol = appLines[2]!.indexOf('computeSum') + 1

    const ctx = await setupS7CoreContext(tempRoot, workspaceDir, cleanups)
    await ctx.plugin(Lsp)
    await ctx.plugin(LspStdioModule, {
      servers: {
        typescript: discovered.servers['typescript']!,
      },
    })
    await ctx.plugin(ToolLspModule)

    const { observed } = registerDynamicScriptedProvider(ctx, 'scripted', 'tzs-s7-lsp-model', (_req, step) => {
      if (step === 0) {
        return [
          {
            type: 'tool-call',
            id: 'lsp-def-app',
            name: 'lsp',
            arguments: JSON.stringify({
              operation: 'goToDefinition',
              file_path: 'src/app.ts',
              line: 3,
              character: appCallCol,
            }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      if (step === 1) {
        return [
          {
            type: 'tool-call',
            id: 'lsp-def-shapes',
            name: 'lsp',
            arguments: JSON.stringify({
              operation: 'goToDefinition',
              file_path: 'src/shapes.ts',
              line: 14,
              character: sumCallInShapesCol,
            }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      if (step === 2) {
        return [
          {
            type: 'tool-call',
            id: 'lsp-impl-2',
            name: 'lsp',
            arguments: JSON.stringify({
              operation: 'goToImplementation',
              file_path: 'src/shapes.ts',
              line: 1,
              character: shapeCol,
            }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      if (step === 3) {
        return [
          {
            type: 'tool-call',
            id: 'lsp-refs-3',
            name: 'lsp',
            arguments: JSON.stringify({
              operation: 'findReferences',
              file_path: 'src/shapes.ts',
              line: 10,
              character: sumDeclCol,
            }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      if (step === 4) {
        return [
          {
            type: 'tool-call',
            id: 'lsp-hover-4',
            name: 'lsp',
            arguments: JSON.stringify({
              operation: 'hover',
              file_path: 'src/app.ts',
              line: 3,
              character: appCallCol,
            }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(20, 10) },
        ]
      }
      return [
        { type: 'text-delta', text: 'LSP definition, implementation, references, and hover verified.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(15, 8) },
      ]
    })

    const handle = await ctx.agents.create({
      sessionId: SessionId('sess-s7-lsp'),
      meta: { cwd: workspaceDir, ownerKind: 'direct' },
      agentOptions: { provider: 'scripted', model: 'tzs-s7-lsp-model' },
    })

    // Wait for typescript-language-server's asynchronous tsconfig project load before scripted queries fire back-to-back.
    const warmupDeadline = Date.now() + 10_000
    while (Date.now() < warmupDeadline) {
      const probe = await ctx.lsp.query({
        operation: 'hover',
        filePath: 'src/app.ts',
        position: { line: 2, character: appCallCol - 1 },
        workspaceRoot: workspaceDir,
      })
      if (probe.kind === 'hover' && probe.hover?.contents.includes('number')) break
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
    }

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Inspect computeSum and Shape with goToDefinition, goToImplementation, findReferences, and hover.' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(observed).toHaveLength(6)
    const afterAppDefText = flattenText(observed[1]!)
    const afterShapesDefText = flattenText(observed[2]!)
    const afterImplText = flattenText(observed[3]!)
    const afterRefsText = flattenText(observed[4]!)
    const afterHoverText = flattenText(observed[5]!)

    expect(afterAppDefText).toContain('src/shapes.ts:10:')
    expect(afterShapesDefText).toContain('src/shapes.ts:10:')
    expect(afterImplText).toContain('src/shapes.ts:5:')
    expect(afterRefsText).toContain('src/shapes.ts:10:')
    expect(afterRefsText).toContain('src/app.ts:3:')
    expect(afterHoverText).toContain('computeSum')
    expect(afterHoverText).toContain('number')

    await expect(
      ctx.lsp.query({
        operation: 'hover',
        filePath: 'unknown.xyz',
        position: { line: 0, character: 0 },
        workspaceRoot: workspaceDir,
      }),
    ).rejects.toSatisfy((error: unknown) => error instanceof LspError && error.code === 'LSP_UNAVAILABLE')
  })

  it('discovers local Chrome/Edge, launches BrowserUsePlaywrightMcp, navigates and clicks DOM via ReactLoopAgent (Golden K1)', { timeout: 180_000 }, async () => {
    const missingBrowser = discoverBrowserExecutable({
      env: {},
      extraCandidates: [],
      skipPathLookup: true,
      skipDefaultCandidates: true,
    })
    expect(missingBrowser.available).toBe(false)
    if (!missingBrowser.available) {
      expect(missingBrowser.code).toBe('browser-driver-unavailable')
    }

    expect(
      defaultWindowsBrowserCandidates({ ProgramFiles: '/opt/program-files', 'ProgramFiles(x86)': '/opt/program-files-x86' }).length,
    ).toBe(4)
    expect(defaultWindowsBrowserCandidates({})).toEqual([])
    const browser = discoverBrowserExecutable()
    expect(browser.available).toBe(true)
    if (!browser.available) return

    expect(() => validateBrowserMcpConfig({ mode: 'attach', endpoint: 'http://127.0.0.1:9222' })).not.toThrow()
    expect(() => validateBrowserMcpConfig({ mode: 'attach', endpoint: 'ws://127.0.0.1:9222/devtools/browser/1' })).not.toThrow()
    expect(() => validateBrowserMcpConfig({ mode: 'attach', endpoint: 'ftp://invalid.local' })).toThrow(/HTTP\(S\) or WS\(S\)/i)

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end([
        '<!doctype html>',
        '<html><body>',
        '<h1 id="title">Tzs Browser K1</h1>',
        '<button id="inc" onclick="document.getElementById(\'count\').textContent = String(Number(document.getElementById(\'count\').textContent) + 1)">Click</button>',
        '<span id="count">0</span>',
        '</body></html>',
      ].join(''))
    })
    await new Promise<void>(resolveReady => { server.listen(0, '127.0.0.1', () => { resolveReady() }) })
    cleanups.push(async () => {
      await new Promise<void>(resolveClose => { server.close(() => { resolveClose() }) })
    })
    const port = (server.address() as AddressInfo).port
    const targetUrl = `http://127.0.0.1:${port}/`

    const tempRoot = mkdtempSync(join(tmpdir(), 'tzs-s7-browser-'))
    const workspaceDir = join(tempRoot, 'workspace')
    mkdirSync(join(tempRoot, 'sessions'), { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })
    cleanups.push(() => { rmSync(tempRoot, { recursive: true, force: true }) })

    const ctx = await setupS7CoreContext(tempRoot, workspaceDir, cleanups)
    await ctx.plugin(BrowserUseRegistry)
    await ctx.plugin(McpResourceRuntime)
    await ctx.plugin(BrowserUsePlaywrightMcp, BrowserUsePlaywrightMcp.Config({
      mode: 'launch',
      headless: true,
      executablePath: browser.executablePath,
      // Launching Chromium plus the first navigate is the slow part of this case, and a shared
      // 2-core CI runner needs far longer for it than a developer machine. The case asserts that
      // the provider drives a real browser, not that a cold launch fits in 30 s.
      toolCallTimeoutMs: 90_000,
    }))

    expect(ctx.browserUse.providerName).toBe('playwright-mcp')
    expect(() => ctx.browserUse.register(brandString<BrowserUseProviderName>('duplicate-provider')))
      .toThrow(/already registered/i)

    let evalToolName = 'mcp__playwright-mcp__browser_evaluate'
    let navToolName = 'mcp__playwright-mcp__browser_navigate'

    const { observed } = registerDynamicScriptedProvider(ctx, 'scripted', 'tzs-s7-browser-model', (_req, step) => {
      if (step === 0) {
        return [
          {
            type: 'tool-call',
            id: 'pw-nav-1',
            name: navToolName,
            arguments: JSON.stringify({ url: targetUrl }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(25, 12) },
        ]
      }
      if (step === 1) {
        return [
          {
            type: 'tool-call',
            id: 'pw-eval-2',
            name: evalToolName,
            arguments: JSON.stringify({
              function: "() => { const h1 = document.getElementById('title')?.textContent; document.getElementById('inc')?.click(); const count = document.getElementById('count')?.textContent; return JSON.stringify({ h1, count }); }",
            }),
          },
          { type: 'finish', finishReason: 'tool-calls', usage: makeUsage(25, 12) },
        ]
      }
      return [
        { type: 'text-delta', text: 'Headless Playwright MCP verified page render and click.' },
        { type: 'finish', finishReason: 'stop', usage: makeUsage(15, 8) },
      ]
    })

    const handle = await ctx.agents.create({
      sessionId: SessionId('sess-s7-browser'),
      meta: { cwd: workspaceDir, ownerKind: 'direct' },
      agentOptions: { provider: 'scripted', model: 'tzs-s7-browser-model' },
    })

    const schemas = ctx.tools.schemas(handle.agent)
    const navTool = schemas.find(t => t.name === 'mcp__playwright-mcp__browser_navigate' || t.name.endsWith('browser_navigate'))
    const evalTool = schemas.find(t => t.name === 'mcp__playwright-mcp__browser_evaluate' || t.name.endsWith('browser_evaluate'))
    expect(navTool, 'expected playwright browser_navigate tool to be registered').toBeDefined()
    expect(evalTool, 'expected playwright browser_evaluate tool to be registered').toBeDefined()
    navToolName = navTool!.name
    evalToolName = evalTool!.name

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: `Open ${targetUrl}, verify heading, click #inc, and return DOM state.` }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(observed).toHaveLength(3)
    const afterNavText = flattenText(observed[1]!)
    const afterEvalText = flattenText(observed[2]!)
    expect(afterNavText).toContain(`Page URL: ${targetUrl}`)
    expect(afterEvalText).toContain('Tzs Browser K1')
    expect(afterEvalText).toContain('count')
    expect(afterEvalText).toContain('1')
  })
})
