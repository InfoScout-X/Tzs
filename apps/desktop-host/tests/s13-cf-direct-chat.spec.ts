// 复用形态: F2 | 来源: apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts:113
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Context } from '@tzs/cordis'
import { AmeMemoryStore } from '@tzs/ame-memory'
import * as commandCompact from '@tzs/command-compact'
import BasicCompactionEngine from '@tzs/compaction-basic'
import ToolResultPruner, { PRUNE_MARKER } from '@tzs/compaction-tool-result-pruner'
import { SelectionLedger, TokenCalibrator, estimateMessagesTokens, planModelContextBudget } from '@tzs/context-forge'
import { LlmService, type LlmRequest, type ModelDescriptor } from '@tzs/llm'
import LocalSpillStore from '@tzs/spill-local'
import * as spillPolicy from '@tzs/spill-policy'
import SessionProjectionRegistry from '@tzs/session-projection'
import { Session, SessionId } from '@tzs/session'
import { estimateContent } from '@tzs/token-meter/estimate'
import TokenMeter from '@tzs/token-meter'
import { AgentRunStore, CodingToolExecutor, ReactLoopWorkerAdapter } from '@tzs/worker-runtime'
import {
  DirectChatService, createPonytailPort, createPonytailWiring,
} from '../src/direct-chat.ts'

