import type { Args } from '@tzs/plugin-api'
import type { MockClock } from '@tzs/plugin-api/testing'

/**
 * What a test reads back of its session: each post to the ingest, each file
 * read, machine read and program run the plugin made, each debug line, the clock.
 */
export type SentSession = {
  readonly posts: Args<'http.fetch'>[]
  readonly reads: string[]
  readonly runs: Args<'process.run'>[]
  readonly lines: string[]
  readonly counts: { machineReads: number }
  readonly clock: MockClock
}
