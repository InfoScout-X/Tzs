/**
 * Direct Chat goal / plan / todo command state machine (`35 §7.3`, `§8.1`, `§9.1`).
 *
 * The state rides on the Direct Chat session record, so a Host restart and a
 * Session fork read it back without a second store, and no command here reaches
 * the model: a recognised command returns its card and stops.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义不同构：@tzs/goal 的 GoalService 是 Cordis 单 Agent 投影，plan-mode 只折叠开关，都没有会话级 drafting/审批记录。
 * Q2 依赖方向：复用 GoalService 需要把 Cordis 服务挂进 Direct Chat 运行时，属 Host 注册范围。
 * Q3 实例：状态随会话持久化，无单例约束。
 * Q4 演化：仓内无对应上游可跟随。
 *
 * @module @tzs/desktop-host/direct-chat-goal-plan-todo
 */

import { randomUUID } from 'node:crypto'
import { ApiError } from '@tzs/contracts'

/** Goal lifecycle (`35 §6.2`). A cancelled goal is never revived. */
export type GoalStatus = 'active' | 'paused' | 'completed' | 'cancelled'

/** Plan lifecycle (`35 §6.2`, `§9.1`). */
export type PlanStatus =
  | 'drafting'
  | 'awaiting_approval'
  | 'approved'
  | 'rejected'
  | 'executing'
  | 'completed'
  | 'cancelled'

/** Who decided a plan: the session owner or an administrator (`§8.1`). */
export interface DirectActor {
  readonly id: string
  readonly role: 'owner' | 'admin' | 'member'
}

