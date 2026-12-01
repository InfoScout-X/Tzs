// 复用形态: F2 | 来源: apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts:113
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import * as commandCompact from '@tzs/command-compact'
import BasicCompactionEngine from '@tzs/compaction-basic'
import { SelectionLedger, TokenCalibrator, estimateMessagesTokens } from '@tzs/context-forge'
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

async function boot(compaction: boolean, beforeSummary?: () => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s18-compact-'))
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const ledger = new SelectionLedger({ dbPath: join(root, 'context-ledger.sqlite') })
  const requests: LlmRequest[] = []
  const llm: CodingAgentLlmPort = {
    listProviders: () => [{ id: model.provider }],
    listModels: () => [model],
    resolveModel: () => model,
    async * stream(_provider, request) {
      requests.push(request)
      if (request.purpose === 'compaction') await beforeSummary?.()
      yield { type: 'text-delta', text: request.purpose === 'compaction'
        ? 'Carry forward REQUIREMENT-173, DECISION-614, and NEXT-619.'
        : 'Recorded.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  }
  const openService = () => new DirectChatService({
    stateDir: root, spillDir: join(root, 'spill'), runStore, llm,
    contextForge: { ledger, calibrator: new TokenCalibrator() },
    configureContext: async ctx => {
      if (compaction) {
        await ctx.plugin(BasicCompactionEngine, { auto: false })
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
  return { service, openService, sessionId: session.sessionId, requests, ledger, ledgerPath: join(root, 'context-ledger.sqlite') }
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
