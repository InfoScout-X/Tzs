// 复用形态: F5 | 来源: agent-autoloop-main/kernel/decide.ts:267-730 (MIT)
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildRunContext, validateEvent } from './context-builder.ts'
import { cronClock, latestScheduledAt } from './cron.ts'
import { continuation, createCard, due, putCard, queue, receiveEvent, value, type IngestOutcome } from './decide.ts'
import type { AutoloopCard, AutoloopRule, AutoloopRun, CardAnswer, EventRow, ReceiptOutcome, Snapshot, Wakeup } from './model.ts'
import { lineage, skipped, wakeupCounts } from './query.ts'
import { parseReceipt, quotaUntil, type Receipt } from './receipt.ts'
import { AutomationStore, type Transaction } from './store.ts'

const REPAIR_PROMPT = 'Rewrite only the final agent-autoloop JSON receipt in this session. Do not rerun earlier tool calls or side effects.'
const MAX_ATTEMPTS = 10

export type SubmitOutcome =
  | ReceiptOutcome
  | { readonly action: 'repair'; readonly sessionId: string; readonly revision: number; readonly prompt: string }

export interface AutoloopOptions {
  readonly rules: readonly AutoloopRule[]
  readonly answerers?: readonly string[]
  readonly now?: () => number
  readonly leaseMs?: number
  readonly database?: DatabaseSync
}

export class AutoloopKernel {
  private readonly store: AutomationStore
  private readonly directory: string
  private readonly rules = new Map<string, AutoloopRule>()
  private readonly clocks = new Map<string, ReturnType<typeof cronClock>>()
  private readonly now: () => number
  private readonly answerers: ReadonlySet<string>
  private readonly leaseMs: number

