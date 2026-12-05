/**
 * Wall-clock boundaries for recurring rules: two IANA zones without DST, the US DST gap and
 * repeated hour, month-end, and a leap day.
 *
 * These assertions pin the committed UTC target a rule lands on, because that instant is the
 * run idempotency key: a shifted or duplicated occurrence would either skip a reminder or run
 * two runs for one local occurrence.
 *
 * Recorded policy for a local time that does not exist (US spring forward): the occurrence is
 * skipped for that date and the next one lands on the following date; no `skipped` run is
 * written, because the Host only accounts for occurrences it actually committed. A repeated
 * local hour (US fall back) fires once, on the earlier offset.
 */
import { describe, expect, it } from 'vitest'
import { ScheduleId, createCronScheduleRecord, createDailyScheduleRecord, resolveRecurringOccurrence } from '../src/domain.ts'
import type { RecurringScheduleRecord } from '../src/types.ts'

/** The occurrence due at one accepted instant, and the next committed instant after it. */
function step(record: RecurringScheduleRecord, acceptedAt: number): { at: string; next: string | undefined } {
  const occurrence = resolveRecurringOccurrence(record, acceptedAt)
  return { at: occurrence.occurrenceAt, next: occurrence.nextScheduledAt }
}

/** Walk `count` occurrences forward from the committed target. */
function chain(record: RecurringScheduleRecord, count: number): string[] {
  const seen: string[] = []
  let cursor = record.scheduledAt
  for (let index = 0; index < count; index += 1) {
    const occurrence = step(record, Date.parse(cursor))
    seen.push(occurrence.at)
    if (occurrence.next === undefined) break
    cursor = occurrence.next
  }
  return seen
}

describe('schedule wall-clock boundaries', () => {
  it('keeps a fixed offset in zones without DST', () => {
    const now = Date.parse('2027-03-09T12:00:00.000Z')
    const shanghai = createDailyScheduleRecord(ScheduleId('daily-shanghai'), 'check', { time: '09:00:00', time_zone: 'Asia/Shanghai' }, now, 'Shanghai')
    const tokyo = createDailyScheduleRecord(ScheduleId('daily-tokyo'), 'check', { time: '09:00:00', time_zone: 'Asia/Tokyo' }, now, 'Tokyo')

    expect(shanghai.scheduledAt).toBe('2027-03-10T01:00:00.000Z')
    expect(tokyo.scheduledAt).toBe('2027-03-10T00:00:00.000Z')
    // Neither zone changes offset, so every day keeps its offset from UTC.
    expect(chain(shanghai, 3)).toEqual([
      '2027-03-10T01:00:00.000Z', '2027-03-11T01:00:00.000Z', '2027-03-12T01:00:00.000Z',
    ])
    expect(chain(tokyo, 3)).toEqual([
      '2027-03-10T00:00:00.000Z', '2027-03-11T00:00:00.000Z', '2027-03-12T00:00:00.000Z',
    ])
  })

  it('skips the date whose local time does not exist at the US spring gap', () => {
    // 2027-03-14 02:00 America/New_York jumps to 03:00, so 02:30 has no instant that day.
    const record = createDailyScheduleRecord(ScheduleId('dst-gap'), 'check', { time: '02:30:00', time_zone: 'America/New_York' }, Date.parse('2027-03-13T12:00:00.000Z'), 'Gap')
    const instants = chain(record, 3)

    expect(instants).toEqual([
      '2027-03-15T06:30:00.000Z', '2027-03-16T06:30:00.000Z', '2027-03-17T06:30:00.000Z',
    ])
    expect(instants.some(instant => instant.startsWith('2027-03-14'))).toBe(false)
  })

  it('fires a repeated local hour once on the US fall-back day', () => {
    // 2027-11-07 01:30 America/New_York happens twice: 05:30Z (EDT) and 06:30Z (EST).
    const record = createDailyScheduleRecord(ScheduleId('dst-repeat'), 'check', { time: '01:30:00', time_zone: 'America/New_York' }, Date.parse('2027-11-06T12:00:00.000Z'), 'Repeat')
    const instants = chain(record, 3)

    expect(instants).toEqual([
      '2027-11-07T05:30:00.000Z', '2027-11-08T06:30:00.000Z', '2027-11-09T06:30:00.000Z',
    ])
    // The second 01:30 (06:30Z on the same date) is not a second occurrence.
    expect(instants.filter(instant => instant.startsWith('2027-11-07'))).toHaveLength(1)
  })

  it('skips short months for a month-end cron rule', () => {
    const record = createCronScheduleRecord(ScheduleId('month-end'), 'close the books', { expression: '0 9 31 * *', time_zone: 'Asia/Tokyo' }, Date.parse('2027-01-30T00:00:00.000Z'), 'Month end')

    expect(record.scheduledAt).toBe('2027-01-31T00:00:00.000Z')
    expect(chain(record, 3)).toEqual([
      '2027-01-31T00:00:00.000Z', '2027-03-31T00:00:00.000Z', '2027-05-31T00:00:00.000Z',
    ])
  })

  it('lands on the leap day of a leap year', () => {
    const record = createCronScheduleRecord(ScheduleId('leap-day'), 'leap check', { expression: '0 0 29 2 *', time_zone: 'Asia/Tokyo' }, Date.parse('2027-03-01T00:00:00.000Z'), 'Leap day')

    // 2028-02-29 00:00 Asia/Tokyo is 2028-02-28T15:00Z.
    expect(record.scheduledAt).toBe('2028-02-28T15:00:00.000Z')
    expect(chain(record, 2)).toEqual(['2028-02-28T15:00:00.000Z', '2032-02-28T15:00:00.000Z'])
  })

  it('produces strictly increasing, unique instants across a year of daily runs', () => {
    const record = createDailyScheduleRecord(ScheduleId('daily-year'), 'check', { time: '08:15:00', time_zone: 'America/New_York' }, Date.parse('2027-01-01T00:00:00.000Z'), 'Year')
    const instants = chain(record, 365)
    expect(instants).toHaveLength(365)
    expect(new Set(instants).size).toBe(365)
    const epochs = instants.map(instant => Date.parse(instant))
    expect(epochs).toEqual([...epochs].sort((left, right) => left - right))
    // The offset moves once at each transition: 08:15 EST is 13:15Z, 08:15 EDT is 12:15Z.
    expect(instants.filter(instant => instant.startsWith('2027-03-13'))).toEqual(['2027-03-13T13:15:00.000Z'])
    expect(instants.filter(instant => instant.startsWith('2027-03-14'))).toEqual(['2027-03-14T12:15:00.000Z'])
    expect(instants.filter(instant => instant.startsWith('2027-11-07'))).toEqual(['2027-11-07T13:15:00.000Z'])
  })
})
