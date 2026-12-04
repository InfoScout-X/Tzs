/**
 * 复用形态: F5 | 来源: packages/orchestration/worker-runtime/src/react-loop-adapter.ts:796-820（仅取双端 `ensureContext` 的装配顺序，代码按 `§S18.2`/`§S18.6` 规格重写）
 *
 * Shared ContextForge runtime for the desktop Host (`SPEC-GAP-07`, `§S18.2`–`§S18.6`).
 *
 * One `TokenCalibrator` and one `SelectionLedger` back BOTH Cordis trees — Direct Chat and the
 * SuperAgent worker — so calibration learned in one mode prices the other, and every context
 * build lands in the same `context-ledger.sqlite`. Each tree still mounts its own `spill-local`,
 * `spill-policy`, `ToolResultPruner` and `BasicCompactionEngine`; only the state is shared.
 */
import type { Context } from '@tzs/cordis'
import { join } from 'node:path'
import type { ContextForgeBridgeState } from '@tzs/agent-loop'
import type { ContextHealthView, ContextModeHealthView } from '@tzs/api'
import BasicCompactionEngine from '@tzs/compaction-basic'
import ToolResultPruner from '@tzs/compaction-tool-result-pruner'
import * as commandCompact from '@tzs/command-compact'
import { SelectionLedger, TokenCalibrator } from '@tzs/context-forge'
import LocalSpillStore from '@tzs/spill-local'
import * as spillPolicy from '@tzs/spill-policy'

/** The two context owners `§S18.6` reports separately. */
export type ContextMode = 'direct' | 'worker'

/** Session-id prefixes that encode the owning mode (`SessionOwnerKind` is not on the wire). */
const SESSION_PREFIX: Readonly<Record<ContextMode, string>> = { direct: 'dc-', worker: 'worker-' }

/** Tool results above this many estimated tokens leave the window for a `SpillRef` (`§S18.5`). */
const MAX_INLINE_TOKENS = 8_000

/** Options the Host already resolved before the runtime exists. */
export interface ContextRuntimeOptions {
  readonly stateDir: string
  readonly spillDir: string
}

interface ModeCounters {
  requests: number
  calibratorSamples: number
  compactionSucceeded: number
  compactionFailed: number
}

const emptyCounters = (): ModeCounters => ({
  requests: 0,
  calibratorSamples: 0,
  compactionSucceeded: 0,
  compactionFailed: 0,
})

/**
 * Whether this usage would reach `TokenCalibrator.record`.
 *
 * Mirrors the bridge's own guard: it prices `input + cacheRead + cacheWrite` and drops a request
 * whose prompt side is empty, so a zero-prompt answer is a request but not a calibration sample.
 */
function pricesIntoCalibration(usage: { inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined): boolean {
  if (usage === undefined) return false
  const prompt = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  return Number.isSafeInteger(prompt) && prompt > 0
}

/**
 * Host-owned ContextForge state plus the `§S18.6` aggregate.
 *
 * Construction never throws for an unusable ledger: a Host that cannot open
 * `context-ledger.sqlite` still answers requests, and `/health` reports the degraded state
 * instead of hiding it behind a zeroed counter.
 */
export class ContextRuntime {
  /** The single bridge state both Cordis trees read through `ctx.get('contextForge')`. */
  readonly forge: ContextForgeBridgeState

  private readonly ledger: SelectionLedger | undefined
  private readonly options: ContextRuntimeOptions
  private readonly counters: Record<ContextMode, ModeCounters> = { direct: emptyCounters(), worker: emptyCounters() }
  /**
   * Whether the compaction stack is wired.
   *
   * Both trees mount it lazily on their first request, so "no tree has booted yet" is not a
   * defect — a Host that has served nothing is healthy, and `configure` is the only thing that
   * can disprove it. A mount that rejects flips this to `false` permanently: the operator sees
   * `degraded` while `/compact` keeps answering `503 compaction-unavailable` instead of the
   * process refusing to start.
   */
  private compactionReady = true
  private closed = false

  constructor(options: ContextRuntimeOptions) {
    this.options = options
    let ledger: SelectionLedger | undefined
    try {
      ledger = new SelectionLedger({ dbPath: join(options.stateDir, 'context-ledger.sqlite') })
    } catch {
      ledger = undefined
    }
    this.ledger = ledger
    this.forge = ledger === undefined ? { calibrator: new TokenCalibrator() } : { calibrator: new TokenCalibrator(), ledger }
  }

  /**
   * Build the `configureContext` callback for one Cordis tree.
   *
   * The Direct Chat tree owns a `CommandRuntime`, so only it mounts `/compact`; the worker tree
   * still runs the engine for overflow rescue. Mounting happens after `AgentLoop`, which is where
   * both owners call this hook.
   * @param mode - Which tree is being configured; selects the command surface and counters.
   * @returns The hook both `DirectChatService` and `ReactLoopWorkerAdapter` accept.
   */
  configure(mode: ContextMode): (ctx: Context) => Promise<void> {
    return async (ctx: Context): Promise<void> => {
      try {
        await ctx.plugin(LocalSpillStore, { root: this.options.spillDir, cleanupPeriodDays: 30 })
        await ctx.plugin(spillPolicy, { maxInlineTokens: MAX_INLINE_TOKENS })
        await ctx.plugin(ToolResultPruner)
        // Worker needs the engine's request-overflow recovery hook; Direct Chat
        // keeps its existing manual command and explicit request policy.
        await ctx.plugin(BasicCompactionEngine, { auto: mode === 'worker' })
        if (mode === 'direct') await ctx.plugin(commandCompact)
      } catch (error) {
        // The request fails either way; recording it keeps `/health` honest about why.
        this.compactionReady = false
        throw error
      }
      const counters = this.counters[mode]
      ctx.on('session/event', (_session, event) => {
        if (event.type === 'assistant/message') {
          counters.requests += 1
          if (pricesIntoCalibration(event.data.usage)) counters.calibratorSamples += 1
        } else if (event.type === 'compaction/end') {
          if (event.data.error === undefined) counters.compactionSucceeded += 1
          else counters.compactionFailed += 1
        }
      })
    }
  }

  /**
   * `§S18.6` read-only snapshot.
   *
   * Ledger rows are counted from the database on every read, so the number survives a restart
   * without a separately persisted base. Nothing here can carry a session id, a filesystem path
   * or a credential: the five fields per mode are integers and three booleans.
   * @returns The aggregate `/health` view.
   */
  contextHealth(): ContextHealthView {
    return {
      available: true,
      compactionReady: this.compactionReady,
      ledgerReady: this.ledger !== undefined,
      byMode: { direct: this.modeHealth('direct'), worker: this.modeHealth('worker') },
    }
  }

  /** Close the ledger handle. Safe to call twice, and never throws: it sits in the shutdown chain. */
  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.ledger?.close()
    } catch {
      // A ledger that cannot close must not abort the rest of the shutdown chain.
    }
  }

  private modeHealth(mode: ContextMode): ContextModeHealthView {
    const counters = this.counters[mode]
    return {
      requests: counters.requests,
      calibratorSamples: counters.calibratorSamples,
      compactionSucceeded: counters.compactionSucceeded,
      compactionFailed: counters.compactionFailed,
      ledgerRows: this.ledger?.countBySessionPrefix(SESSION_PREFIX[mode]) ?? 0,
    }
  }
}
