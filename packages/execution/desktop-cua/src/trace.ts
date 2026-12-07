// reuse-exempt: Optional local desktop-CUA timing evidence; no runtime or policy state is logged.
import { appendFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export const CUA_TRACE_DIR_ENV = 'TZS_INTERNAL_CUA_TRACE_DIR'
const MAX_TRACE_EVENTS = 512
const INITIAL_MODE = 0o600

export type CuaTraceEvent = 'armed' | 'arm-refused' | 'esc-callback' | 'enqueued' | 'active'
  | 'native-dispatch' | 'kill-begin' | 'kill-applied' | 'settled'
  | 'kill-request' | 'kill-ack' | 'kill-failed' | 'disarmed'

export interface CuaTraceCounts {
  readonly active: number
  readonly queued: number
  readonly dispatched: number
  readonly settled: number
  readonly cancelled: number
}

export type CuaTraceSink = (event: CuaTraceEvent, counts?: CuaTraceCounts) => void

/**
 * Write a bounded, payload-free trace to a fresh local diagnostic directory.
 * The timestamp is recorded at the event, not at the asynchronous write.
 * Calibrate monotonic clocks across the Shell, Host and native observer before
 * comparing processes; UTC time is included only for correlation.
 * Never wait for the trace on the CUA or kill path.
 */
export function createCuaTrace(directory: string, role: 'shell' | 'host'): CuaTraceSink | undefined {
  if (!isAbsolute(directory)) return undefined
  const path = join(directory, role + '.jsonl')
  const pending: string[] = []
  let written = false
  let flushing = false
  let failed = false
  let events = 0

  const flush = async (): Promise<void> => {
    try {
      while (pending.length > 0) {
        const data = pending.splice(0).join('')
        if (written) await appendFile(path, data)
        else {
          await writeFile(path, data, { flag: 'wx', mode: INITIAL_MODE })
          written = true
        }
      }
    } catch {
      failed = true
      pending.length = 0
    } finally {
      flushing = false
    }
  }
  return (event, counts): void => {
    if (failed || events > MAX_TRACE_EVENTS) return
    const sequence = ++events
    pending.push(JSON.stringify({
      version: 1, role, sequence, event: sequence > MAX_TRACE_EVENTS ? 'overflow' : event,
      monotonicNs: process.hrtime.bigint().toString(), utcMs: Date.now(),
      ...(counts === undefined ? {} : {
        active: counts.active, queued: counts.queued, dispatched: counts.dispatched,
        settled: counts.settled, cancelled: counts.cancelled,
      }),
    }) + '\n')
    if (flushing) return
    flushing = true
    setImmediate(() => { void flush() })
  }
}