  constructor(stateDir: string, options: AutoloopOptions) {
    this.now = options.now ?? Date.now
    this.leaseMs = options.leaseMs ?? 60_000
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0) throw new Error('Invalid autoloop lease duration')
    this.answerers = new Set(options.answerers)
    for (const rule of options.rules) {
      if (!rule.name.trim() || !rule.agent.trim() || this.rules.has(rule.name)
        || rule.emits?.source.startsWith('autoloop.') === true) throw new Error('Invalid autoloop rule')
      const snapshot = structuredClone(rule)
      this.rules.set(rule.name, snapshot)
      if ('cron' in snapshot.when) this.clocks.set(rule.name, cronClock(snapshot.when.cron, snapshot.when.timeZone))
    }
    this.directory = join(stateDir, 'autoloop')
    if (options.database === undefined) mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const db = options.database ?? new DatabaseSync(join(stateDir, 'autoloop.sqlite'))
    try {
      this.store = new AutomationStore(db)
      this.configureSchedules()
    } catch (error) {
      db.close()
      throw error
    }
  }

  close(): void { this.store.close() }
  rebuild(): void { this.store.rebuild() }
  snapshot(): Snapshot { return this.store.snapshot() }
  getRun(id: string): AutoloopRun | undefined { return this.store.get('runs', id) }
  getCard(id: string): AutoloopCard | undefined { return this.store.get('cards', id) }

  ingest(input: unknown): IngestOutcome {
    const event = validateEvent(input)
    if (event.source.startsWith('autoloop.')) throw new Error('Reserved autoloop source')
    const now = this.now()
    return this.store.write('ingest', now, tx => receiveEvent(tx, [...this.rules.values()], this.directory, event, now))
  }

  claimNext(agent?: string): AutoloopRun | null {
    const now = this.now()
    return this.store.write('claim', now, tx => {
      this.advance(tx, now)
      const eligible = tx.select('runs', `${value('state')} = 'queued' AND ${value('availableAt')} <= ?
        AND NOT EXISTS (SELECT 1 FROM pauses WHERE key = json_extract(runs.data,'$.rule'))
        AND NOT EXISTS (SELECT 1 FROM cooldowns WHERE key = json_extract(runs.data,'$.agent')
          AND json_extract(cooldowns.data,'$.until') > ?)
        AND NOT EXISTS (SELECT 1 FROM runs AS live
          WHERE json_extract(live.data,'$.state') = 'claimed'
            AND json_extract(live.data,'$.rule') = json_extract(runs.data,'$.rule')
            AND json_extract(live.data,'$.lane') = json_extract(runs.data,'$.lane'))
        AND (${value('wakeup')} = 'answer' OR NOT EXISTS (SELECT 1 FROM cards
          WHERE json_extract(cards.data,'$.state') = 'open' AND json_extract(cards.data,'$.kind') = 'ask'
            AND json_extract(cards.data,'$.rule') = json_extract(runs.data,'$.rule')
            AND json_extract(cards.data,'$.lane') = json_extract(runs.data,'$.lane')))
        ${agent === undefined ? '' : `AND ${value('agent')} = ?`}`, now, now, ...(agent === undefined ? [] : [agent]))
      const run = eligible.sort((a, b) => Number(b.wakeup === 'answer') - Number(a.wakeup === 'answer')
        || a.at - b.at || a.id.localeCompare(b.id, 'en', { numeric: true }))
        .find(candidate => this.rules.get(candidate.rule)?.agent === candidate.agent)
      if (run === undefined) return null
      const claimed: AutoloopRun = {
        ...run, state: 'claimed', attempt: run.attempt + 1, claim: randomUUID(), leaseUntil: now + this.leaseMs,
        repairs: 0, lastRepair: null,
      }
      tx.put('runs', claimed.id, claimed)
      due(tx, 'lease', claimed.id, claimed.leaseUntil)
      return claimed
    })
  }

  prepareRun(id: string, claim: string) {
    const run = this.getRun(id)
    if (run?.state !== 'claimed' || run.claim !== claim || run.cancelRequested || (run.leaseUntil ?? 0) <= this.now()) {
      throw new Error('Invalid autoloop claim')
    }
    const events = lineage(this.store, run.eventId)
    // Only the immediate answer resumes the worker. Older answers remain causal history.
    const answerId = events[0]?.answerCardId
    const card = answerId == null ? undefined : this.getCard(answerId)
    return { ...buildRunContext(this.directory, this.rule(run.rule), events, card === undefined ? [] : [card]), sessionId: run.sessionId }
  }

  renewClaim(id: string, claim: string): boolean {
    const now = this.now()
    return this.store.write('renew', now, tx => {
      const run = tx.get('runs', id)
      if (run?.state !== 'claimed' || run.claim !== claim || (run.leaseUntil ?? 0) <= now) return false
      const leaseUntil = now + this.leaseMs
      tx.put('runs', id, { ...run, leaseUntil })
      due(tx, 'lease', id, leaseUntil)
      return true
    })
  }

  cancel(id: string): boolean {
    const now = this.now()
    return this.store.write('cancel', now, tx => {
      const run = tx.get('runs', id)
      if (run === undefined || run.state === 'done' || run.state === 'nothing' || run.state === 'cancelled' || run.cancelRequested) {
        return false
      }
      tx.put('runs', id, run.state === 'claimed' ? { ...run, cancelRequested: true }
        : { ...run, state: 'cancelled', cancelRequested: true })
      due(tx, 'retry', id, null)
      return true
    })
  }

  reportConnectionError(id: string, claim: string): void {
    this.store.write('connection-error', this.now(), tx => {
      const run = tx.get('runs', id)
      if (run?.state === 'claimed' && run.claim === claim) tx.put('runs', id, { ...run, error: 'worker disconnected' })
    })
  }

  submitReceipt(id: string, claim: string, sessionId: string, output: string, revision = 0): SubmitOutcome {
    const now = this.now()
    const digest = createHash('sha256').update(JSON.stringify([sessionId, output])).digest('hex')
    const receipt = parseReceipt(output)
    return this.store.write('receipt', now, tx => {
      const run = tx.get('runs', id)
      if (run?.lastReceipt?.claim === claim) {
        if (run.lastReceipt.digest !== digest) throw new Error('Autoloop receipt conflicts with an accepted result')
        return run.lastReceipt.result
      }
      if (run === undefined || run.claim !== claim || (run.state !== 'claimed' && run.state !== 'unknown')) {
        throw new Error('Invalid autoloop claim')
      }
      if (run.repairs > 0 && run.sessionId !== sessionId) throw new Error('Autoloop repair must use the original session')
      if (!run.cancelRequested && receipt === null && run.state === 'claimed') {
        if (run.lastRepair?.digest === digest && run.lastRepair.revision === revision) {
          return { action: 'repair', sessionId, revision: run.repairs, prompt: REPAIR_PROMPT }
        }
        if (revision !== run.repairs) throw new Error('Unexpected autoloop repair revision')
        if (run.repairs < 2) {
          tx.put('runs', id, {
            ...run, sessionId, repairs: run.repairs + 1, lastRepair: { digest, revision }, leaseUntil: now + this.leaseMs,
          })
          due(tx, 'lease', id, now + this.leaseMs)
          return { action: 'repair', sessionId, revision: run.repairs + 1, prompt: REPAIR_PROMPT }
        }
      }
      if (!run.cancelRequested && revision !== run.repairs) throw new Error('Unexpected autoloop repair revision')
      const event = tx.get('events', run.eventId)
      if (event === undefined) throw new Error('Missing autoloop event')
      const errors: string[] = []
      const outcome = run.cancelRequested ? 'cancelled' : receipt === null ? 'unknown' : receipt.outcome ?? 'done'
      const state = outcome === 'failed' ? (run.attempt < MAX_ATTEMPTS ? 'queued' : 'cancelled') : outcome
      let availableAt = now
      if (receipt !== null && outcome === 'failed') {
        const until = quotaUntil(receipt.limitedUntil, now)
        const old = tx.get('cooldowns', run.agent)
        if (until !== null && until > (old?.until ?? 0)) {
          tx.put('cooldowns', run.agent, { agent: run.agent, until })
          due(tx, 'cooldown', run.agent, until)
        }
        availableAt = until === null ? now + 1_000 * Math.min(run.attempt, 30) : now
        if (state === 'queued' && availableAt > now) due(tx, 'retry', run.id, availableAt)
        for (const notice of receipt.notice ?? []) createCard(tx, run, 'notice', notice, now)
      } else if (receipt !== null && (outcome === 'done' || outcome === 'nothing')) {
        if (tx.get('cooldowns', run.agent) !== undefined) {
          tx.put('cooldowns', run.agent, null)
          due(tx, 'cooldown', run.agent, null)
        }
        this.applyReceipt(tx, run, event, receipt, now, errors)
      }
      const result: ReceiptOutcome = { action: 'settled', state, errors }
      tx.put('runs', id, {
        ...run, state, availableAt, sessionId: state === 'unknown' || run.state === 'unknown' ? null : sessionId,
        summary: receipt?.summary ?? null,
        claim: null, leaseUntil: null, error: outcome === 'failed' ? receipt?.error ?? 'worker failed'
          : outcome === 'unknown' ? 'invalid receipt' : null, lastReceipt: { claim, digest, result },
      })
      due(tx, 'lease', id, null)
      return result
    })
  }

  private applyReceipt(tx: Transaction, run: AutoloopRun, event: EventRow, receipt: Receipt, now: number, errors: string[]): void {
    const rule = this.rule(run.rule)
    const answered = event.answerCardId === null ? undefined : tx.get('cards', event.answerCardId)
    if (answered?.state === 'decided') {
      putCard(tx, { ...answered, state: 'done', version: answered.version + 1, result: receipt.summary ?? null }, now)
    }
    for (const item of receipt.resolve ?? []) {
      const card = tx.get('cards', item.card)
      if (card?.rule === run.rule && card.lane === run.lane) this.closeCard(tx, card, item.reason, now)
      else errors.push('resolve-outside-lane')
    }
    for (const ask of receipt.ask ?? []) createCard(tx, run, 'ask', ask, now)
    for (const notice of receipt.notice ?? []) createCard(tx, run, 'notice', notice, now)
    for (const later of receipt.later ?? []) {
      const id = JSON.stringify([run.rule, run.lane, later.key])
      if ('cancel' in later) {
        tx.put('timers', id, null)
        due(tx, 'timer', id, null)
      } else {
        const at = Date.parse(later.at)
        tx.put('timers', id, { id, runId: run.id, at, about: later.about })
        due(tx, 'timer', id, at)
      }
    }
    for (const item of receipt.events ?? []) {
      if (!rule.emits?.types.includes(item.type)) {
        errors.push('event-type-not-allowed')
        continue
      }
      const { id, ...eventInput } = item
      let input
      try { input = validateEvent({ ...eventInput, source: rule.emits.source, key: id }) } catch {
        errors.push('invalid-derived-event')
        continue
      }
      const dispatched = receiveEvent(tx, [...this.rules.values()], this.directory, input, now, { event, run })
      if (dispatched.code !== undefined) errors.push(dispatched.code)
    }
  }

  answerCard(id: string, answer: CardAnswer): boolean {
    if (!this.answerers.has(answer.by)) return false
    const now = this.now()
    return this.store.write('answer', now, tx => {
      const card = tx.get('cards', id)
      if (card?.state !== 'open' || card.fyi || card.ref === null || card.ref !== answer.ref) return false
      const text = answer.text?.trim() || null
      const choice = answer.choice ?? null
      if ((text?.length ?? 0) > 1_000 || (choice !== null && (!Number.isInteger(choice) || choice < 0))) return false
      if (card.kind === 'notice') {
        if (choice !== 0) return false
        putCard(tx, { ...card, state: 'closed', version: card.version + 1, choice, answer: text, result: '已处理' }, now)
        return true
      }
      if (choice === null ? text === null : choice >= card.options.length) return false
      const originalRun = tx.get('runs', card.runId)
      const original = originalRun === undefined ? undefined : tx.get('events', originalRun.eventId)
      if (original === undefined || originalRun === undefined) throw new Error('Missing autoloop card origin')
      putCard(tx, { ...card, state: 'decided', version: card.version + 1, choice, answer: text }, now)
      const event = continuation(tx, original, 'answer', now, { answerCardId: id })
      queue(tx, this.rule(card.rule), event, now, 'answer', originalRun)
      return true
    })
  }

  resolveCard(id: string, reason: string): boolean {
    const now = this.now()
    return this.store.write('resolve', now, tx => {
      const card = tx.get('cards', id)
      return card !== undefined && this.closeCard(tx, card, reason, now)
    })
  }

  private closeCard(tx: Transaction, card: AutoloopCard, reason: string, now: number): boolean {
    if (card.state !== 'open' && card.state !== 'decided') return false
    putCard(tx, { ...card, state: 'closed', version: card.version + 1, result: reason }, now)
    return true
  }

  pendingDeliveries(): readonly AutoloopCard[] {
    return this.store.select('deliveries', `${value('sent')} = 0 AND ${value('at')} <= ?`, this.now())
      .flatMap(row => {
        const card = this.getCard(row.cardId)
        return card === undefined || card.version !== row.version ? [] : [card]
      })
  }

  recordDelivery(id: string, version: number, ref: string): boolean {
    if (!ref.trim()) return false
    return this.store.write('delivered', this.now(), tx => {
      const card = tx.get('cards', id)
      const row = tx.get('deliveries', id)
      if (card === undefined || row === undefined || version > card.version) return false
      if (version < card.version && card.ref !== null) return false
      if (row.sent) return card.ref === ref
      tx.put('cards', id, { ...card, ref })
      if (version === row.version) {
        tx.put('deliveries', id, { ...row, sent: true })
        due(tx, 'delivery', id, null)
      }
      return true
    })
  }

  retryDelivery(id: string, version: number): void {
    const now = this.now()
    this.store.write('delivery-retry', now, tx => {
      const row = tx.get('deliveries', id)
      if (row === undefined || row.version !== version || row.sent) return
      const at = now + Math.min(60, 2 ** Math.min(row.attempts, 6)) * 1_000
      tx.put('deliveries', id, { ...row, attempts: row.attempts + 1, at })
      due(tx, 'delivery', id, at)
    })
  }

  tick(): void { const now = this.now(); this.store.write('tick', now, tx => this.advance(tx, now)) }

  nextDueAt(): number | null {
    const row = this.store.statement(`SELECT MIN(${value('at')}) AS at FROM due_index`).get()
    return typeof row?.['at'] === 'number' ? row['at'] : null
  }

  private advance(tx: Transaction, now: number): void {
    const work = tx.select('due_index', `${value('at')} <= ? AND ${value('kind')} != 'delivery'`, now)
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    for (const task of work) {
      if (task.kind === 'lease') {
        const run = tx.get('runs', task.id)
        if (run?.state === 'claimed') tx.put('runs', run.id, {
          ...run, state: run.cancelRequested ? 'cancelled' : 'unknown', leaseUntil: null,
        })
      } else if (task.kind === 'timer') {
        const timer = tx.get('timers', task.id)
        const run = timer === undefined ? undefined : tx.get('runs', timer.runId)
        const original = run === undefined ? undefined : tx.get('events', run.eventId)
        const rule = run === undefined ? undefined : this.rules.get(run.rule)
        if (timer !== undefined && original !== undefined && run !== undefined && rule !== undefined && run.state !== 'cancelled') {
          const event = continuation(tx, original, 'timer', now, { review: timer.about })
          queue(tx, rule, event, now, 'timer', run)
        }
        tx.put('timers', task.id, null)
      } else if (task.kind === 'schedule') {
        const row = tx.get('schedules', task.id)
        const next = this.clocks.get(task.id)
        if (row !== undefined && next !== undefined) {
          const paused = tx.get('pauses', row.rule) !== undefined
          const at = latestScheduledAt(next, task.at, now)
          const event = continuation(tx, undefined, 'schedule', at, { skipped: paused ? [row.rule] : [] })
          if (!paused) queue(tx, this.rule(row.rule), event, now, 'schedule')
          const future = next(now)
          tx.put('schedules', row.rule, { ...row, at: future })
          due(tx, 'schedule', task.id, future)
          continue
        }
      } else if (task.kind === 'cooldown') {
        tx.put('cooldowns', task.id, null)
      }
      due(tx, task.kind, task.id, null)
    }
  }

  pauseRule(name: string): boolean {
    this.rule(name)
    const now = this.now()
    return this.store.write('pause', now, tx => {
      if (tx.get('pauses', name) !== undefined) return false
      tx.put('pauses', name, { rule: name, at: now })
      return true
    })
  }

  resumeRule(name: string): readonly EventRow[] {
    this.rule(name)
    const now = this.now()
    return this.store.write('resume', now, tx => {
      const pause = tx.get('pauses', name)
      if (pause === undefined) return []
      tx.put('pauses', name, null)
      return skipped(tx, name, pause.at)
    })
  }

  replaySkipped(name: string, since: number): readonly string[] {
    const rule = this.rule(name)
    const now = this.now()
    return this.store.write('replay', now, tx => {
      if (tx.get('pauses', name) !== undefined) return []
      return skipped(tx, name, since).flatMap(event => {
        const key = JSON.stringify([name, event.id])
        if (event.blocked || tx.get('replays', key) !== undefined) return []
        tx.put('replays', key, { rule: name, eventId: event.id })
        return [queue(tx, rule, event, now, 'replay').id]
      })
    })
  }

  why(runId: string) {
    const run = this.getRun(runId)
    return run === undefined ? undefined : { run, events: lineage(this.store, run.eventId) }
  }

  wakeups(ruleName?: string): Readonly<Record<Wakeup, number>> {
    return wakeupCounts(this.store, ruleName)
  }

  private rule(name: string): AutoloopRule {
    const rule = this.rules.get(name)
    if (rule === undefined) throw new Error('Unknown autoloop rule')
    return rule
  }

  private configureSchedules(): void {
    const now = this.now()
    this.store.write('schedules', now, tx => {
      for (const saved of tx.select('schedules')) {
        if (!this.clocks.has(saved.rule)) {
          tx.put('schedules', saved.rule, null)
          due(tx, 'schedule', saved.rule, null)
        }
      }
      for (const [name, next] of this.clocks) {
        const when = this.rule(name).when
        if (!('cron' in when)) continue
        const saved = tx.get('schedules', name)
        if (saved?.cron === when.cron && saved.timeZone === when.timeZone) continue
        const at = next(now)
        tx.put('schedules', name, { rule: name, cron: when.cron, timeZone: when.timeZone, at })
        due(tx, 'schedule', name, at)
      }
    })
  }
}
