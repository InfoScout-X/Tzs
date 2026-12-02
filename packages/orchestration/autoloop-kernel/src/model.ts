// 复用形态: F5 | 来源: agent-autoloop-main/docs/state-machines.md:5-28 (MIT)
import type { AutoloopCardKind, AutoloopHopEnvelope, AutoloopRunState } from '@tzs/contracts'

export interface AutoloopRule {
  readonly name: string
  readonly agent: string
  readonly prompt: string
  readonly when: { readonly source: string; readonly type: string } | { readonly cron: string; readonly timeZone: string }
  readonly parallel?: boolean
  readonly emits?: { readonly source: string; readonly types: readonly string[] }
}

export interface EventInput {
  readonly source: string
  readonly key: string
  readonly type: string
  readonly subject?: string
  readonly link?: string
  readonly summary?: string
  readonly detail?: string
}

export interface EventRow extends AutoloopHopEnvelope {
  readonly id: string
  readonly source: string
  readonly key: string
  readonly type: string
  readonly subject: string | null
  readonly link: string | null
  readonly at: number
  readonly contextId: string | null
  readonly skipped: readonly string[]
  readonly blocked: boolean
  readonly answerCardId: string | null
  readonly review: string | null
}

export type Wakeup = 'event' | 'answer' | 'timer' | 'schedule' | 'replay'

export interface AutoloopRun {
  readonly id: string
  readonly rule: string
  readonly agent: string
  readonly lane: string
  readonly eventId: string
  readonly wakeup: Wakeup
  readonly state: AutoloopRunState
  readonly at: number
  readonly availableAt: number
  readonly attempt: number
  readonly claim: string | null
  readonly leaseUntil: number | null
  readonly sessionId: string | null
  readonly cancelRequested: boolean
  readonly repairs: number
  readonly lastRepair: { readonly digest: string; readonly revision: number } | null
  readonly error: string | null
  readonly summary: string | null
  readonly lastReceipt: { readonly claim: string; readonly digest: string; readonly result: ReceiptOutcome } | null
}

export type CardState = 'open' | 'decided' | 'done' | 'closed'

export interface AutoloopCard {
  readonly id: string
  readonly runId: string
  readonly rule: string
  readonly lane: string
  readonly kind: AutoloopCardKind
  readonly state: CardState
  readonly key: string
  readonly title: string
  readonly text: string
  readonly options: readonly string[]
  readonly recommend: number | null
  readonly about: string | null
  readonly fyi: boolean
  readonly version: number
  readonly ref: string | null
  readonly choice: number | null
  readonly answer: string | null
  readonly result: string | null
}

export interface CardAnswer {
  readonly by: string
  readonly ref: string
  readonly choice?: number
  readonly text?: string
}

export interface TimerRow {
  readonly id: string
  readonly runId: string
  readonly at: number
  readonly about: string
}

export interface ScheduleRow {
  readonly rule: string
  readonly cron: string
  readonly timeZone: string
  readonly at: number | null
}

export interface DeliveryRow {
  readonly cardId: string
  readonly version: number
  readonly attempts: number
  readonly sent: boolean
  readonly at: number
}

export interface DueRow {
  readonly kind: 'lease' | 'timer' | 'schedule' | 'cooldown' | 'delivery' | 'retry'
  readonly id: string
  readonly at: number
}

export interface ReceiptOutcome {
  readonly action: 'settled'
  readonly state: AutoloopRunState
  readonly errors: readonly string[]
}

export interface ProjectionRows {
  events: EventRow
  runs: AutoloopRun
  cards: AutoloopCard
  timers: TimerRow
  schedules: ScheduleRow
  pauses: { readonly rule: string; readonly at: number }
  deliveries: DeliveryRow
  due_index: DueRow
  cooldowns: { readonly agent: string; readonly until: number }
  replays: { readonly rule: string; readonly eventId: string }
}

export const PROJECTIONS = [
  'events', 'runs', 'cards', 'timers', 'schedules', 'pauses', 'deliveries', 'due_index', 'cooldowns', 'replays',
] as const satisfies readonly (keyof ProjectionRows)[]

export type Projection = typeof PROJECTIONS[number]
export type Snapshot = { readonly [K in Projection]: Readonly<Record<string, ProjectionRows[K]>> }

export type ProjectionChange = {
  [K in Projection]: { readonly table: K; readonly key: string; readonly row: ProjectionRows[K] | null }
}[Projection]
