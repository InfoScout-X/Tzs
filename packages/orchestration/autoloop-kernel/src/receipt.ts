// 复用形态: F5 | 来源: agent-autoloop-main/docs/protocol.md:216-246 (MIT)
import { isRecord } from './context-builder.ts'

export interface CardSpec {
  readonly key: string
  readonly title: string
  readonly text: string
  readonly options?: readonly string[]
  readonly recommend?: number
  readonly about?: string
  readonly fyi?: boolean
}

export interface Receipt {
  readonly outcome?: 'done' | 'nothing' | 'failed' | 'cancelled'
  readonly summary?: string
  readonly error?: string
  readonly limitedUntil?: string
  readonly ask?: readonly CardSpec[]
  readonly notice?: readonly CardSpec[]
  readonly resolve?: readonly { readonly card: string; readonly reason: string }[]
  readonly later?: readonly (
    | { readonly key: string; readonly cancel: true }
    | { readonly key: string; readonly at: string; readonly about: string }
  )[]
  readonly events?: readonly {
    readonly id: string
    readonly type: string
    readonly subject?: string
    readonly summary?: string
    readonly detail?: string
    readonly link?: string
  }[]
}

function text(value: unknown, limit = 4_000): value is string {
  return typeof value === 'string' && value.length <= limit
}

const nonempty = (value: unknown, limit = 200): value is string => text(value, limit) && value.trim() !== ''
const optionalText = (value: unknown): boolean => value === undefined || text(value)
const list = (value: unknown, check: (v: Record<string, unknown>) => boolean): boolean =>
  value === undefined || (Array.isArray(value) && value.length <= 32 && value.every(row => isRecord(row) && check(row)))

function card(row: Record<string, unknown>, ask: boolean): boolean {
  if (!nonempty(row['key']) || !nonempty(row['title']) || !text(row['text']) || !optionalText(row['about'])) return false
  if (!ask) return row['fyi'] === undefined || typeof row['fyi'] === 'boolean'
  const options: unknown = row['options']
  const recommend = row['recommend']
  return Array.isArray(options) && options.length <= 12 && options.every(option => nonempty(option, 1_000))
    && (recommend === undefined || (typeof recommend === 'number' && Number.isInteger(recommend)
      && recommend >= 0 && recommend < options.length))
}

function instant(value: unknown): number | null {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return null
  const date = value.slice(0, 10)
  const utcDay = Date.parse(`${date}T00:00:00Z`)
  const time = Date.parse(value)
  return Number.isFinite(time) && Number.isFinite(utcDay) && new Date(utcDay).toISOString().startsWith(date) ? time : null
}

export function parseReceipt(output: string): Receipt | null {
  const fence = [...output.matchAll(/^```agent-autoloop[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gmu)].at(-1)
  if (fence?.[1] === undefined || fence[1].length > 65_536 || output.slice(fence.index + fence[0].length).trim() !== '') {
    return null
  }
  let value: unknown
  try { value = JSON.parse(fence[1]) } catch { return null }
  if (!isRecord(value)) return null
  const outcome = value['outcome']
  if (outcome !== undefined && outcome !== 'done' && outcome !== 'nothing' && outcome !== 'failed' && outcome !== 'cancelled') return null
  if (!optionalText(value['summary']) || !optionalText(value['error']) || !optionalText(value['limitedUntil'])) return null
  if (!list(value['ask'], row => card(row, true)) || !list(value['notice'], row => card(row, false))
    || !list(value['resolve'], row => nonempty(row['card']) && nonempty(row['reason'], 1_000))
    || !list(value['later'], row => nonempty(row['key'])
      && (row['cancel'] === true || (instant(row['at']) !== null && text(row['about']))))
    || !list(value['events'], row => nonempty(row['id']) && nonempty(row['type'])
      && ['subject', 'summary', 'detail', 'link'].every(key => optionalText(row[key]))
      && !['cwd', 'agent', 'access', 'hops', 'source'].some(key => Object.hasOwn(row, key)))) return null
  return value as Receipt
}

export function quotaUntil(value: string | undefined, now: number): number | null {
  const time = instant(value)
  return time !== null && time > now && time <= now + 8 * 86_400_000 ? time : null
}
