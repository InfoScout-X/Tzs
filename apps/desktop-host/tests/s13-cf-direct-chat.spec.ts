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
  DirectChatService, PONYTAIL_LEVEL_KEY, createPonytailPort, type PonytailPort,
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

it('S19.2 mounts the standing-rules slot, forwards written paths, and announces session start', async () => {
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
          arguments: JSON.stringify({ path: 'notes.txt', content: 'hello\n' }),
        }
        yield { type: 'finish', finishReason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'Done.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  })
  const batches: { sessionId: string; relPaths: readonly string[] }[] = []
  const started: string[] = []
  const port: PonytailPort = {
    ...createPonytailPort(runStore, () => RULES),
    startSession: (sessionId) => { started.push(sessionId) },
    afterToolBatch: (sessionId, batch) => { batches.push({ sessionId, relPaths: batch.relPaths }) },
  }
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
  await service.port.sendMessage(sessionId, { text: 'Write notes.txt.' })
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')

  // The slot is named, sits in the static prefix, and carries the rules once.
  const first = requests.find(request => request.purpose !== 'compaction')
  expect(systemText(first)).toContain(RULES)
  expect(systemText(first).split(RULES)).toHaveLength(2)
  expect(readFileSync(join(workspace, 'notes.txt'), 'utf8')).toBe('hello\n')

  // session.start fired once for the handle, and the batch named only the write.
  expect(started).toEqual([sessionId])
  expect(batches).toEqual([{ sessionId, relPaths: ['notes.txt'] }])

  // Turning the level off empties the slot without disturbing the rest of the prompt.
  runStore.setSetting(PONYTAIL_LEVEL_KEY(sessionId), 'off')
  const before = systemText(first)
  await service.port.sendMessage(sessionId, { text: 'Say done again.' })
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  const after = systemText(requests.filter(request => request.purpose !== 'compaction').at(-1))
  expect(after).not.toContain(RULES)
  // Everything else survives byte for byte; only the rules run and its separator go.
  expect(after).toBe(before.replace(`\n\n${RULES}`, ''))
})
