// 复用形态: F5 | 来源: agent-autoloop-main/kernel/query.ts:41-78 (MIT)
import { value } from './decide.ts'
import type { EventRow, Wakeup } from './model.ts'
import type { AutomationStore, Transaction } from './store.ts'

export function lineage(store: AutomationStore, id: string): EventRow[] {
  const events: EventRow[] = []
  const seen = new Set<string>()
  let current: string | undefined = id
  while (current !== undefined && !seen.has(current)) {
    seen.add(current)
    const event: EventRow | undefined = store.get('events', current)
    if (event === undefined) break
    events.push(event)
    current = event.parentEventId
  }
  return events
}

export function skipped(tx: Transaction, name: string, since: number): EventRow[] {
  return tx.select('events', `${value('at')} >= ? AND EXISTS (SELECT 1 FROM json_each(data,'$.skipped') WHERE value = ?)`,
    since, name)
}

export function wakeupCounts(store: AutomationStore, ruleName?: string): Readonly<Record<Wakeup, number>> {
  const counts = { event: 0, answer: 0, timer: 0, schedule: 0, replay: 0 }
  const runs = ruleName === undefined ? store.select('runs') : store.select('runs', `${value('rule')} = ?`, ruleName)
  for (const run of runs) counts[run.wakeup] += 1
  return counts
}
