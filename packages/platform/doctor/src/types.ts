/**
 * Shared shapes for the doctor probe cluster.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有与体检探针上下文同形的既有契约，签名与错误语义都无法对齐
 * Q2 依赖方向合法吗 —— doctor 只允许依赖契约与 outbound-guard，没有可上移的共享探针抽象
 * Q3 实例必须唯一吗 —— 这些是描述性类型与无状态探针，不存在单例约束
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import type { DoctorCheckCategory, DoctorCheckResult, ProviderHealthState } from '@tzs/contracts'

/** Read-only runtime facts one probe may consult. */
export interface DoctorProbeContext {
  /** Tzs home; every probe treats it as read-only. */
  readonly stateDir: string
  /** Composition root holding `*.yml` profiles and per-profile manifests. */
  readonly profilesDir: string
  /** Crash diagnostics root; only counts and timestamps are read, never dump bytes. */
  readonly crashDir: string
  /** Repository root for the `shortcut:` ledger, when the caller has one. */
  readonly workspaceRoot: string | undefined
  /** Operating-system home directory, used for path generalization. */
  readonly homeDir: string
  /** Operating-system user name, used for path generalization. */
  readonly userName: string
  /** Environment mapping; probes never mutate it. */
  readonly env: Readonly<Record<string, string | undefined>>
  /** Epoch milliseconds source, injectable for deterministic tests. */
  readonly now: () => number
  /** Host-dependent stand-ins; probes skip their section when a port is absent. */
  readonly ports: DoctorProbePorts
}

/** One probe returns zero or more results; an empty list still yields a synthetic pass. */
export type DoctorProbe = (context: DoctorProbeContext) => Promise<readonly DoctorCheckResult[]> | readonly DoctorCheckResult[]

/** Injected stand-ins for network- and host-dependent probes. */
export interface DoctorProbePorts {
  /** Configured provider channels with their health state. */
  readonly providers?: () => Promise<readonly ProviderHealthState[]> | readonly ProviderHealthState[]
  /** Messaging channel installations detected by the host shell. */
  readonly channels?: () => Promise<readonly ChannelProbeResult[]> | readonly ChannelProbeResult[]
  /** Pre-computed `shortcut:` ledger, when the caller already owns one. */
  readonly debt?: () => Promise<DebtLedger> | DebtLedger
}

/** One messaging channel installation as reported by an injected port. */
export interface ChannelProbeResult {
  readonly channelId: string
  readonly installed: boolean
  readonly detail?: string
}

/** Counted `shortcut:` deferrals and their human-readable notes. */
export interface DebtLedger {
  readonly shortcuts: number
  readonly notes?: readonly string[]
}

/** Options accepted by {@link runDoctorChecks}. */
export interface DoctorCheckOptions {
  /** Explicit Tzs home; defaults to `$TZS_HOME` and then `<home>/.tzs`. */
  readonly stateDir?: string
  /** Explicit composition root; defaults to `<stateDir>/profiles`. */
  readonly profilesDir?: string
  /** Explicit crash-diagnostics root; defaults to `<stateDir>/crashpad`. */
  readonly crashDir?: string
  /** Repository root for the `shortcut:` ledger scan; scanning is skipped when absent. */
  readonly workspaceRoot?: string
  readonly homeDir?: string
  readonly userName?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => number
  /** Per-probe isolation budget in milliseconds. */
  readonly timeoutMs?: number
  /** Replacements for individual probes, keyed by category. */
  readonly probes?: Partial<Record<DoctorCheckCategory, DoctorProbe>>
  /** Injected ports for provider, channel, and debt evidence. */
  readonly ports?: DoctorProbePorts
}
