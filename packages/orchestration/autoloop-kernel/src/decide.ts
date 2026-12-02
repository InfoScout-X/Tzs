// 复用形态: F5 | 来源: agent-autoloop-main/kernel/decide.ts:176-260 (MIT)
import type { AutoloopCardKind } from '@tzs/contracts'
import { V03_ERROR_CODES } from '@tzs/contracts/src/v03-errors.ts'
import { saveEventContext } from './context-builder.ts'
import type { AutoloopCard, AutoloopRule, AutoloopRun, DueRow, EventInput, EventRow, Wakeup } from './model.ts'
import type { CardSpec } from './receipt.ts'
import type { Transaction } from './store.ts'

export const MAX_HOPS = 8
export const value = (name: string): string => `json_extract(data,'$.${name}')`

export function due(tx: Transaction, kind: DueRow['kind'], id: string, at: number | null): void {
  tx.put('due_index', `${kind}:${id}`, at === null ? null : { kind, id, at })
}

export function queue(
  tx: Transaction, rule: AutoloopRule, event: EventRow, at: number, wakeup: Wakeup, previous?: AutoloopRun,
): AutoloopRun {
  const run: AutoloopRun = {
    id: tx.id(), rule: rule.name, lane: previous?.lane ?? (rule.parallel ? event.subject ?? '' : ''),
    agent: rule.agent, eventId: event.id, state: 'queued', wakeup, at, availableAt: at,
    sessionId: previous?.state === 'done' && previous.agent === rule.agent ? previous.sessionId : null,
    attempt: 0, claim: null, leaseUntil: null, cancelRequested: false, repairs: 0, lastRepair: null,
    error: null, summary: null, lastReceipt: null,
  }
  tx.put('runs', run.id, run)
  return run
}

export function putCard(tx: Transaction, card: AutoloopCard, now: number): void {
  tx.put('cards', card.id, card)
  tx.put('deliveries', card.id, { cardId: card.id, version: card.version, sent: false, attempts: 0, at: now })
  due(tx, 'delivery', card.id, now)
}

export function createCard(
  tx: Transaction, run: AutoloopRun, kind: AutoloopCardKind, spec: CardSpec, now: number,
): void {
  const fyi = kind === 'notice' && spec.fyi === true
  const existing = tx.select('cards', `${value('rule')} = ? AND ${value('lane')} = ? AND ${value('key')} = ?
    AND (${value('state')} IN ('open', 'decided') OR (${value('fyi')} = 1 AND ${value('runId')} = ?))`,
  run.rule, run.lane, spec.key, run.id)
  if (existing.length > 0) return
  const card: AutoloopCard = {
    id: tx.id(), runId: run.id, rule: run.rule, lane: run.lane, key: spec.key, kind, fyi,
    title: spec.title, text: spec.text, options: kind === 'ask' ? spec.options ?? [] : [],
    recommend: kind === 'ask' ? spec.recommend ?? null : null, about: spec.about ?? null,
    state: fyi ? 'closed' : 'open', version: 1, ref: null, result: null, choice: null, answer: null,
  }
  putCard(tx, card, now)
}

export interface IngestOutcome {
  readonly eventId: string
  readonly duplicate: boolean
  readonly runIds: readonly string[]
  readonly code?: typeof V03_ERROR_CODES.E24
}

export function findSourceEvent(tx: Transaction, source: string, key: string): EventRow | undefined {
  return tx.select('events', `${value('source')} = ? AND ${value('key')} = ?`, source, key)[0]
}

export function receiveEvent(
  tx: Transaction, rules: readonly AutoloopRule[], directory: string, input: EventInput, now: number,
  parent?: { readonly event: EventRow; readonly run: AutoloopRun },
): IngestOutcome {
  const prior = findSourceEvent(tx, input.source, input.key)
  if (prior !== undefined) return { eventId: prior.id, duplicate: true, runIds: [] }
  const id = tx.id()
  const hops = parent === undefined ? 0 : parent.event.hops + 1
  const matching = rules.filter(rule => 'source' in rule.when && rule.when.source === input.source && rule.when.type === input.type)
  const skipped = matching.filter(rule => tx.get('pauses', rule.name) !== undefined).map(rule => rule.name)
  const event: EventRow = {
    id, source: input.source, type: input.type, key: input.key, subject: input.subject ?? null, link: input.link ?? null,
    at: now, contextId: saveEventContext(directory, input), skipped, blocked: hops > MAX_HOPS, hops,
    rootEventId: parent?.event.rootEventId ?? id, ...(parent === undefined ? {} : { parentEventId: parent.event.id }),
    answerCardId: null, review: null,
  }
  tx.put('events', event.id, event)
  if (event.blocked && parent !== undefined) {
    createCard(tx, parent.run, 'notice', {
      key: `hop-limit-${event.rootEventId}`,
      title: V03_ERROR_CODES.E24,
      text: '自动化事件已达到 8 跳上限，后续步骤已停止。',
    }, now)
    return { eventId: event.id, duplicate: false, runIds: [], code: V03_ERROR_CODES.E24 }
  }
  const runIds = matching.filter(rule => !skipped.includes(rule.name))
    .map(rule => queue(tx, rule, event, now, 'event').id)
  return { eventId: event.id, duplicate: false, runIds }
}

/** Answer and timer events continue the same hop; only an emitted event increments it. */
export function continuation(
  tx: Transaction, original: EventRow | undefined, wakeup: 'answer' | 'timer' | 'schedule', now: number,
  extra: Partial<Pick<EventRow, 'answerCardId' | 'review' | 'skipped'>> = {},
): EventRow {
  const id = tx.id()
  const event: EventRow = {
    id, source: `autoloop.${wakeup}`, key: id, type: wakeup, at: now,
    subject: original?.subject ?? null, link: original?.link ?? null,
    rootEventId: original?.rootEventId ?? id, hops: original?.hops ?? 0,
    ...(original === undefined ? {} : { parentEventId: original.id }),
    contextId: null, blocked: false, skipped: [], answerCardId: null, review: null, ...extra,
  }
  tx.put('events', id, event)
  return event
}
