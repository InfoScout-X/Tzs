/**
 * 复用形态: F4 | 来源: packages/client/ui-agent-preset/src/client/section-store.ts 的控制器 + createSnapshotStore 形态
 *
 * Diagnostics store for the settings section: one read of the Host's capability
 * report and health board, projected into the rows the section renders.
 *
 * The readiness verdict is the Host's, not this page's: a report that is
 * missing, unreadable, or says `failed` must surface as "not fine" — never as an
 * empty, all-good list. That rule lives in {@link diagnosticsView}, which is
 * pure so the section's copy and rows can be tested without a DOM.
 */

import type { Context as ClientContext } from '@tzs/cordis'
// Type-only: pulls the ctx.remote merge (the capability and health faces).
import type {} from '@tzs/api-remotes/client'
import type { ClientRemote } from '@tzs/api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@tzs/client-store'

/** The capability snapshot shape the Remote face exposes. */
type CapabilitySnapshot = NonNullable<ClientRemote['$capabilities']>

/** The health board shape the Remote face exposes. */
type HealthSnapshot = NonNullable<Awaited<ReturnType<NonNullable<ClientRemote['$health']>>>>

/** One capability row of the snapshot. */
export type CapabilityRow = CapabilitySnapshot['endpoints'] extends ReadonlyMap<string, infer R> ? R : never

/** Why the Host cannot serve one endpoint, normalized for copy. */
export type MissingReason = 'not-registered' | 'service-not-mounted' | 'unknown'

/** Section state: the two reads and the last attempt's verdict. */
export interface DiagnosticsState {
  status: 'idle' | 'loading' | 'ready' | 'unreadable'
  error: string | null
  capabilities: CapabilitySnapshot | undefined
  health: HealthSnapshot | undefined
}

const INITIAL: DiagnosticsState = { status: 'idle', error: null, capabilities: undefined, health: undefined }

/** What the section renders, derived from one read. */
export interface DiagnosticsView {
  /** Whether every required endpoint is callable; `unknown` when no report arrived. */
  readiness: 'ok' | 'failed' | 'unknown'
  /** Required endpoints the report declares. */
  requiredTotal: number
  /** Required endpoints the Host can answer. */
  requiredReady: number
  /** Required endpoints it cannot, in report order. */
  missing: readonly { endpoint: string; reason: MissingReason }[]
  /** Optional entries: only an available-and-sendable one is enabled. */
  optional: readonly { endpoint: string; reason: MissingReason }[]
  /** Health rows, unchanged. */
  checks: readonly { name: string; status: string; detail?: string }[]
  /** Worst health verdict, or undefined without a board. */
  healthStatus: string | undefined
  /** The report's own evaluation time. */
  checkedAt: string | null
}

/**
 * Normalize the Host's reason token.
 * @param reason - the report's `reason`, when it carries one.
 * @returns the token the copy table knows, or `unknown`.
 */
export function missingReason(reason: string | undefined): MissingReason {
  return reason === 'not-registered' || reason === 'service-not-mounted' ? reason : 'unknown'
}

/**
 * Project one state into the section's rows.
 *
 * A report with `ready: false`, a non-empty `missingRequired`, or any required
 * endpoint that is not available reads as `failed`; no report at all reads as
 * `unknown`, which the section renders as a failure to read, not as success.
 * @param state - the last read.
 * @returns the view model; `readiness` never claims `ok` without a report.
 */
export function diagnosticsView(state: DiagnosticsState): DiagnosticsView {
  const capabilities = state.capabilities
  const checks = (state.health?.checks ?? []).map(check => ({
    name: check.name,
    status: check.status,
    ...check.detail === undefined ? {} : { detail: check.detail },
  }))
  if (capabilities === undefined) {
    return {
      readiness: 'unknown',
      requiredTotal: 0,
      requiredReady: 0,
      missing: [],
      optional: [],
      checks,
      healthStatus: state.health?.status,
      checkedAt: null,
    }
  }
  const rows = [...capabilities.endpoints.values()]
  const required = rows.filter(row => row.requirement === 'required')
  const missing = required
    .filter(row => row.state !== 'available')
    .map(row => ({ endpoint: row.endpoint, reason: missingReason(row.reason) }))
  const optional = rows
    .filter(row => row.requirement === 'optional' && (row.state !== 'available' || row.requestPolicy !== 'send'))
    .map(row => ({ endpoint: row.endpoint, reason: missingReason(row.reason) }))
  const ready = capabilities.ready && capabilities.missingRequired.length === 0 && missing.length === 0
  return {
    readiness: ready ? 'ok' : 'failed',
    requiredTotal: required.length,
    requiredReady: required.length - missing.length,
    missing,
    optional,
    checks,
    healthStatus: state.health?.status,
    checkedAt: capabilities.checkedAt,
  }
}

/** Reads the two Host diagnostics surfaces and holds their last answer. */
export class DiagnosticsController {
  /** Observable diagnostics state. */
  readonly store: SnapshotStore<DiagnosticsState> = createSnapshotStore(INITIAL)
  private loading: Promise<void> | undefined
  constructor(private readonly ctx: ClientContext) {}

  /**
   * Read the capability report and the health board once.
   *
   * Both reads are optional on the Remote face so a stand-in composition that
   * publishes neither still mounts this section and says so.
   * @returns once both reads settled.
   */
  load(): Promise<void> {
    return this.loading ??= this.read().finally(() => { this.loading = undefined })
  }

  private async read(): Promise<void> {
    const before = this.store.getSnapshot()
    if (before.status === 'loading') return
    this.store.set({ ...before, status: 'loading', error: null })
    const remote = this.ctx.remote
    const refresh = remote.$capabilitiesRefresh
    const [capabilities, health] = await Promise.all([
      refresh === undefined ? Promise.resolve(remote.$capabilities) : refresh.call(remote),
      remote.$health === undefined ? Promise.resolve(undefined) : remote.$health.call(remote),
    ])
    if (capabilities === undefined && health === undefined) {
      this.store.set({
        status: 'unreadable',
        error: 'the Host answered neither the capability report nor the health board',
        capabilities: undefined,
        health: undefined,
      })
      return
    }
    this.store.set({ status: 'ready', error: null, capabilities, health })
  }
}