const model: ModelDescriptor = {
  id: 'budget-test',
  provider: 'workbuddy',
  displayName: 'Budget test',
  wire: 'openai-chat',
  contextWindow: 8192,
  maxOutputTokens: 1024,
  wireOverheadTokens: 16,
  vision: false,
  isFree: true,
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

async function launchWorker(
  worker: ReactLoopWorkerAdapter,
  runStore: AgentRunStore,
  workspaceDir: string,
  toolSurface: readonly string[] = [],
) {
  const id = randomUUID()
  const originId = randomUUID()
  const timestamp = new Date().toISOString()
  const workerId = `worker-${id}`
  runStore.setTicketConfig({ ticketId: id, workspaceDir, provider: model.provider, modelId: model.id })
  const result = await worker.launchTurn({
    ticketId: id, sessionId: workerId, attempt: 1, assignmentId: randomUUID(), leaseEpoch: 1,
    inputs: [], toolSurface,
    ticket: {
      id, title: 'Worker budget test', decisionId: randomUUID(),
      origin: { triggerId: originId, triggerIds: [originId] },
      channels: [], assignments: [], createdAt: timestamp, updatedAt: timestamp, revision: 1,
      mandate: {
        strength: 'explicit', policyVersion: 'test', basis: { via: 'addressed', addressed: 'direct' },
        actor: { id: 'test', source: 'local' }, scope: 'workspace',
      },
    },
  })
  expect(result.report, result.summary).toBe('ready')
  return workerId
}

it('T5 sends Direct Chat and real Worker requests through the shared ContextForge runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s18-outbound-'))
  const context = new Context()
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const ledger = new SelectionLedger({ dbPath: join(root, 'context-ledger.sqlite') })
  const memory = new AmeMemoryStore(join(root, 'ame.sqlite'))
  const calibrator = new TokenCalibrator()
  const contextForge = { ledger, calibrator }
  const selectedRequests: LlmRequest[] = []
  await context.plugin(LlmService)
  const llm = context.llm
  llm.registerProvider({
    id: model.provider,
    displayName: model.displayName,
    routes: [model.provider],
    listModels: () => [model],
    resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected a streamed request') },
    async * stream(request) {
      selectedRequests.push(request)
      yield { type: 'text-delta', text: 'Confirmed.' }
      yield {
        type: 'finish', finishReason: 'stop',
        usage: {
          inputTokens: 50, outputTokens: 3, totalPromptTokens: 50, totalTokens: 53,
          cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
        },
      }
    },
  })
  let runtime: Context | undefined
  const direct = new DirectChatService({ stateDir: root, spillDir: join(root, 'spill'), runStore, llm, llmService: llm,
    contextForge, memory, configureContext: async ctx => { runtime = ctx } })
  const worker = new ReactLoopWorkerAdapter({ stateDir: root, runStore, llm, llmService: llm, contextForge })
  try {
    const created = await direct.port.createSession({
      title: 'Direct budget test', workspaceDir: root, provider: model.provider, modelId: model.id,
    })
    await direct.port.sendMessage(created.sessionId, { text: 'Direct test work item' })
    await expect.poll(async () => (await direct.port.getSession(created.sessionId)).turnState).toBe('idle')
    const session = runtime!.sessions.get(SessionId(created.sessionId))!
    const alternate = Session.create(session.id, undefined, { ...session.header, cwd: `${created.workspaceDir}${sep}.${sep}` })
    expect(runtime!.get('ameScopes')?.(alternate)).toEqual([`workspace:${created.workspaceDir}`, `session:${session.id}`])
    const foreign = Session.create(session.id, undefined, { ...session.header, cwd: join(created.workspaceDir, 'other') })
    expect(runtime!.get('ameScopes')?.(foreign)).toEqual([])
    const workerId = await launchWorker(worker, runStore, root)
    expect(ledger.count(created.sessionId)).toBe(1)
    expect(ledger.count(workerId)).toBe(1)
    expect(selectedRequests).toHaveLength(2)
    for (const request of selectedRequests) {
      const tokens = estimateMessagesTokens(request.messages)
      expect(tokens).toBeGreaterThan(0)
      expect(tokens).toBeLessThanOrEqual(planModelContextBudget(model).totalBudget)
    }
    const stats = calibrator.getAllStats()
    expect(stats.ascii.sampleCount + stats.cjk.sampleCount + stats.json.sampleCount).toBe(2)
  } finally {
    await worker.dispose()
    await direct.dispose()
    await context.fiber.dispose()
    ledger.close()
    memory.close()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['below', 'exact', 'above', 'failed', 'absent', 'worker-above'] as const)(
  'F-3 / G-2 handles the %s spill policy case on the product tool path',
  async testCase => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s18-spill-'))
    const workspace = join(root, 'workspace')
    const spill = join(root, 'spill')
    mkdirSync(workspace)
    mkdirSync(spill)
    const path = 'sample.txt'
    writeFileSync(join(workspace, path), `  ${'spill marker 🚀 quoted content\n'.repeat(50)}  `, 'utf8')
    const args = { query: 'spill marker', path }
    const expected = (await new CodingToolExecutor(workspace).execute('search_text', args)).output
    const priced = estimateContent([{ type: 'text', text: expected }])
    const cap = testCase === 'below' ? priced + 1 : testCase === 'exact' ? priced : priced - 1
    const shouldSpill = testCase === 'above' || testCase === 'worker-above'
    class FailedSpillStore extends LocalSpillStore {
      override async saveText(): Promise<never> { throw new Error('untrusted-diagnostic-marker') }
    }
    const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
    const context = new Context()
    await context.plugin(LlmService)
    const llm = context.llm
    const observed: LlmRequest[] = []
    let locator: string | undefined
    let foreignReadAt: number | undefined
    llm.registerProvider({
      id: model.provider, displayName: model.displayName, routes: [model.provider],
      listModels: () => [model],
      resolveModel: id => id === model.id ? model : undefined,
      complete: async () => { throw new Error('Expected streaming') },
      async * stream(request) {
        observed.push(request)
        if (observed.length === foreignReadAt) {
          yield { type: 'tool-call', id: 'foreign-read', name: 'read_file', arguments: JSON.stringify({ path: locator }) }
          yield { type: 'finish', finishReason: 'tool-calls' }
          return
        }
        if (observed.length === 1) {
          yield { type: 'tool-call', id: 'search', name: 'search_text', arguments: JSON.stringify(args) }
          yield { type: 'finish', finishReason: 'tool-calls' }
          return
        }
        const latest = request.messages.findLast(message => message.role === 'tool')
        if (observed.length === 2 && shouldSpill && latest !== undefined) {
          const blocks = latest.content
          const tool = typeof blocks === 'string' ? undefined : blocks.find(block => block.type === 'tool-result')
          const result = tool?.content
          const response = typeof result === 'string' ? result : result?.map(block => block.type === 'text' ? block.text : '').join('')
          locator = response?.match(/Full formatted result stored at: (.+?)\. Use/u)?.[1]
          if (locator !== undefined) {
            yield { type: 'tool-call', id: 'read-spill', name: 'read_file', arguments: JSON.stringify({ path: locator, endLine: 3 }) }
            yield { type: 'finish', finishReason: 'tool-calls' }
            return
          }
        }
        yield { type: 'text-delta', text: 'Done.' }
        yield { type: 'finish', finishReason: 'stop' }
      },
    })
    const configureContext = async (ctx: Context) => {
      if (testCase !== 'absent') {
        await ctx.plugin(testCase === 'failed' ? FailedSpillStore : LocalSpillStore, { root: spill, cleanupPeriodDays: 0 })
      }
      await ctx.plugin(spillPolicy, { maxInlineTokens: cap })
      await ctx.plugin(ToolResultPruner)
    }
    const options = { stateDir: root, runStore, llm, llmService: llm, configureContext }
    const service = new DirectChatService({ ...options, spillDir: spill })
    const worker = new ReactLoopWorkerAdapter(options)
    onTestFinished(async () => {
      await worker.dispose()
      await service.dispose()
      await context.fiber.dispose()
      runStore.close()
      rmSync(root, { recursive: true, force: true })
    })
    if (testCase === 'worker-above') {
      await launchWorker(worker, runStore, workspace, ['search_text', 'read_file'])
    } else {
      const session = await service.port.createSession({
        title: 'Spill fixture', workspaceDir: workspace, provider: model.provider, modelId: model.id, permissionPreset: 'read-only',
      })
      await service.port.sendMessage(session.sessionId, { text: 'Find the spill markers.' })
      await expect.poll(async () => (await service.port.getSession(session.sessionId)).turnState).toBe('idle')
    }
    const second = JSON.stringify(observed[1]?.messages)
    expect(second).not.toContain('untrusted-diagnostic-marker')
    if (shouldSpill) {
      expect(locator).toBeDefined()
      expect(readFileSync(locator!, 'utf8')).toBe(expected)
      expect(JSON.stringify(observed[2]?.messages)).toContain('spill marker 🚀')
      expect(JSON.stringify(observed[2]?.messages)).not.toContain('Spill is not owned')
      foreignReadAt = observed.length + 1
      if (testCase === 'worker-above') {
        await launchWorker(worker, runStore, workspace, ['read_file'])
      } else {
        const other = await service.port.createSession({
          title: 'Other session', workspaceDir: workspace, provider: model.provider, modelId: model.id, permissionPreset: 'read-only',
        })
        await service.port.sendMessage(other.sessionId, { text: 'Read the specified file.' })
        await expect.poll(async () => (await service.port.getSession(other.sessionId)).turnState).toBe('idle')
      }
      const denied = JSON.stringify(observed[foreignReadAt]?.messages.filter(message => message.role === 'tool'))
      expect(denied).toContain('Spill is not owned by this session')
      expect(denied).not.toContain('spill marker 🚀')
    } else {
      expect(second).toContain(JSON.stringify(expected))
      expect(second).not.toContain('Full formatted result stored at:')
      expect(readdirSync(spill).filter(name => name.startsWith('session-'))).toEqual([])
    }
  },
)