/** One persisted goal. `revision` grows on every accepted transition. */
export interface DirectGoal {
  readonly goalId: string
  readonly objective: string
  readonly status: GoalStatus
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** One step of a plan; `pending` until the plan completes. */
export interface DirectPlanStep {
  readonly stepId: string
  readonly text: string
  readonly status: 'pending' | 'done'
}

/** One durable approval decision, kept as the approval audit trail. */
export interface DirectPlanApproval {
  readonly approvalId: string
  readonly decision: 'approved' | 'rejected' | 'revised'
  readonly actorId: string
  readonly actorRole: DirectActor['role']
  /** Plan revision the decision was made on. */
  readonly revision: number
  readonly note?: string
  readonly decidedAt: string
}

/** One persisted plan. One plan is active per Session at a time. */
export interface DirectPlan {
  readonly planId: string
  readonly goalId?: string
  readonly objective: string
  readonly status: PlanStatus
  readonly steps: readonly DirectPlanStep[]
  readonly revision: number
  readonly approvals: readonly DirectPlanApproval[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** One todo item; `done` is the durable checkbox, completion is derived. */
export interface DirectTodo {
  readonly todoId: string
  readonly text: string
  readonly done: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly completedAt?: string
}

/** Card payload a Direct Chat surface can render instead of parsing text. */
export interface DirectGoalPlanTodoCard {
  readonly kind: 'goal' | 'plan' | 'todo'
  readonly title: string
  readonly status: string
  readonly revision: number
  readonly lines: readonly string[]
  readonly actions: readonly string[]
}

/** What one command returned, echoed by an idempotent replay. */
export interface DirectGoalPlanTodoResult {
  readonly command: string
  readonly text: string
  readonly card: DirectGoalPlanTodoCard
}

/** Persisted idempotency receipt (`35 §6.4`: `command:<sessionId>:<clientRequestId>`). */
interface DirectCommandReceipt {
  readonly key: string
  readonly result: DirectGoalPlanTodoResult
}

/** Per-session state; stored on the Direct Chat record as `goalPlanTodo`. */
export interface DirectGoalPlanTodoState {
  readonly revision: number
  readonly goal?: DirectGoal
  readonly plan?: DirectPlan
  /** Replaced plans, newest first, so an approval audit survives a new plan. */
  readonly planHistory: readonly DirectPlan[]
  readonly todos: readonly DirectTodo[]
  readonly receipts: readonly DirectCommandReceipt[]
}

/** Empty state for a session that never ran a command. */
export function emptyGoalPlanTodoState(): DirectGoalPlanTodoState {
  return { revision: 0, planHistory: [], todos: [], receipts: [] }
}

/** Todo completion, derived rather than stored (`§7.3`). */
export interface TodoCompletion {
  readonly done: number
  readonly total: number
  readonly percent: number
}

/**
 * Count finished todos.
 * @param todos - persisted items.
 * @returns done/total and a rounded percentage; an empty list is 0%.
 */
export function todoCompletion(todos: readonly DirectTodo[]): TodoCompletion {
  const total = todos.length
  const done = todos.filter(todo => todo.done).length
  return { done, total, percent: total === 0 ? 0 : Math.round((done / total) * 100) }
}

/** A recognised slash command. Everything else falls through to the next dispatcher. */
export type DirectSlashCommand =
  | { readonly kind: 'goal'; readonly action: 'show' | 'create' | 'pause' | 'resume' | 'cancel' | 'complete'; readonly argument?: string }
  | { readonly kind: 'plan'; readonly action: 'show' | 'create' | 'present' | 'approve' | 'reject' | 'revise' | 'complete' | 'cancel'; readonly argument?: string }
  | { readonly kind: 'todo'; readonly action: 'list' | 'add' | 'done' | 'undone' | 'remove' | 'clear'; readonly argument?: string }

const PLAN_VERBS = new Set(['present', 'approve', 'reject', 'revise', 'complete', 'cancel'])
const GOAL_VERBS = new Set(['pause', 'resume', 'cancel', 'complete'])
const TODO_VERBS = new Set(['list', 'add', 'a', 'done', 'undo', 'undone', 'remove', 'rm', 'clear'])

/**
 * Parse `/goal`, `/plan`, and `/todo` without claiming anything else.
 *
 * `/plan off` stays with the plan-mode layer that owns it, and an unknown verb
 * is passed through rather than guessed.
 * @param text - raw composer text.
 * @returns the command, or `undefined` when another dispatcher owns the line.
 */
export function parseDirectSlashCommand(text: string): DirectSlashCommand | undefined {
  const match = /^\/(goal|plan|todo)(?:\s+([\s\S]*))?$/u.exec(text.trim())
  if (match === null) return undefined
  const [, name = '', rest = ''] = match
  const trimmedRest = rest.trim()

  if (name === 'goal') {
    if (trimmedRest === '') return { kind: 'goal', action: 'show' }
    const [verb = '', ...tail] = trimmedRest.split(/\s+/u)
    const lower = verb.toLowerCase()
    if (GOAL_VERBS.has(lower)) {
      const argument = tail.join(' ').trim()
      return { kind: 'goal', action: lower as 'pause', ...(argument === '' ? {} : { argument }) }
    }
    return { kind: 'goal', action: 'create', argument: trimmedRest }
  }

  if (name === 'plan') {
    if (trimmedRest === '') return { kind: 'plan', action: 'show' }
    const [verb = '', ...tail] = trimmedRest.split(/\s+/u)
    const lower = verb.toLowerCase()
    if (lower === 'off') return undefined
    if (PLAN_VERBS.has(lower)) {
      const argument = tail.join(' ').trim()
      return { kind: 'plan', action: lower as 'approve', ...(argument === '' ? {} : { argument }) }
    }
    return { kind: 'plan', action: 'create', argument: trimmedRest }
  }

  if (trimmedRest === '') return { kind: 'todo', action: 'list' }
  const [verb = '', ...tail] = trimmedRest.split(/\s+/u)
  const lower = verb.toLowerCase()
  if (TODO_VERBS.has(lower)) {
    const action = lower === 'a' ? 'add' : (lower === 'undo' ? 'undone' : lower === 'rm' ? 'remove' : lower)
    const argument = tail.join(' ').trim()
    return { kind: 'todo', action: action as 'add', ...(argument === '' ? {} : { argument }) }
  }
  return { kind: 'todo', action: 'add', argument: trimmedRest }
}

/** Context one command is applied with. */
export interface ApplyCommandContext {
  readonly actor: DirectActor
  /** `command:<sessionId>:<clientRequestId>`; absent means no replay protection. */
  readonly idempotencyKey?: string
  /** Revision supplied by the caller; a mismatch is a 409 (`§7.3`). */
  readonly revision?: number
  /** Fixed clock for tests. */
  readonly now?: string
}

/** Outcome of one command. */
export interface ApplyCommandOutcome {
  readonly state: DirectGoalPlanTodoState
  readonly result: DirectGoalPlanTodoResult
  /** True when the idempotency key had already produced this result. */
  readonly replayed: boolean
}

const ACTIVE_PLAN_STATUSES: ReadonlySet<PlanStatus> = new Set<PlanStatus>([
  'drafting', 'awaiting_approval', 'approved', 'executing',
])

function illegal(message: string): never {
  throw new ApiError('not-terminal', message)
}

function staleRevision(plan: DirectPlan, supplied: number): never {
  throw new ApiError('stale-revision', `Plan revision ${String(plan.revision)} has moved past ${String(supplied)}`, {
    planId: plan.planId,
    revision: plan.revision,
    suppliedRevision: supplied,
  })
}

function assertMayDecide(actor: DirectActor): void {
  if (actor.role === 'member') {
    throw new ApiError('unauthorized', 'Only the session owner or an administrator may decide a plan')
  }
}

function draftSteps(state: DirectGoalPlanTodoState, objective: string): DirectPlanStep[] {
  const pending = state.todos.filter(todo => !todo.done).map(todo => todo.text)
  const texts = pending.length > 0 ? pending : [objective]
  return texts.map(text => ({ stepId: randomUUID(), text, status: 'pending' as const }))
}

function planCard(plan: DirectPlan, actions?: readonly string[]): DirectGoalPlanTodoCard {
  const stepLines = plan.steps.map((step, index) => `${String(index + 1)}. ${step.status === 'done' ? '[x]' : '[ ]'} ${step.text}`)
  return {
    kind: 'plan',
    title: `Plan: ${plan.objective}`,
    status: plan.status,
    revision: plan.revision,
    lines: [`Status: ${plan.status} (revision ${String(plan.revision)})`, ...stepLines],
    actions: actions ?? [],
  }
}

function goalCard(goal: DirectGoal, actions: readonly string[]): DirectGoalPlanTodoCard {
  return {
    kind: 'goal',
    title: `Goal: ${goal.objective}`,
    status: goal.status,
    revision: goal.revision,
    lines: [`Status: ${goal.status} (revision ${String(goal.revision)})`],
    actions,
  }
}

function todoCard(todos: readonly DirectTodo[], revision: number): DirectGoalPlanTodoCard {
  const completion = todoCompletion(todos)
  return {
    kind: 'todo',
    title: 'Todos',
    status: `${String(completion.done)}/${String(completion.total)}`,
    revision,
    lines: [
      `Todos: ${String(completion.done)}/${String(completion.total)} done (${String(completion.percent)}%)`,
      ...todos.map((todo, index) => `${String(index + 1)}. ${todo.done ? '[x]' : '[ ]'} ${todo.text}`),
    ],
    actions: ['/todo add <text>', '/todo done <n|id>', '/todo remove <n|id>'],
  }
}

function finish(
  state: DirectGoalPlanTodoState,
  command: string,
  card: DirectGoalPlanTodoCard,
  text: string,
): ApplyCommandOutcome {
  return {
    state: { ...state, revision: state.revision + 1 },
    result: { command, text, card },
    replayed: false,
  }
}

function goalCommand(state: DirectGoalPlanTodoState, command: Extract<DirectSlashCommand, { kind: 'goal' }>, now: string): ApplyCommandOutcome {
  const current = state.goal

  if (command.action === 'show') {
    if (current === undefined) {
      const card: DirectGoalPlanTodoCard = {
        kind: 'goal', title: 'Goal', status: 'none', revision: 0,
        lines: ['No goal in this session. Start one with /goal <objective>.'],
        actions: ['/goal <objective>'],
      }
      return { state, result: { command: '/goal', text: card.lines[0] ?? '', card }, replayed: false }
    }
    return {
      state,
      result: { command: '/goal', text: `Goal: ${current.objective}\nStatus: ${current.status} (revision ${String(current.revision)})`, card: goalCard(current, ['/goal pause', '/goal resume', '/goal cancel']) },
      replayed: false,
    }
  }

  if (command.action === 'create') {
    const objective = (command.argument ?? '').trim()
    if (objective === '') throw new ApiError('invalid-params', '/goal needs an objective', { field: 'text' })
    if (current !== undefined && (current.status === 'active' || current.status === 'paused')) {
      throw new ApiError('conflict', `Goal "${current.objective}" is still ${current.status}; pause, cancel or complete it first`, {
        goalId: current.goalId,
      })
    }
    const goal: DirectGoal = {
      goalId: randomUUID(),
      objective,
      status: 'active',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }
    const next = { ...state, goal }
    return finish(next, '/goal', goalCard(goal, ['/goal pause', '/goal cancel']), `Goal started: ${objective}`)
  }

  if (current === undefined) throw new ApiError('not-found', 'No goal in this session')
  const status = current.status

  if (command.action === 'pause') {
    if (status === 'paused') {
      return { state, result: { command: '/goal pause', text: `Goal is already paused (revision ${String(current.revision)}).`, card: goalCard(current, ['/goal resume']) }, replayed: false }
    }
    if (status !== 'active') illegal(`A ${status} goal cannot be paused`)
    const goal: DirectGoal = { ...current, status: 'paused', revision: current.revision + 1, updatedAt: now }
    return finish({ ...state, goal }, '/goal pause', goalCard(goal, ['/goal resume', '/goal cancel']), 'Goal paused.')
  }

  if (command.action === 'resume') {
    if (status === 'active') {
      return { state, result: { command: '/goal resume', text: `Goal is already active (revision ${String(current.revision)}).`, card: goalCard(current, ['/goal pause']) }, replayed: false }
    }
    if (status !== 'paused') illegal(`A ${status} goal cannot be resumed; start a new goal instead`)
    const goal: DirectGoal = { ...current, status: 'active', revision: current.revision + 1, updatedAt: now }
    return finish({ ...state, goal }, '/goal resume', goalCard(goal, ['/goal pause', '/goal cancel']), 'Goal resumed.')
  }

  if (command.action === 'cancel') {
    if (status === 'cancelled') {
      return { state, result: { command: '/goal cancel', text: 'Goal is already cancelled.', card: goalCard(current, []) }, replayed: false }
    }
    if (status === 'completed') illegal('A completed goal cannot be cancelled')
    const goal: DirectGoal = { ...current, status: 'cancelled', revision: current.revision + 1, updatedAt: now }
    return finish({ ...state, goal }, '/goal cancel', goalCard(goal, []), 'Goal cancelled.')
  }

  if (status === 'completed') {
    return { state, result: { command: '/goal complete', text: 'Goal is already completed.', card: goalCard(current, []) }, replayed: false }
  }
  if (status === 'cancelled') illegal('A cancelled goal cannot be completed')
  const goal: DirectGoal = { ...current, status: 'completed', revision: current.revision + 1, updatedAt: now }
  return finish({ ...state, goal }, '/goal complete', goalCard(goal, []), 'Goal completed.')
}

function planCommand(
  state: DirectGoalPlanTodoState,
  command: Extract<DirectSlashCommand, { kind: 'plan' }>,
  context: ApplyCommandContext,
  now: string,
): ApplyCommandOutcome {
  const current = state.plan

  if (command.action === 'show') {
    if (current === undefined) {
      const card: DirectGoalPlanTodoCard = {
        kind: 'plan', title: 'Plan', status: 'none', revision: 0,
        lines: ['No plan in this session. Start one with /plan <objective>.'],
        actions: ['/plan <objective>'],
      }
      return { state, result: { command: '/plan', text: card.lines[0] ?? '', card }, replayed: false }
    }
    return { state, result: { command: '/plan', text: planCard(current).lines.join('\n'), card: planCard(current, planActions(current)) }, replayed: false }
  }

  if (command.action === 'create') {
    const objective = (command.argument ?? '').trim()
    if (objective === '') throw new ApiError('invalid-params', '/plan needs an objective', { field: 'text' })
    if (current !== undefined && ACTIVE_PLAN_STATUSES.has(current.status)) {
      throw new ApiError('conflict', `Plan "${current.objective}" is still ${current.status}; finish or cancel it first`, {
        planId: current.planId,
        status: current.status,
      })
    }
    const draft: DirectPlan = {
      planId: randomUUID(),
      ...(state.goal === undefined ? {} : { goalId: state.goal.goalId }),
      objective,
      status: 'drafting',
      steps: draftSteps(state, objective),
      revision: 1,
      approvals: [],
      createdAt: now,
      updatedAt: now,
    }
    // 呈报 is a persisted transition, not a UI hint: drafting -> awaiting_approval.
    const presented: DirectPlan = { ...draft, status: 'awaiting_approval', revision: 2, updatedAt: now }
    const history = current === undefined ? state.planHistory : [current, ...state.planHistory].slice(0, 10)
    const next = { ...state, plan: presented, planHistory: history }
    return finish(next, '/plan', planCard(presented, planActions(presented)), planCard(presented).lines.join('\n'))
  }

  if (current === undefined) throw new ApiError('not-found', 'No plan in this session')

  // `/plan approve 7` carries the revision; a stale one is a 409, never a silent win.
  const numericArgument = command.argument !== undefined && /^\d+$/u.test(command.argument)
    ? Number(command.argument)
    : undefined
  const suppliedRevision = context.revision ?? (command.action === 'approve' ? numericArgument : undefined)
  if (suppliedRevision !== undefined && suppliedRevision !== current.revision) {
    staleRevision(current, suppliedRevision)
  }

  if (command.action === 'present') {
    if (current.status !== 'drafting') illegal(`A ${current.status} plan cannot be presented again`)
    const presented: DirectPlan = {
      ...current,
      status: 'awaiting_approval',
      steps: draftSteps(state, current.objective),
      revision: current.revision + 1,
      updatedAt: now,
    }
    return finish({ ...state, plan: presented }, '/plan present', planCard(presented, planActions(presented)), planCard(presented).lines.join('\n'))
  }

  if (command.action === 'approve') {
    if (current.status === 'approved' || current.status === 'executing') {
      return { state, result: { command: '/plan approve', text: `Plan is already ${current.status} (revision ${String(current.revision)}).`, card: planCard(current, planActions(current)) }, replayed: false }
    }
    if (current.status !== 'awaiting_approval') illegal(`A ${current.status} plan cannot be approved`)
    assertMayDecide(context.actor)
    const approval: DirectPlanApproval = {
      approvalId: randomUUID(),
      decision: 'approved',
      actorId: context.actor.id,
      actorRole: context.actor.role,
      revision: current.revision,
      ...(command.argument === undefined || numericArgument !== undefined ? {} : { note: command.argument }),
      decidedAt: now,
    }
    const approved: DirectPlan = {
      ...current,
      status: 'approved',
      revision: current.revision + 1,
      approvals: [...current.approvals, approval],
      updatedAt: now,
    }
    const card = planCard(approved, planActions(approved))
    return finish({ ...state, plan: approved }, '/plan approve', card, `${card.lines.join('\n')}\nApproved by ${context.actor.id}. The plan starts on the next prompt; approving does not widen tool permissions.`)
  }

  if (command.action === 'reject') {
    if (current.status === 'rejected') {
      return { state, result: { command: '/plan reject', text: 'Plan is already rejected.', card: planCard(current, planActions(current)) }, replayed: false }
    }
    if (current.status !== 'awaiting_approval') illegal(`A ${current.status} plan cannot be rejected`)
    assertMayDecide(context.actor)
    const approval: DirectPlanApproval = {
      approvalId: randomUUID(),
      decision: 'rejected',
      actorId: context.actor.id,
      actorRole: context.actor.role,
      revision: current.revision,
      ...(command.argument === undefined ? {} : { note: command.argument }),
      decidedAt: now,
    }
    const rejected: DirectPlan = {
      ...current,
      status: 'rejected',
      revision: current.revision + 1,
      approvals: [...current.approvals, approval],
      updatedAt: now,
    }
    return finish({ ...state, plan: rejected }, '/plan reject', planCard(rejected, planActions(rejected)), 'Plan rejected. Its steps will not run; start a new plan when ready.')
  }

  if (command.action === 'revise') {
    const fromExecuting = current.status === 'executing'
    if (!fromExecuting && current.status !== 'awaiting_approval') {
      illegal(`A ${current.status} plan cannot be revised`)
    }
    assertMayDecide(context.actor)
    const approval: DirectPlanApproval = {
      approvalId: randomUUID(),
      decision: 'revised',
      actorId: context.actor.id,
      actorRole: context.actor.role,
      revision: current.revision,
      ...(command.argument === undefined ? {} : { note: command.argument }),
      decidedAt: now,
    }
    const revised: DirectPlan = {
      ...current,
      status: fromExecuting ? 'awaiting_approval' : 'drafting',
      revision: current.revision + 1,
      approvals: [...current.approvals, approval],
      updatedAt: now,
    }
    const text = fromExecuting
      ? 'Plan stepped back to awaiting approval; the changed steps need a new decision.'
      : 'Plan back to drafting. Run /plan present to submit it for approval again.'
    return finish({ ...state, plan: revised }, '/plan revise', planCard(revised, planActions(revised)), text)
  }

  if (command.action === 'complete') {
    if (current.status === 'completed') {
      return { state, result: { command: '/plan complete', text: 'Plan is already completed.', card: planCard(current, []) }, replayed: false }
    }
    if (current.status !== 'executing') illegal(`A ${current.status} plan cannot be completed`)
    const completed: DirectPlan = {
      ...current,
      status: 'completed',
      steps: current.steps.map(step => ({ ...step, status: 'done' as const })),
      revision: current.revision + 1,
      updatedAt: now,
    }
    return finish({ ...state, plan: completed }, '/plan complete', planCard(completed, []), 'Plan completed.')
  }

  if (current.status === 'cancelled') {
    return { state, result: { command: '/plan cancel', text: 'Plan is already cancelled.', card: planCard(current, []) }, replayed: false }
  }
  if (current.status === 'completed') illegal('A completed plan cannot be cancelled')
  const cancelled: DirectPlan = { ...current, status: 'cancelled', revision: current.revision + 1, updatedAt: now }
  return finish({ ...state, plan: cancelled }, '/plan cancel', planCard(cancelled, []), 'Plan cancelled.')
}

function planActions(plan: DirectPlan): readonly string[] {
  if (plan.status === 'awaiting_approval') return ['/plan approve <revision>', '/plan reject <note>', '/plan revise <note>']
  if (plan.status === 'drafting') return ['/plan present']
  if (plan.status === 'executing') return ['/plan complete', '/plan revise <note>', '/plan cancel']
  if (plan.status === 'approved') return ['/plan cancel']
  return ['/plan <objective>']
}

function resolveTodo(state: DirectGoalPlanTodoState, argument: string | undefined): DirectTodo {
  const target = (argument ?? '').trim()
  if (target === '') throw new ApiError('invalid-params', 'This /todo action needs an item number or id', { field: 'text' })
  const index = /^\d+$/u.test(target) ? Number(target) : undefined
  const todo = index === undefined
    ? state.todos.find(item => item.todoId === target)
    : state.todos.at(index - 1)
  if (todo === undefined) throw new ApiError('not-found', `Todo "${target}" not found`)
  return todo
}

function todoCommand(
  state: DirectGoalPlanTodoState,
  command: Extract<DirectSlashCommand, { kind: 'todo' }>,
  now: string,
): ApplyCommandOutcome {
  if (command.action === 'list') {
    const card = todoCard(state.todos, state.revision)
    return { state, result: { command: '/todo', text: card.lines.join('\n'), card }, replayed: false }
  }

  if (command.action === 'add') {
    const text = (command.argument ?? '').trim()
    if (text === '') throw new ApiError('invalid-params', '/todo add needs item text', { field: 'text' })
    if (state.todos.length >= 200) throw new ApiError('invalid-params', 'A session holds at most 200 todos', { field: 'text' })
    const todo: DirectTodo = { todoId: randomUUID(), text, done: false, createdAt: now, updatedAt: now }
    return finish({ ...state, todos: [...state.todos, todo] }, '/todo add', todoCard([...state.todos, todo], state.revision + 1), `Todo added: ${text}`)
  }

  if (command.action === 'clear') {
    if (state.todos.length === 0) {
      return { state, result: { command: '/todo clear', text: 'Todo list is already empty.', card: todoCard([], state.revision) }, replayed: false }
    }
    return finish({ ...state, todos: [] }, '/todo clear', todoCard([], state.revision), 'Todo list cleared.')
  }

  const todo = resolveTodo(state, command.argument)
  if (command.action === 'remove') {
    const todos = state.todos.filter(item => item.todoId !== todo.todoId)
    return finish({ ...state, todos }, '/todo remove', todoCard(todos, state.revision + 1), `Todo removed: ${todo.text}`)
  }

  const done = command.action === 'done'
  if (todo.done === done) {
    return { state, result: { command: `/todo ${command.action}`, text: `Todo "${todo.text}" is already ${done ? 'done' : 'open'}.`, card: todoCard(state.todos, state.revision) }, replayed: false }
  }
  const updated: DirectTodo = {
    ...todo,
    done,
    updatedAt: now,
    ...(done ? { completedAt: now } : {}),
  }
  const todos = state.todos.map(item => item.todoId === todo.todoId ? updated : item)
  return finish(
    { ...state, todos },
    `/todo ${command.action}`,
    todoCard(todos, state.revision + 1),
    `Todo ${done ? 'completed' : 'reopened'}: ${todo.text}`,
  )
}

/**
 * Apply one recognised command to the session state.
 *
 * Pure except for ids and the clock: every rejection is a stable `ApiError`
 * (`stale-revision`/`not-terminal` are 409, `conflict` is a duplicate active
 * plan/goal). A supplied idempotency key replays the stored result without a
 * second mutation.
 * @param state - persisted state before the command.
 * @param command - parsed command.
 * @param context - actor, optional idempotency key and revision.
 * @returns the next state plus the card to show.
 */
export function applyDirectSlashCommand(
  state: DirectGoalPlanTodoState,
  command: DirectSlashCommand,
  context: ApplyCommandContext,
): ApplyCommandOutcome {
  const key = context.idempotencyKey
  if (key !== undefined) {
    const receipt = state.receipts.find(item => item.key === key)
    if (receipt !== undefined) return { state, result: receipt.result, replayed: true }
  }
  const now = context.now ?? new Date().toISOString()
  const next = structuredClone(state)
  const outcome = command.kind === 'goal'
    ? goalCommand(next, command, now)
    : command.kind === 'plan'
      ? planCommand(next, command, context, now)
      : todoCommand(next, command, now)
  const commandName = `/${command.kind}${command.action === 'show' || command.action === 'list' || command.action === 'create' ? '' : ` ${command.action}`}`
  const result: DirectGoalPlanTodoResult = { ...outcome.result, command: commandName }
  const withReceipts = key === undefined
    ? outcome.state
    : { ...outcome.state, receipts: [...outcome.state.receipts, { key, result }].slice(-50) }
  return { state: withReceipts, result, replayed: false }
}

/**
 * Snapshot a parent's state for a fork. The copy is deep, so a decision in the
 * child never rewrites the parent (`35 §7.7`, agreed with A06).
 * @param state - parent state.
 * @returns an independent copy.
 */
export function inheritGoalPlanTodoState(state: DirectGoalPlanTodoState): DirectGoalPlanTodoState {
  return structuredClone(state)
}

/** Read-only snapshot for the Remote contract (`goal.get`/`plan.get`/`todo.list`). */
export interface DirectGoalPlanTodoSnapshot {
  readonly revision: number
  readonly goal: DirectGoal | null
  readonly plan: DirectPlan | null
  readonly todos: readonly DirectTodo[]
  readonly completion: TodoCompletion
}

/**
 * Project the persisted state into the read shape the Remote contract returns.
 * @param state - persisted state.
 * @returns nulls rather than invented resources for an empty session.
 */
export function goalPlanTodoSnapshot(state: DirectGoalPlanTodoState): DirectGoalPlanTodoSnapshot {
  return {
    revision: state.revision,
    goal: state.goal ?? null,
    plan: state.plan ?? null,
    todos: state.todos,
    completion: todoCompletion(state.todos),
  }
}

/**
 * Transition `approved -> executing` when the approved plan's turn actually
 * starts. Approval alone must not run anything (`§8.1`).
 * @param state - persisted state.
 * @returns the next state, or `undefined` when no transition applies.
 */
export function markPlanExecuting(state: DirectGoalPlanTodoState): DirectGoalPlanTodoState | undefined {
  const plan = state.plan
  if (plan === undefined || plan.status !== 'approved') return undefined
  const now = new Date().toISOString()
  return { ...state, revision: state.revision + 1, plan: { ...plan, status: 'executing', revision: plan.revision + 1, updatedAt: now } }
}
