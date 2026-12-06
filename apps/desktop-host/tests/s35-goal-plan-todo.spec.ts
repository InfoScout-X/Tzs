// 复用形态: F2 | 来源: apps/desktop-host/tests/s13-compaction-wired.spec.ts:37
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { startHost } from '@tzs/api'
import type { DirectGoalPlanTodoSnapshot } from '@tzs/contracts'
import type { LlmRequest, ModelDescriptor } from '@tzs/llm'
import { SessionId } from '@tzs/session'
import { AgentRunStore, type CodingAgentLlmPort } from '@tzs/worker-runtime'
import { DirectChatService } from '../src/direct-chat.ts'
import {
  applyDirectSlashCommand,
  emptyGoalPlanTodoState,
  inheritGoalPlanTodoState,
  parseDirectPromptCommand,
  parseDirectSlashCommand,
  todoCompletion,
} from '../src/direct-chat-goal-plan-todo.ts'

const model: ModelDescriptor = {
  id: 'goal-plan-test',
  provider: 'workbuddy',
  displayName: 'Goal plan test',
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

const owner = { id: 'session-owner', role: 'owner' } as const

function boot() {
  const root = mkdtempSync(join(tmpdir(), 'tzs-s35-gpt-'))
  const runStore = new AgentRunStore(join(root, 'runs.sqlite'))
  const requests: LlmRequest[] = []
  const llm: CodingAgentLlmPort = {
    listProviders: () => [{ id: model.provider }],
    listModels: () => [model],
    resolveModel: () => model,
    async * stream(_provider, request) {
      requests.push(request)
      yield { type: 'text-delta', text: 'Recorded.' }
      yield { type: 'finish', finishReason: 'stop' }
    },
  }
  const open = () => new DirectChatService({ stateDir: root, spillDir: join(root, 'spill'), runStore, llm })
  const service = open()
  onTestFinished(async () => {
    await service.dispose()
    runStore.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, runStore, requests, llm, service, open }
}

async function session(root: string, service: DirectChatService): Promise<string> {
  const created = await service.port.createSession({
    workspaceDir: root, title: 'Goal plan fixture', provider: model.provider, modelId: model.id,
  })
  return created.sessionId
}

async function pollIdle(service: DirectChatService, sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const detail = await service.port.getSession(sessionId)
    if (detail.turnState === 'idle') return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('turn did not settle')
}

it('parses only its own commands and leaves /plan off and unknown lines alone', () => {
  expect(parseDirectSlashCommand('/plan off')).toBeUndefined()
  expect(parseDirectSlashCommand('/help')).toBeUndefined()
  expect(parseDirectSlashCommand('/goalfoo')).toBeUndefined()
  expect(parseDirectSlashCommand('/goal pause now')).toMatchObject({ kind: 'goal', action: 'pause', argument: 'now' })
  expect(parseDirectSlashCommand('/todo 写文档')).toMatchObject({ kind: 'todo', action: 'add', argument: '写文档' })
  expect(parseDirectSlashCommand('/plan approve 7')).toMatchObject({ kind: 'plan', action: 'approve', argument: '7' })
})

it('intercepts a state command only from one plain text prompt part', () => {
  expect(parseDirectPromptCommand([{ type: 'text', text: ' /goal 修复三个Todo ' }]))
    .toMatchObject({ kind: 'goal', action: 'create', argument: '修复三个Todo' })
  expect(parseDirectPromptCommand([{ type: 'text', text: '/todo' }])).toMatchObject({ kind: 'todo', action: 'list' })
  expect(parseDirectPromptCommand([{ type: 'text', text: '/plan off' }])).toBeUndefined()
  expect(parseDirectPromptCommand([{ type: 'text', text: '普通文本' }])).toBeUndefined()
  expect(parseDirectPromptCommand([{ type: 'text', text: '/goal 目标' }, { type: 'text', text: '附件说明' }]))
    .toBeUndefined()
  expect(parseDirectPromptCommand([{ type: 'image', text: '/goal 目标' }])).toBeUndefined()
})

it('G-GOAL-PLAN keeps a goal, three todos and an unapproved plan across a Host restart without a model call', async () => {
  const { root, requests, service, open } = boot()
  const sessionId = await session(root, service)

  expect((await service.port.sendMessage(sessionId, { text: '/goal 修复三个Todo' })).commandResult)
    .toContain('Goal started: 修复三个Todo')
  for (const text of ['修复登录', '修复导出', '修复通知']) {
    await service.port.sendMessage(sessionId, { text: `/todo add ${text}` })
  }
  const afterTodos = service.readGoalPlanTodo(sessionId)
  expect(afterTodos.completion).toEqual({ done: 0, total: 3, percent: 0 })
  expect(afterTodos.goal).toMatchObject({ objective: '修复三个Todo', status: 'active', revision: 1 })
  expect(afterTodos.plan).toBeNull()
  expect(requests).toHaveLength(0)

  await service.port.sendMessage(sessionId, { text: '/plan 创建sa-smoke' })
  const drafted = service.readGoalPlanTodo(sessionId)
  expect(drafted.plan).toMatchObject({ objective: '创建sa-smoke', status: 'awaiting_approval', revision: 2 })
  expect(drafted.plan?.steps.map(step => step.text)).toEqual(['修复登录', '修复导出', '修复通知'])
  expect(requests).toHaveLength(0)

  const detail = await service.port.getSession(sessionId)
  expect(detail.events.filter(event => event.kind === 'system-notice').map(event => event.payload['command']))
    .toEqual(expect.arrayContaining(['/goal', '/todo add', '/plan']))

  await service.dispose()
  const restarted = open()
  onTestFinished(async () => { await restarted.dispose() })
  const restored = restarted.readGoalPlanTodo(sessionId)
  expect(restored.goal?.objective).toBe('修复三个Todo')
  expect(restored.plan).toMatchObject({ objective: '创建sa-smoke', status: 'awaiting_approval', revision: 2 })
  expect(restored.todos).toHaveLength(3)
  expect(requests).toHaveLength(0)
})

it('does not run an unapproved plan and keeps approval from widening tool permissions', async () => {
  const { root, requests, service } = boot()
  const sessionId = await session(root, service)
  await service.port.updateSession(sessionId, { permissionPreset: 'read-only' })
  await service.port.sendMessage(sessionId, { text: '/goal 修复三个Todo' })
  await service.port.sendMessage(sessionId, { text: '/todo 修复登录' })
  await service.port.sendMessage(sessionId, { text: '/plan 创建sa-smoke' })

  await expect(service.port.sendMessage(sessionId, { text: '/plan complete' }))
    .rejects.toMatchObject({ code: 'not-terminal' })
  expect(requests).toHaveLength(0)
  expect(service.readGoalPlanTodo(sessionId).plan?.status).toBe('awaiting_approval')

  const approved = await service.port.sendMessage(sessionId, { text: '/plan approve' })
  expect(approved.commandResult).toContain('Approved by session-owner')
  expect(service.readGoalPlanTodo(sessionId).plan).toMatchObject({ status: 'approved' })
  expect((await service.port.getSession(sessionId)).permissionPreset).toBe('read-only')
  expect(requests).toHaveLength(0)

  await service.port.sendMessage(sessionId, { text: '开始执行计划' })
  await pollIdle(service, sessionId)
  expect(requests).toHaveLength(1)
  expect(service.readGoalPlanTodo(sessionId).plan?.status).toBe('executing')
  expect((await service.port.sendMessage(sessionId, { text: '/plan complete' })).commandResult).toBe('Plan completed.')
  expect(service.readGoalPlanTodo(sessionId).plan).toMatchObject({ status: 'completed' })
})

it('rejects, revises, refuses stale revisions and keeps one audit per decision', async () => {
  const { root, requests, service } = boot()
  const sessionId = await session(root, service)
  await service.port.sendMessage(sessionId, { text: '/goal 修复三个Todo' })
  await service.port.sendMessage(sessionId, { text: '/plan 创建sa-smoke' })
  const planId = service.readGoalPlanTodo(sessionId).plan?.planId
  expect(planId).toEqual(expect.any(String))

  await expect(service.port.sendMessage(sessionId, { text: '/plan approve 1' }))
    .rejects.toMatchObject({ code: 'stale-revision' })
  const currentRevision = service.readGoalPlanTodo(sessionId).plan!.revision
  await expect(service.decideGoalPlan(sessionId, planId!, 'approve', currentRevision, { id: 'u2', role: 'member' }))
    .rejects.toMatchObject({ code: 'unauthorized' })

  expect((await service.port.sendMessage(sessionId, { text: '/plan reject 先别动' })).commandResult)
    .toContain('Plan rejected')
  expect(service.readGoalPlanTodo(sessionId).plan).toMatchObject({
    status: 'rejected',
    approvals: [expect.objectContaining({ decision: 'rejected', actorId: 'session-owner', note: '先别动' })],
  })
  expect((await service.port.sendMessage(sessionId, { text: '/plan reject' })).commandResult)
    .toContain('already rejected')

  // A rejected plan is not running: a new plan starts clean and the old audit is kept aside.
  await service.port.sendMessage(sessionId, { text: '/plan 创建sa-smoke v2' })
  const fresh = service.readGoalPlanTodo(sessionId).plan
  expect(fresh).toMatchObject({ status: 'awaiting_approval' })
  const revision = fresh!.revision
  expect((await service.port.sendMessage(sessionId, { text: '/plan revise 补充回滚步骤' })).commandResult)
    .toContain('back to drafting')
  expect(service.readGoalPlanTodo(sessionId).plan?.status).toBe('drafting')
  await service.port.sendMessage(sessionId, { text: '/plan present' })
  const represented = service.readGoalPlanTodo(sessionId).plan
  expect(represented?.status).toBe('awaiting_approval')
  expect(represented!.revision).toBe(revision + 2)

  // Concurrent decisions with the same revision: exactly one wins, the stale one is a 409.
  const settled = await Promise.allSettled([
    service.decideGoalPlan(sessionId, represented!.planId, 'approve', represented!.revision, owner),
    service.decideGoalPlan(sessionId, represented!.planId, 'reject', represented!.revision, owner),
  ])
  expect(settled.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected'])
  const rejection = settled.find(item => item.status === 'rejected') as PromiseRejectedResult
  expect(rejection.reason).toMatchObject({ code: expect.stringMatching(/stale-revision|not-terminal/u) })
  expect(service.readGoalPlanTodo(sessionId).plan?.approvals.filter(item => item.decision === 'approved')).toHaveLength(1)
  expect(requests).toHaveLength(0)
})

it('replays a repeated client request id and never duplicates a todo', async () => {
  const { root, requests, service, open } = boot()
  const sessionId = await session(root, service)
  const first = await service.port.sendMessage(sessionId, { text: '/todo add 只加一次', clientRequestId: 'req-1' })
  const replay = await service.port.sendMessage(sessionId, { text: '/todo add 只加一次', clientRequestId: 'req-1' })
  expect(replay.commandResult).toBe(first.commandResult)
  expect(service.readGoalPlanTodo(sessionId).todos).toHaveLength(1)
  expect((await service.port.getSession(sessionId)).events.at(-1)?.payload['text']).toContain('replayed by idempotency key')

  // Goal transitions are naturally idempotent; the audit stays single.
  await service.port.sendMessage(sessionId, { text: '/goal 修复三个Todo' })
  await service.port.sendMessage(sessionId, { text: '/plan 计划一次' })
  await service.port.sendMessage(sessionId, { text: '/plan approve' })
  await service.port.sendMessage(sessionId, { text: '/plan approve' })
  const approved = service.readGoalPlanTodo(sessionId).plan
  expect(approved?.approvals).toHaveLength(1)

  await service.dispose()
  const restarted = open()
  onTestFinished(async () => { await restarted.dispose() })
  const afterRestart = await restarted.port.sendMessage(sessionId, { text: '/todo add 只加一次', clientRequestId: 'req-1' })
  expect(afterRestart.commandResult).toBe(first.commandResult)
  expect(restarted.readGoalPlanTodo(sessionId).todos).toHaveLength(1)
  expect(requests).toHaveLength(0)
})

it('runs todo CRUD, ticks and completion without a model', async () => {
  const { root, requests, service } = boot()
  const sessionId = await session(root, service)
  for (const text of ['甲', '乙', '丙']) {
    await service.port.sendMessage(sessionId, { text: `/todo add ${text}` })
  }
  await service.port.sendMessage(sessionId, { text: '/todo done 2' })
  expect(service.readGoalPlanTodo(sessionId).completion).toEqual({ done: 1, total: 3, percent: 33 })
  await service.port.sendMessage(sessionId, { text: '/todo done 2' })
  expect(service.readGoalPlanTodo(sessionId).completion.done).toBe(1)
  await service.port.sendMessage(sessionId, { text: '/todo undone 2' })
  expect(service.readGoalPlanTodo(sessionId).completion.done).toBe(0)
  await service.port.sendMessage(sessionId, { text: '/todo remove 1' })
  expect(service.readGoalPlanTodo(sessionId).todos.map(item => item.text)).toEqual(['乙', '丙'])
  await service.port.sendMessage(sessionId, { text: '/todo clear' })
  expect(service.readGoalPlanTodo(sessionId).todos).toEqual([])
  expect(todoCompletion([])).toEqual({ done: 0, total: 0, percent: 0 })
  expect(requests).toHaveLength(0)
})

it('keeps illegal transitions off the record and a cancelled goal dead', async () => {
  const { root, service } = boot()
  const sessionId = await session(root, service)
  await service.port.sendMessage(sessionId, { text: '/goal 目标一' })
  await expect(service.port.sendMessage(sessionId, { text: '/goal 目标二' }))
    .rejects.toMatchObject({ code: 'conflict' })
  await service.port.sendMessage(sessionId, { text: '/goal cancel' })
  await expect(service.port.sendMessage(sessionId, { text: '/goal resume' }))
    .rejects.toMatchObject({ code: 'not-terminal' })
  await expect(service.port.sendMessage(sessionId, { text: '/goal complete' }))
    .rejects.toMatchObject({ code: 'not-terminal' })
  expect(service.readGoalPlanTodo(sessionId).goal).toMatchObject({ objective: '目标一', status: 'cancelled' })
  // A cancelled goal can be replaced by a new one, never revived.
  await service.port.sendMessage(sessionId, { text: '/goal 目标二' })
  expect(service.readGoalPlanTodo(sessionId).goal).toMatchObject({ objective: '目标二', status: 'active' })
})

it('forks a deep copy of goal, plan and todos so the child cannot rewrite the parent', () => {
  const state = emptyGoalPlanTodoState()
  const withTodos = applyDirectSlashCommand(state, { kind: 'todo', action: 'add', argument: '共享任务' }, { actor: owner })
  const child = inheritGoalPlanTodoState(withTodos.state)
  const ticked = applyDirectSlashCommand(child, { kind: 'todo', action: 'done', argument: '1' }, { actor: owner })
  expect(withTodos.state.todos[0]?.done).toBe(false)
  expect(ticked.state.todos[0]?.done).toBe(true)
})


it('exposes Goal/Plan/Todo over authenticated Host HTTP with server identity and durable stale-revision protection', async () => {
  const { root, requests, service, open } = boot()
  const sessionId = await session(root, service)
  let host = await startHost({ stateDirectory: root, directChat: service.port })
  const read = '/api/v1/sessions/' + sessionId + '/goal-plan-todo'
  const approve = '/api/v1/sessions/' + sessionId + '/plan/decide'
  const call = (path: string, method = 'GET', body?: unknown, authorized = true): Promise<Response> =>
    fetch(host.ready.origin + path, {
      method,
      headers: {
        'x-tzs-request': '1',
        ...(authorized ? { authorization: 'Bearer ' + host.ready.token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  let reopened: DirectChatService | undefined
  try {
    expect((await call(read, 'GET', undefined, false)).status).toBe(401)
    const empty = await call(read)
    expect(empty.status).toBe(200)
    expect(await empty.json()).toMatchObject({ goal: null, plan: null, todos: [] })
    for (const text of ['/goal Verify transport', '/todo add Inspect response', '/plan Deliver verified response']) {
      expect((await call('/api/v1/sessions/' + sessionId + '/messages', 'POST', { text })).status).toBe(202)
    }
    const response = (await (await call(read)).json()) as DirectGoalPlanTodoSnapshot
    expect(response.goal?.objective).toBe('Verify transport')
    expect(response.todos.map(item => item.text)).toEqual(['Inspect response'])
    expect(response.plan?.status).toBe('awaiting_approval')
    const input = { planId: response.plan?.planId, decision: 'approve', revision: response.plan?.revision }
    expect((await call(approve, 'POST', input, false)).status).toBe(401)
    expect((await call(approve, 'POST', { ...input, actor: { role: 'admin' } })).status).toBe(400)
    expect((await call(approve, 'POST', { ...input, revision: 0 })).status).toBe(400)
    const approved = await call(approve, 'POST', input)
    expect(approved.status).toBe(200)
    expect(await approved.json()).toMatchObject({
      plan: { status: 'approved', approvals: [{ actorId: 'root_user', actorRole: 'owner', decision: 'approved' }] },
    })
    const stale = await call(approve, 'POST', { ...input, decision: 'reject' })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: { code: 'stale-revision' } })
    expect(requests).toHaveLength(0)

    await host.shutdown()
    await service.dispose()
    reopened = open()
    host = await startHost({ stateDirectory: root, directChat: reopened.port })
    expect(await (await call(read)).json()).toMatchObject({
      goal: { objective: 'Verify transport' },
      plan: { status: 'approved' },
      completion: { done: 0, total: 1 },
    })
  } finally {
    await host.shutdown()
    await reopened?.dispose()
  }
})


it('mounts Goal/Plan/Todo in the native composer command registry without invoking a model', async () => {
  const { root, requests, service } = boot()
  const sessionId = SessionId(await session(root, service))
  const agent = await service.resolveRpcAgent(sessionId)
  const catalog = await service.rpcCommandList(agent)
  for (const name of ['goal', 'plan', 'todo']) {
    expect(catalog.find(command => command.name === name)).toMatchObject({
      input: { sessionPrompt: true },
    })
  }
  const signal = new AbortController().signal
  for (const line of ['/goal Native composer', '/todo add Verify UI', '/plan Native release']) {
    expect(await service.rpcCommandExecute(agent, line, [], signal)).toMatchObject({ result: { kind: 'success' } })
  }
  expect(service.readGoalPlanTodo(sessionId)).toMatchObject({
    goal: { objective: 'Native composer' },
    plan: { objective: 'Native release', status: 'awaiting_approval' },
    todos: [{ text: 'Verify UI', done: false }],
  })
  expect(requests).toHaveLength(0)
})
