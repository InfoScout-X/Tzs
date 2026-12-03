// 复用形态: F5 | 来源: agent-autoloop-main/kernel/cron.ts:1-105 (MIT)
const MINUTE = 60_000
const DAY = 1_440 * MINUTE
const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const

function field(value: string, min: number, max: number): number[] {
  const values = new Set<number>()
  for (const part of value.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/u.exec(part)
    if (match === null) throw new Error('Invalid autoloop cron')
    const start = match[1] === '*' ? min : Number(match[2])
    const end = match[1] === '*' ? max : match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : start
    const step = Number(match[4] ?? 1)
    if (start < min || end > max || end < start || !Number.isSafeInteger(step) || step < 1) {
      throw new Error('Invalid autoloop cron range')
    }
    for (let i = start; i <= end; i += step) values.add(max === 7 && i === 7 ? 0 : i)
  }
  return [...values].sort((a, b) => a - b)
}

function readClock(format: Intl.DateTimeFormat, at: number): number {
  const parts = new Map(format.formatToParts(at).map(part => [part.type, part.value]))
  return Date.UTC(Number(parts.get('year')), Number(parts.get('month')) - 1, Number(parts.get('day')),
    Number(parts.get('hour')), Number(parts.get('minute')))
}

/** Next matching local wall time. A skipped DST minute is ignored and a repeated minute fires once. */
export function cronClock(cron: string, timeZone: string): (after: number) => number | null {
  const parts = cron.trim().split(/\s+/u)
  if (parts.length !== 5) throw new Error('Autoloop cron requires five fields')
  const [minutes, hours, days, months, weekdays] = ranges.map(([min, max], i) => field(parts[i] ?? '', min, max))
  if (minutes === undefined || hours === undefined || days === undefined || months === undefined || weekdays === undefined) {
    throw new Error('Invalid autoloop cron')
  }
  const anyDay = parts[2]?.startsWith('*') === true || parts[4]?.startsWith('*') === true
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  })
  const offset = (at: number): number => readClock(format, at) - at
  return after => {
    const wallNow = readClock(format, after)
    const start = Math.floor(wallNow / DAY) * DAY
    for (let n = 0; n < 8 * 366; n++) {
      const midnight = start + n * DAY
      const date = new Date(midnight)
      if (!months.includes(date.getUTCMonth() + 1)) continue
      const onDay = days.includes(date.getUTCDate())
      const onWeekday = weekdays.includes(date.getUTCDay())
      if (!(anyDay ? onDay && onWeekday : onDay || onWeekday)) continue
      const offsets = new Set([offset(midnight - DAY), offset(midnight + 2 * DAY)])
      for (const hour of hours) for (const minute of minutes) {
        const time = midnight + (hour * 60 + minute) * MINUTE
        if (time < wallNow) continue
        const match = [...offsets].map(value => time - value).sort((a, b) => a - b)
          .find(at => readClock(format, at) === time)
        if (match !== undefined && match > after) return match
      }
    }
    return null
  }
}

export function latestScheduledAt(next: (after: number) => number | null, due: number, now: number): number {
  for (const lookback of [60 * MINUTE, DAY, 32 * DAY, 400 * DAY, now - due + 1]) {
    let latest: number | null = null
    let at = next(Math.max(due - 1, now - lookback))
    while (at !== null && at <= now) {
      latest = at
      at = next(at)
    }
    if (latest !== null) return latest
  }
  return due
}
