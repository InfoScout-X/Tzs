// reuse-exempt: Renders authoritative Direct Chat Goal/Plan/Todo state in the native composer.
import React, { useEffect, useRef, useState } from 'react'
import { Button, Tag } from '@tzs/client-ui-primitives'
import type { DirectGoalPlanTodoSnapshot, DirectPlanDecision, DirectPlanDecisionRequest } from '@tzs/contracts'
import { HostHttpError, type TzsHostClient } from '../api/host-client.ts'

/** Render persisted state; the Host owns both approval identity and transitions. */
export function GoalPlanTodoPanel({ client, sessionId, zh }: {
  readonly client: TzsHostClient
  readonly sessionId: string
  readonly zh: boolean
}): React.ReactElement | null {
  const [snapshot, setSnapshot] = useState<DirectGoalPlanTodoSnapshot>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [stalePlan, setStalePlan] = useState<{ readonly planId: string; readonly revision: number }>()
  const isStale = (plan: { readonly planId: string; readonly revision: number }): boolean =>
    stalePlan?.planId === plan.planId && stalePlan.revision === plan.revision
  const lifetime = useRef<AbortController | null>(null)
  const submitting = useRef(false)
  const endpoint = '/api/v1/sessions/' + encodeURIComponent(sessionId)

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh(): Promise<void> {
      try {
        const next = await client.get<DirectGoalPlanTodoSnapshot>(endpoint + '/goal-plan-todo',
          AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]))
        if (!controller.signal.aborted) setSnapshot(current =>
          current === undefined || next.revision >= current.revision ? next : current)
      } catch {
        // The panel is optional on older Hosts; don't interrupt the conversation.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void refresh() }, 1800)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer); lifetime.current = null }
  }, [client, endpoint])

  async function decide(decision: DirectPlanDecision): Promise<void> {
    const signal = lifetime.current?.signal
    const plan = snapshot?.plan
    if (submitting.current || signal === undefined || signal.aborted || plan?.status !== 'awaiting_approval'
      || isStale(plan)) return
    const input: DirectPlanDecisionRequest = { planId: plan.planId, revision: plan.revision, decision }
    submitting.current = true
    setBusy(true)
    setError(undefined)
    try {
      const updated = await client.request<DirectGoalPlanTodoSnapshot>('POST', endpoint + '/plan/decide',
        input, undefined, AbortSignal.any([signal, AbortSignal.timeout(8_000)]))
      if (!signal.aborted) setSnapshot(current =>
        current === undefined || updated.revision >= current.revision ? updated : current)
    } catch (cause: unknown) {
      const stale = cause instanceof HostHttpError && cause.status === 409
      if (!signal.aborted && stale) setStalePlan({ planId: plan.planId, revision: plan.revision })
      if (!signal.aborted) setError(stale
        ? (zh ? '计划已更新，请核对最新内容后重新决定。' : 'The plan changed. Review the latest revision before deciding.')
        : (zh ? '未能提交决定。请确认计划仍待审批。' : 'Could not submit the decision. Check that the plan is still pending.'))
    } finally {
      submitting.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  if (snapshot === undefined || (snapshot.goal === null && snapshot.plan === null && snapshot.todos.length === 0)) return null
  const { goal, plan, todos, completion } = snapshot
  return <details className="tzs-settings-card" data-testid="direct-goal-plan-todo"
    open={plan?.status === 'awaiting_approval' || plan?.status === 'drafting'}>
    <summary>{zh ? '目标、计划与待办' : 'Goal, plan and todos'} {completion.total > 0 && `(${completion.done}/${completion.total})`}</summary>
    {goal !== null && <div>
      <strong>{zh ? '目标' : 'Goal'}: {goal.objective}</strong> <Tag tone="outline">{goal.status}</Tag>
    </div>}
    {plan !== null && <div>
      <strong>{zh ? '计划' : 'Plan'}: {plan.objective}</strong> <Tag tone="outline">{plan.status} · v{plan.revision}</Tag>
      {plan.steps.length > 0 && <ol>{plan.steps.map(step => <li key={step.stepId}>{step.text}</li>)}</ol>}
      {plan.status === 'drafting' && <p data-testid="direct-goal-plan-todo-drafting">
        {zh
          ? '计划仍是草稿：可继续修改目标或步骤，准备好后发送 /plan present 呈报审批。'
          : 'Draft plan: keep refining it, then send /plan present to submit it for approval.'}
      </p>}
      {plan.status === 'awaiting_approval' && <div>
        {(['approve', 'reject', 'revise'] as const).map((decision, index) => <Button key={decision} variant="outline"
          size="sm" disabled={busy || isStale(plan)} onClick={() => { void decide(decision) }}>
          {(zh ? ['批准', '拒绝', '要求修改'] : ['Approve plan', 'Reject plan', 'Request revision'])[index]}
        </Button>)}
      </div>}
    </div>}
    {todos.length > 0 && <ul aria-label={zh ? '待办' : 'Todos'}>{todos.map(todo => <li key={todo.todoId}>
      {todo.done ? <del>{todo.text}</del> : todo.text}
    </li>)}</ul>}
    {error !== undefined && <p role="alert">{error}</p>}
  </details>
}
