// 复用形态: F2 | 来源: apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts:113
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import * as commandCompact from '@tzs/command-compact'
import BasicCompactionEngine from '@tzs/compaction-basic'
import { SelectionLedger, TokenCalibrator, estimateMessagesTokens } from '@tzs/context-forge'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@tzs/llm'
import type { LlmRequest, ModelDescriptor } from '@tzs/llm'
import { AgentRunStore, type CodingAgentLlmPort } from '@tzs/worker-runtime'
import { DirectChatService } from '../src/direct-chat.ts'

const model: ModelDescriptor = {
  id: 'compact-test',
  provider: 'workbuddy',
  displayName: 'Compaction test',
  wire: 'openai-chat',
  contextWindow: 128_000,
  maxOutputTokens: 4096,
  wireOverheadTokens: 16,
  vision: false,
  isFree: true,
  reasoning: { supported: false, canDisable: true, efforts: ['off'], defaultEffort: 'off', dialect: 'reasoning_effort', alwaysThinkingFactor: 1 },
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

async function boot(
  compaction: boolean, beforeSummary?: () => Promise<string | void>, beforePrompt?: () => Promise<void>,
  overflowModel?: ModelDescriptor,
) {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s18-compact-'))
  const routedModel = overflowModel ?? model
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const ledger = new SelectionLedger({ dbPath: join(root, 'context-ledger.sqlite') })
  const requests: LlmRequest[] = []
  const summaryErrors: unknown[] = []
  const llm: CodingAgentLlmPort = {
    listProviders: () => [{ id: model.provider }],
    listModels: () => [routedModel],
    resolveModel: () => routedModel,
    async * stream(_provider, request) {
      requests.push(request)
      const summary = request.purpose === 'compaction' ? await beforeSummary?.() : await beforePrompt?.()
      yield { type: 'text-delta', text: request.purpose === 'compaction'
        ? summary ?? JSON.stringify({
          schemaVersion: 1, summary: 'Carry forward REQUIREMENT-173, DECISION-614, and NEXT-619.',
          keyFacts: ['The original turn established these markers.'], openQuestions: [],
          evidenceRefs: ['source-1'], tokenCount: 50,
        })
        : 'Recorded.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  }
  const openService = () => new DirectChatService({
    stateDir: root, spillDir: join(root, 'spill'), runStore, llm,
    contextForge: { ledger, calibrator: new TokenCalibrator() },
    configureContext: async ctx => {
      ctx.on('compaction/summary-error', ({ error }, next) => {
        summaryErrors.push(error)
        return next()
      })
      if (compaction) {
        await ctx.plugin(BasicCompactionEngine, overflowModel === undefined ? { auto: false }
          : { thresholdRatio: 0.99, headroomTokens: 0, maxTokens: 512 })
        await ctx.plugin(commandCompact)
      }
    },
  })
  const service = openService()
  onTestFinished(async () => {
    await service.dispose()
    ledger.close()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  })
  const session = await service.port.createSession({
    title: 'Compaction fixture', workspaceDir: root, provider: model.provider, modelId: model.id,
  })
  return { service, openService, sessionId: session.sessionId, requests, ledger, summaryErrors, ledgerPath: join(root, 'context-ledger.sqlite') }
}

it('G-1 returns compaction-unavailable for a host without a compaction command', async () => {
  const { service, sessionId, ledger } = await boot(false)
  await expect(service.port.sendMessage(sessionId, { text: '/compact' }))
    .rejects.toMatchObject({ code: 'compaction-unavailable' })
  expect(ledger.count(sessionId)).toBe(0)
})

it('G-1 treats a new session as empty without calling a model or writing a ledger row', async () => {
  const { service, sessionId, requests, ledger } = await boot(true)
  expect((await service.port.sendMessage(sessionId, { text: '/compact' })).commandResult)
    .toBe('No compactable history yet.')
  expect(requests).toHaveLength(0)
  expect(ledger.count(sessionId)).toBe(0)
})

it('C6 queues /compact behind a running prompt and never sends it to the model as chat', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { service, sessionId, requests } = await boot(true, undefined, async () => {
    entered.resolve()
    await release.promise
  })
  await service.port.sendMessage(sessionId, { text: 'Preserve this prompt. '.repeat(400) })
  await entered.promise
  const compact = service.port.sendMessage(sessionId, { text: '/compact' })
  try {
    expect(requests).toHaveLength(1)
    expect((await service.port.getSession(sessionId)).turnState).not.toBe('compacting')
  } finally {
    release.resolve()
  }
  await expect(compact).resolves.toMatchObject({ delivery: 'followup', commandResult: expect.stringMatching(/^Compacted/) })
  expect(requests.map(request => request.purpose)).toEqual([undefined, 'compaction'])
  expect(JSON.stringify(requests[0]?.messages)).not.toContain('/compact')
})

it('T4 runs the existing command and carries a smaller, checkpointed prompt forward', async () => {
  const enteredSummary = Promise.withResolvers<void>()
  const releaseSummary = Promise.withResolvers<void>()
  const { service, openService, sessionId, requests, ledger, ledgerPath } = await boot(true, async () => {
    enteredSummary.resolve()
    await releaseSummary.promise
  })
  const ask = async (text: string) => {
    await service.port.sendMessage(sessionId, { text })
    await expect.poll(async () => {
      const snapshot = await service.port.getSession(sessionId)
      if (snapshot.turnState === 'error') throw new Error(JSON.stringify(snapshot.events.slice(-3)))
      return snapshot.turnState
    }).toBe('idle')
  }
  const markers = 'REQUIREMENT-173 DECISION-614 NEXT-619'
  await ask(`${markers} ${'Original context detail. '.repeat(1000)}`)
  await ask('The thread is ready for review.')
  const before = estimateMessagesTokens(requests.at(-1)!.messages)
  const pending = service.port.sendMessage(sessionId, { text: '/compact' })
  await enteredSummary.promise
  try {
    const queued = await service.port.sendMessage(sessionId, { text: 'Confirm the queued turn.' })
    expect(queued.delivery).toBe('followup')
    expect(requests.at(-1)?.purpose).toBe('compaction')
  } finally {
    releaseSummary.resolve()
  }
  const result = await pending
  expect(result.commandResult).toMatch(/^Compacted/)
  expect(requests.some(request => request.purpose === 'compaction')).toBe(true)
  const checkpoint = ledger.queryBySession(sessionId).find(row => row.buildId.startsWith('checkpoint:'))!
  expect(checkpoint).toBeDefined()
  await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  const next = requests.at(-1)!
  const after = estimateMessagesTokens(next.messages)
  expect(after).toBeLessThanOrEqual(before * 0.7)
  console.info(`S18 T4 outbound token estimate: ${before} → ${after}`)
  for (const marker of markers.split(' ')) expect(JSON.stringify(next.messages)).toContain(marker)
  await service.dispose()
  const db = new DatabaseSync(ledgerPath)
  try {
    db.prepare('DELETE FROM context_selection_ledger WHERE build_id = ?').run(checkpoint.buildId)
  } finally {
    db.close()
  }
  const restarted = openService()
  try {
    expect(ledger.getByBuildId(checkpoint.buildId)).toBeUndefined()
    await restarted.port.sendMessage(sessionId, { text: 'Continue after restart.' })
    await expect.poll(async () => (await restarted.port.getSession(sessionId)).turnState).toBe('idle')
    expect(ledger.queryBySession(sessionId).filter(row => row.buildId.startsWith('checkpoint:'))).toHaveLength(1)
    expect(ledger.getByBuildId(checkpoint.buildId)).toBeDefined()
    expect(requests.filter(request => request.purpose === 'compaction')).toHaveLength(1)
  } finally {
    await restarted.dispose()
  }
})

it('G-1 leaves the committed checkpoint available after a summarizer failure', async () => {
  let failSummary = false
  const { service, sessionId, requests, ledger } = await boot(true, async () => {
    if (failSummary) throw new Error('private-compaction-diagnostic-726')
  })
  const ask = async (text: string) => {
    await service.port.sendMessage(sessionId, { text })
    await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  }
  await ask('First context. '.repeat(140))
  await ask('First session note')
  await service.port.sendMessage(sessionId, { text: '/compact' })
  const original = ledger.queryBySession(sessionId).find(row => row.buildId.startsWith('checkpoint:'))
  expect(original).toBeDefined()
  await ask('Second context. '.repeat(170))
  await ask('Second session note')
  failSummary = true
  await expect(service.port.sendMessage(sessionId, { text: '/compact' })).rejects.toMatchObject({ code: 'conflict' })
  expect(ledger.queryBySession(sessionId).filter(row => row.buildId.startsWith('checkpoint:'))).toEqual([original])
  expect(JSON.stringify(await service.port.getSession(sessionId))).not.toContain('private-compaction-diagnostic-726')
  await ask('Check remaining work')
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('REQUIREMENT-173')
})

it('G-1 rejects an M5 snapshot with missing evidence and preserves the prior checkpoint', async () => {
  let invalid = false
  const { service, sessionId, ledger } = await boot(true, async () => JSON.stringify({
    schemaVersion: 1, summary: 'Validated checkpoint.', keyFacts: ['Remember the original decision.'],
    openQuestions: [], evidenceRefs: invalid ? [] : ['source-1'], tokenCount: 32,
  }))
  const ask = async (text: string) => {
    await service.port.sendMessage(sessionId, { text })
    await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('idle')
  }
  await ask('Original history. '.repeat(160))
  await service.port.sendMessage(sessionId, { text: '/compact' })
  const checkpoints = () => ledger.queryBySession(sessionId).filter(row => row.buildId.startsWith('checkpoint:'))
  const before = checkpoints()
  expect(before).toHaveLength(1)
  await ask('New history. '.repeat(160))
  invalid = true
  await expect(service.port.sendMessage(sessionId, { text: '/compact' })).rejects.toMatchObject({ code: 'conflict' })
  expect(checkpoints()).toEqual(before)
})

it.each(['commits all chunks', 'rejects an invalid later chunk'])('T5 provider overflow %s on the original route', async outcome => {
  let overflow = false
  let summarized = 0
  const { service, sessionId, requests, ledger, summaryErrors } = await boot(true, async () => {
    if (++summarized === 2 && outcome === 'rejects an invalid later chunk') {
      return '{"summary":"Incomplete snapshot"}'
    }
  }, async () => {
    if (!overflow) return
    overflow = false
    throw new LlmError('Fixture overflow', CONTEXT_WINDOW_EXCEEDED_CODE)
  }, {
    ...model, contextWindow: 12_000, maxOutputTokens: 512,
    reasoning: { ...model.reasoning, supported: true, canDisable: false, efforts: ['low'], defaultEffort: 'low' },
  })
  const ask = async (text: string) => {
    await service.port.sendMessage(sessionId, { text })
    await expect.poll(async () => {
      const snapshot = await service.port.getSession(sessionId)
      if (snapshot.turnState === 'error') {
        throw new Error(JSON.stringify({
          events: snapshot.events.slice(-2), summaryErrors: summaryErrors.map(String),
          requests: requests.map(request => [request.purpose, request.reasoningEffort, estimateMessagesTokens(request.messages)]),
        }))
      }
      return snapshot.turnState
    }).toBe('idle')
  }
  for (const item of ['first', 'second', 'third']) await ask(`${item} ${'history detail. '.repeat(600)}`)
  expect(requests.every(request => request.purpose !== 'compaction')).toBe(true)
  overflow = true
  if (outcome === 'rejects an invalid later chunk') {
    await service.port.sendMessage(sessionId, { text: 'Continue from the prior history.' })
    await expect.poll(async () => (await service.port.getSession(sessionId)).turnState).toBe('error')
    expect(summaryErrors.map(String)).toContain('Error: Compaction snapshot failed validation.')
    expect(summarized).toBe(2)
    expect(ledger.queryBySession(sessionId).filter(row => row.buildId.startsWith('checkpoint:'))).toHaveLength(0)
    await ask('Continue again on the original history.')
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('REQUIREMENT-173')
    return
  }
  await ask('Continue from the prior history.')
  const chunks = requests.filter(request => request.purpose === 'compaction')
  expect(chunks.length).toBeGreaterThan(1)
  expect(chunks.every(chunk => chunk.model === model.id && chunk.reasoningEffort === 'low')).toBe(true)
  expect(chunks.every(chunk => estimateMessagesTokens(chunk.messages) < 5_000)).toBe(true)
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('REQUIREMENT-173')
  expect(ledger.queryBySession(sessionId).filter(row => row.buildId.startsWith('checkpoint:'))).toHaveLength(1)
})
