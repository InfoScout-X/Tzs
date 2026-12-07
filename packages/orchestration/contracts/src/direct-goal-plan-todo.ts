// reuse-exempt: Shared serializable Goal/Plan/Todo wire contract; no runtime dependencies.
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

/** Todo completion, derived rather than stored (`§7.3`). */
export interface TodoCompletion {
  readonly done: number
  readonly total: number
  readonly percent: number
}

/** Read-only snapshot for the Remote contract (`goal.get`/`plan.get`/`todo.list`). */
export interface DirectGoalPlanTodoSnapshot {
  readonly revision: number
  readonly goal: DirectGoal | null
  readonly plan: DirectPlan | null
  readonly todos: readonly DirectTodo[]
  readonly completion: TodoCompletion
}

/** Supported approval transitions on the authenticated Direct Chat HTTP port. */
export type DirectPlanDecision = 'approve' | 'reject' | 'revise'

/** The caller supplies the revision it reviewed; identity is never supplied over the wire. */
export interface DirectPlanDecisionRequest {
  readonly planId: string
  readonly decision: DirectPlanDecision
  readonly revision: number
  readonly note?: string
}