it('F-4 preserves exact code points at the prune threshold and both ends above it', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(ToolResultPruner, { thresholdChars: 60, headChars: 5, tailChars: 5 })
  const atLimit = [{ type: 'text' as const, text: '𠮷'.repeat(60) }]
  const overLimit = [{ type: 'text' as const, text: '𠮷'.repeat(61) }]
  expect(ctx.toolResultPruner.pruneContent(atLimit)).toBeNull()
  expect(ctx.toolResultPruner.pruneContent(overLimit))
    .toEqual([{ type: 'text', text: `${'𠮷'.repeat(5)}${PRUNE_MARKER}${'𠮷'.repeat(5)}` }])
})

it('F-4 prunes over-limit history during Direct Chat compaction and keeps the original tool event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s18-prune-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const exact = `start-${'𠮷'.repeat(80)}-end`
  const over = `start-${'𠮷'.repeat(81)}-end`
  writeFileSync(join(workspace, 'exact.txt'), exact, 'utf8')
  writeFileSync(join(workspace, 'above.txt'), over, 'utf8')
  const executor = new CodingToolExecutor(workspace)
  const exactOutput = (await executor.execute('read_file', { path: 'exact.txt' })).output
  const overOutput = (await executor.execute('read_file', { path: 'above.txt' })).output
  const thresholdChars = Array.from(exactOutput).length
  expect(Array.from(overOutput)).toHaveLength(thresholdChars + 1)

  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const context = new Context()
  await context.plugin(LlmService)
  const llm = context.llm
  let ordinaryRequests = 0
  let summaryRequest: LlmRequest | undefined
  llm.registerProvider({
    id: model.provider, displayName: model.displayName, routes: [model.provider],
    listModels: () => [model], resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected streaming') },
    async * stream(request) {
      if (request.purpose === 'compaction') {
        summaryRequest = request
      } else if (++ordinaryRequests === 1) {
        for (const path of ['exact.txt', 'above.txt']) {
          yield { type: 'tool-call', id: path, name: 'read_file', arguments: JSON.stringify({ path }) }
        }
        yield { type: 'finish', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'Reviewed both inputs.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  })
  let runtime: Context | undefined
  const service = new DirectChatService({ stateDir: root, spillDir: join(root, 'spill'), runStore, llm, llmService: llm,
    configureContext: async ctx => {
      runtime = ctx
      await ctx.plugin(ToolResultPruner, { thresholdChars, headChars: 24, tailChars: 7 })
      await ctx.plugin(BasicCompactionEngine, { auto: false })
      await ctx.plugin(commandCompact)
    } })
  onTestFinished(async () => {
    await service.dispose()
    await context.fiber.dispose()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { sessionId } = await service.port.createSession({
    title: 'Prune fixture', workspaceDir: workspace, provider: model.provider, modelId: model.id, permissionPreset: 'read-only',
  })
  await service.port.sendMessage(sessionId, { text: `Read both input files. ${'Review details. '.repeat(30)}` })
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  const session = runtime!.sessions.get(SessionId(sessionId))!
  const original = session.snapshotEvents().find(event => event.type === 'tool/result' && JSON.stringify(event.data).includes(over))!
  expect(original).toBeDefined()
  await expect(service.port.sendMessage(sessionId, { text: '/compact' })).resolves.toMatchObject({
    commandResult: expect.stringMatching(/^Compacted/),
  })
  const sent = JSON.stringify(summaryRequest?.messages)
  expect(sent).toContain(exact)
  expect(sent).not.toContain(over)
  expect(sent).toContain(PRUNE_MARKER.trim())
  expect(sent).not.toContain('Full formatted result stored at:')
  const replacement = session.snapshotEvents().find(event => event.type === 'tool/result' && event.sourceEventSeqs?.includes(original.seq))
  expect(replacement).toBeDefined()
  expect(session.snapshotEvents()).toContainEqual(original)
})

const RULES = 'STANDING-RULES-MARKER: the smallest complete change wins.'

function systemText(request: LlmRequest | undefined): string {
  const head = request?.messages.find(message => message.role === 'system')
  if (head === undefined) return ''
  return typeof head.content === 'string'
    ? head.content
    : head.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
}

/**
 * Import the real mod at run time.
 *
 * A static import would drag `mods/` into the host program, which has no
 * `@tzs/plugin-api` ambient declaration; a computed specifier keeps TypeScript
 * out of it while Vitest still resolves and transpiles the module.
 */
async function loadPonytailRegister(): Promise<(on: unknown, options: unknown) => void> {
  const specifier = ['..', '..', '..', '..', 'mods', 'tzs-ponytail', 'hooks', 'register.ts'].join('/')
  const module = await import(specifier) as { register: (on: unknown, options: unknown) => void }
  return module.register
}

it('S19.2 mounts the real mod through the bridge, keeps the prefix stable, and records debt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s19-ponytail-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const context = new Context()
  await context.plugin(LlmService)
  const llm = context.llm
  const requests: LlmRequest[] = []
  let step = 0
  llm.registerProvider({
    id: model.provider, displayName: model.displayName, routes: [model.provider],
    listModels: () => [model], resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected streaming') },
    async * stream(request) {
      requests.push(request)
      if (request.purpose === 'compaction') { yield { type: 'finish', finishReason: 'stop' }; return }
      if (++step === 1) {
        yield {
          type: 'tool-call', id: 'write-1', name: 'write_file',
          arguments: JSON.stringify({ path: 'notes.ts', content: '// shortcut: no cache yet, add one when reads hurt\nexport const a = 1\n' }),
        }
        yield { type: 'finish', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'Done.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  })
  const register = await loadPonytailRegister()
  const port = createPonytailPort(runStore, () => RULES, createPonytailWiring(runStore, [
    { id: 'tzs-ponytail', root: '/mods/tzs-ponytail', register: (on) => { register(on, {}) } },
  ]))
  const service = new DirectChatService({
    stateDir: root, spillDir: join(root, 'spill'), runStore, llm, llmService: llm, ponytail: port,
  })
  onTestFinished(async () => {
    await service.dispose()
    await context.fiber.dispose()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  })

  const { sessionId } = await service.port.createSession({
    title: 'Ponytail fixture', workspaceDir: workspace, provider: model.provider, modelId: model.id,
  })
  await service.port.sendMessage(sessionId, { text: 'Write notes.ts.' })
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')

  // The real mod registered its named section on this agent: the section is in
  // the assembled prompt and carries the mod's own rule text, not the stub.
  const first = requests.find(request => request.purpose !== 'compaction')
  const before = systemText(first)
  expect(before).toContain('## The smallest complete change')
  expect(before.split('## The smallest complete change')).toHaveLength(2)
  expect(before).not.toContain(RULES)

  // The write turn reached the real ledger through the real bridge dispatch.
  // Forwarding is fire-and-forget on purpose — a mod must never delay or fail a
  // turn — so the store lands a few tasks after `turnState` reports idle.
  const ledgerKey = `tzs.project.${workspace.replaceAll('\\', '/')}`
  type Ledger = { entries: readonly { relPath: string; line: number; text: string }[] }
  await expect.poll(() => runStore.getSetting<Ledger>(ledgerKey)?.entries.length).toBe(1)
  const ledger = runStore.getSetting<Ledger>(ledgerKey)
  expect(ledger?.entries.map(entry => [entry.relPath, entry.line])).toEqual([['notes.ts', 1]])
  expect(ledger?.entries[0]?.text).toBe('no cache yet, add one when reads hurt')

  // `/ponytail off` through the real command the mod registered empties the slot
  // without disturbing the rest of the static prefix.
  await service.port.sendMessage(sessionId, { text: '/ponytail off' })
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  await service.port.sendMessage(sessionId, { text: 'Say done again.' })
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  const after = systemText(requests.filter(request => request.purpose !== 'compaction').at(-1))
  expect(after).not.toContain('## The smallest complete change')
  // Everything else survives byte for byte; only the rules run and one separator go.
  expect(after.length).toBeLessThan(before.length)
  expect(before).toContain(after.slice(0, Math.min(200, after.length)))
})

it('H-1 keeps the real SystemPrompt prefix byte-identical across workspaces and switches 1 → 0 → 1', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s19-h1-'))
  const first = join(root, 'workspace-one')
  const second = join(root, 'workspace-two')
  mkdirSync(first)
  mkdirSync(second)
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const context = new Context()
  await context.plugin(LlmService)
  const llm = context.llm
  const requests: LlmRequest[] = []
  llm.registerProvider({
    id: model.provider, displayName: model.displayName, routes: [model.provider],
    listModels: () => [model], resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected streaming') },
    async * stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'Ok.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  })
  const register = await loadPonytailRegister()
  let runtime: Context | undefined
  const service = new DirectChatService({
    stateDir: root, spillDir: join(root, 'spill'), runStore, llm, llmService: llm,
    configureContext: async ctx => { runtime = ctx },
    ponytail: createPonytailPort(runStore, () => RULES, createPonytailWiring(runStore, [
      { id: 'tzs-ponytail', root: '/mods/tzs-ponytail', register: (on) => { register(on, {}) } },
    ])),
  })
  onTestFinished(async () => {
    await service.dispose()
    await context.fiber.dispose()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  })

  const turn = async (sessionId: string, text: string) => {
    await service.port.sendMessage(sessionId, { text })
    await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  }
  const lastSystem = () => systemText(requests.filter(request => request.purpose !== 'compaction').at(-1))
  const lastContext = () => requests.at(-1)?.messages
    .filter(message => message.role === 'user')
    .flatMap(message => typeof message.content === 'string' ? [message.content]
      : message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
    .join('\n')

  const one = await service.port.createSession({
    title: 'H1 one', workspaceDir: first, provider: model.provider, modelId: model.id,
  })
  await turn(one.sessionId, 'First workspace.')
  const full = lastSystem()
  expect(full.split('## The smallest complete change')).toHaveLength(2)
  expect(lastContext()).toContain(`Workspace root: ${one.workspaceDir}`)
  expect(lastContext()).toContain('Permission preset: workspace-write')

  // A named slot is only trustworthy if its order is the registry's, not a
  // literal a test invented: read the real table off the live service.
  const systemPrompt = runtime!.get('systemPrompt') as {
    getSectionOrder(name: string): number
    getContextOrder(name: string): number
  }
  expect(systemPrompt.getSectionOrder('PONYTAIL_RULES')).toBe(100)
  expect(systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'))
    .toBeLessThan(systemPrompt.getSectionOrder('PONYTAIL_RULES'))
  expect(systemPrompt.getSectionOrder('PONYTAIL_RULES'))
    .toBeLessThan(systemPrompt.getSectionOrder('PLAN_POLICY'))
  // Process-specific facts must not sit in the cacheable prefix at all.
  expect(systemPrompt.getContextOrder('WORKING_DIRECTORY'))
    .toBeLessThan(systemPrompt.getContextOrder('HARNESS_SOURCE'))

  const two = await service.port.createSession({
    title: 'H1 two', workspaceDir: second, provider: model.provider, modelId: model.id,
    permissionPreset: 'read-only',
  })
  await turn(two.sessionId, 'Second workspace.')
  const other = lastSystem()
  // A different workspace changes the dynamic context and nothing else: the
  // static prefix is byte-identical, so the provider cache survives a cwd move.
  expect(other).toBe(full)
  expect(full).not.toContain(first)
  expect(full).not.toContain(second)
  expect(full).not.toContain('Workspace root:')
  expect(full).not.toContain('Permission preset:')
  expect(lastContext()).toContain(`Workspace root: ${two.workspaceDir}`)
  expect(lastContext()).toContain('Permission preset: read-only')

  // full → off → full on one session: one run, none, one — never re-registered.
  await turn(one.sessionId, '/ponytail off')
  await turn(one.sessionId, 'Off now.')
  const off = lastSystem()
  expect(off).not.toContain('## The smallest complete change')
  await turn(one.sessionId, '/ponytail full')
  await turn(one.sessionId, 'Full again.')
  const again = lastSystem()
  expect(again.split('## The smallest complete change')).toHaveLength(2)
  expect(again).toBe(full)

  // The other session never saw the level change.
  await turn(two.sessionId, 'Neighbour.')
  expect(lastSystem()).toBe(full)
})

it('H-2 keeps a real Worker out of the session level and leaves the ledger alone after release', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s19-h2-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const context = new Context()
  await context.plugin(LlmService)
  const llm = context.llm
  const requests: LlmRequest[] = []
  llm.registerProvider({
    id: model.provider, displayName: model.displayName, routes: [model.provider],
    listModels: () => [model], resolveModel: id => id === model.id ? model : undefined,
    complete: async () => { throw new Error('Expected streaming') },
    async * stream(request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'Ok.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  })
  const register = await loadPonytailRegister()
  const port = createPonytailPort(runStore, () => RULES, createPonytailWiring(runStore, [
    { id: 'tzs-ponytail', root: '/mods/tzs-ponytail', register: (on) => { register(on, {}) } },
  ]))
  const service = new DirectChatService({
    stateDir: root, spillDir: join(root, 'spill'), runStore, llm, llmService: llm, ponytail: port,
  })
  const worker = new ReactLoopWorkerAdapter({ stateDir: root, runStore, llm, llmService: llm })
  onTestFinished(async () => {
    await worker.dispose()
    await service.dispose()
    await context.fiber.dispose()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  })

  const turn = async (sessionId: string, text: string) => {
    await service.port.sendMessage(sessionId, { text })
    await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  }

  const direct = await service.port.createSession({
    title: 'H2 direct', workspaceDir: workspace, provider: model.provider, modelId: model.id,
  })
  await turn(direct.sessionId, 'Turn one.')
  await turn(direct.sessionId, '/ponytail off')

  // The controlling session is off; a Worker launched beside it must not pick
  // that up — it composes its own prompt and inherits no scoped section.
  await launchWorker(worker, runStore, workspace)
  const workerSystem = requests
    .map(request => systemText(request))
    .find(text => text.includes('Tzs SuperAgent Worker'))
  expect(workerSystem).toBeDefined()
  expect(workerSystem).not.toContain('## The smallest complete change')

  // The level also survives a handle teardown: the store still says off, so a
  // reopened session assembles without the rules.
  await turn(direct.sessionId, 'Turn two.')
  const directAfter = systemText(requests.filter(request => request.purpose !== 'compaction').at(-1))
  expect(directAfter).not.toContain('## The smallest complete change')

  // Releasing the session must stop late writes: the ledger is whatever the
  // turns left, and disposing again changes nothing.
  const ledgerKey = `tzs.project.${workspace.replaceAll('\\', '/')}`
  const before = JSON.stringify(runStore.getSetting(ledgerKey) ?? null)
  await service.port.deleteSession(direct.sessionId)
  await service.dispose()
  await worker.dispose()
  expect(JSON.stringify(runStore.getSetting(ledgerKey) ?? null)).toBe(before)
})
