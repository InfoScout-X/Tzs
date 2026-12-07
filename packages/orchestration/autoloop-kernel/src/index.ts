/** Event-driven automation lifecycle and durable projections. */
export const VERSION = '0.0.0'

export type {
  AutoloopCardKind,
  AutoloopRunState,
  AutoloopHopEnvelope,
} from '@tzs/contracts'

export { AutoloopKernel, type AutoloopOptions, type SubmitOutcome } from './kernel.ts'
export { cronClock } from './cron.ts'
export { MAX_HOPS, type IngestOutcome } from './decide.ts'
export { parseReceipt, type CardSpec, type Receipt } from './receipt.ts'
export type { AutoloopCard, AutoloopRule, AutoloopRun, CardAnswer, CardState, EventInput, EventRow, Snapshot, Wakeup } from './model.ts'
