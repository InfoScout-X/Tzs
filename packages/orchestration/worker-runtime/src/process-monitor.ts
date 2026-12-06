/**
 * Cross-platform process-tree CPU dual-sampling and stall detection (`06 §5.1`, `§5.5`, `§11.6`).
 *
 * Ports SIG's cumulative process-tree CPU delta algorithm and extends it with a Windows
 * PowerShell/CIM sampler. A silent worker whose process tree is still burning CPU is a build,
 * not a stall; an unreadable sample or a process tree whose membership changed between samples
 * is ALWAYS treated as hot (`§11.6`) so legitimate work is never falsely flagged.
 *
 * This module only observes and emits {@link AssignmentSignal} observations into
 * `Watchdog.observe()`; it NEVER terminates processes directly (`06 §5.1`, `§8.12`).
 * @module @tzs/worker-runtime/process-monitor
 */

import { execFile } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import type { FindingRecordValue } from '@tzs/contracts'
import type { AssignmentSignal, Watchdog } from '@tzs/core'
import { sampleWindowsProcessTreeKoffi } from './win32-process-times.ts'

const execFileAsync = promisify(execFile)

/** Default silence threshold before CPU dual-sampling starts (`§5.5`, `06 §5.1`: 8 min). */
export const DEFAULT_SILENCE_THRESHOLD_MS = 8 * 60_000

/** Default wait between the two cumulative-CPU snapshots (`§5.5`, `06 §5.1`: 2.5 s). */
export const DEFAULT_CPU_SAMPLE_INTERVAL_MS = 2_500

/** Default minimum cumulative CPU delta across the tree to consider the worker hot (50 ms). */
export const DEFAULT_MIN_CPU_DELTA_MS = 50

/** Default subprocess timeout for live OS samplers in milliseconds. */
export const DEFAULT_SAMPLER_TIMEOUT_MS = 5_000

/** One member of a sampled process tree, identified by PID and optional start-time stamp. */
export interface TreeMember {
  readonly pid: number
  readonly startTime?: string
}

/** One cumulative-CPU snapshot of a worker's process tree (`06 §5.1`). */
export interface TreeCpuSample {
  /** Sum of cumulative user+kernel CPU time across all tree members, in milliseconds. */
  readonly totalCpuMs: number
  /** Sorted identity keys (`pid@startTime`); two samples only compare when these match. */
  readonly members: readonly string[]
}

/** Parsed Windows process record produced by PowerShell/CIM sampling (`06 §5.1`). */
export interface WindowsProcessEntry {
  readonly pid: number
  readonly ppid: number
  readonly creationDate?: string
  readonly totalProcessorTimeMs: number
}

/** Outcome of comparing two consecutive {@link TreeCpuSample} snapshots (`§11.6`). */
export type CpuDeltaEvaluation =
  | { readonly verdict: 'hot'; readonly reason: 'unreadable-or-tree-changed' }
  | { readonly verdict: 'hot'; readonly reason: 'cpu-active'; readonly deltaMs: number }
  | { readonly verdict: 'cold'; readonly reason: 'cpu-idle'; readonly deltaMs: number }

/** Options for {@link evaluateCpuDelta}. */
export interface EvaluateCpuDeltaOptions {
  /** Minimum CPU delta in milliseconds required to judge the tree hot; defaults to 50 ms. */
  readonly minCpuDeltaMs?: number
}

/** Options for {@link sampleProcessTreeCpu}. */
export interface SampleProcessTreeOptions {
  /** Maximum time in milliseconds to wait on OS sampling commands; defaults to 5,000 ms. */
  readonly timeoutMs?: number
}

/**
 * Parse cumulative CPU time (`utime + stime`, in milliseconds) from Linux `/proc/<pid>/stat`.
 *
 * Returns `undefined` if the text cannot be parsed, because an unreadable sample must never
 * serve as stall evidence (`§11.6`).
 * @param text - Raw contents of `/proc/<pid>/stat`.
 * @param clockTicksPerSecond - Kernel `USER_HZ` tick rate (defaults to `100`).
 * @returns Cumulative CPU time in milliseconds, or `undefined` when unreadable.
 */
export function parseProcStatCpuMs(text: string, clockTicksPerSecond = 100): number | undefined {
  if (!Number.isFinite(clockTicksPerSecond) || clockTicksPerSecond <= 0) return undefined
  const close = text.lastIndexOf(')')
  if (close < 0) return undefined
  const fields = text.slice(close + 1).trim().split(/\s+/u)
  const rawUtime = fields[11]
  const rawStime = fields[12]
  if (rawUtime === undefined || rawStime === undefined) return undefined
  if (!/^\d+$/u.test(rawUtime) || !/^\d+$/u.test(rawStime)) return undefined
  const utime = Number(rawUtime)
  const stime = Number(rawStime)
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return undefined
  return ((utime + stime) * 1000) / clockTicksPerSecond
}

/**
 * Parse a POSIX `ps -o time=` duration string into cumulative CPU milliseconds.
 *
 * Supports `[DD-]HH:MM:SS`, `[DD-]MM:SS.cc`, `MM:SS`, and `SS[.ms]` formats. Returns `undefined`
 * for any unreadable or malformed input (`§11.6`).
 * @param text - Raw `time=` column value from `ps`.
 * @returns Cumulative CPU time in milliseconds, or `undefined` when unreadable.
 */
export function parseCpuTimeMs(text: string): number | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const dayMatch = /^(\d+)-(.*)$/u.exec(trimmed)
  const days = dayMatch !== null ? Number(dayMatch[1]) : 0
  const remainder = dayMatch !== null ? (dayMatch[2] ?? '') : trimmed
  if (remainder === '') return undefined
  const parts = remainder.split(':')
  if (parts.length < 1 || parts.length > 3) return undefined
  let seconds = 0
  for (const part of parts) {
    const match = /^(\d+)(?:\.(\d{1,3}))?$/u.exec(part)
    if (match === null) return undefined
    const whole = Number(match[1])
    const fracRaw = match[2]
    const frac = fracRaw !== undefined ? Number(fracRaw) / 10 ** fracRaw.length : 0
    seconds = seconds * 60 + whole + frac
  }
  const totalMs = Math.round((days * 86_400 + seconds) * 1000)
  return Number.isFinite(totalMs) ? totalMs : undefined
}

/**
 * Parse Windows PowerShell/CIM JSON process records (`06 §5.1`).
 *
 * Accepts either a JSON array or a single JSON object (PowerShell's `ConvertTo-Json` omits
 * array brackets when a pipeline yields one item). Each object must contain finite non-negative
 * `ProcessId`, `ParentProcessId`, and `TotalProcessorTimeMs` fields, plus an optional
 * `CreationDate` string. Returns `undefined` if the JSON is invalid or malformed (`§11.6`).
 * @param jsonText - Raw JSON stdout from PowerShell/CIM.
 * @returns Parsed Windows process entries, or `undefined` when unreadable.
 */
export function parseWindowsProcessSamples(jsonText: string): WindowsProcessEntry[] | undefined {
  const trimmed = jsonText.trim()
  if (trimmed === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  const entries: WindowsProcessEntry[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    const pid = record.ProcessId
    const ppid = record.ParentProcessId
    const cpuMs = record.TotalProcessorTimeMs
    const creationRaw = record.CreationDate

    if (
      typeof pid !== 'number'
      || !Number.isInteger(pid)
      || pid < 0
      || typeof ppid !== 'number'
      || !Number.isInteger(ppid)
      || ppid < 0
      || typeof cpuMs !== 'number'
      || !Number.isFinite(cpuMs)
      || cpuMs < 0
    ) {
      return undefined
    }

    let creationDate: string | undefined
    if (typeof creationRaw === 'string') {
      const normalized = creationRaw.trim()
      if (normalized !== '') creationDate = normalized
    } else if (creationRaw !== undefined && creationRaw !== null) {
      return undefined
    }

    entries.push({
      pid,
      ppid,
      ...(creationDate === undefined ? {} : { creationDate }),
      totalProcessorTimeMs: cpuMs,
    })
  }
  return entries
}

/**
 * Build a {@link TreeCpuSample} for `rootPid` and its transitive descendants from parsed Windows entries.
 * @param rootPid - Worker root process ID.
 * @param entries - Process entries returned by {@link parseWindowsProcessSamples}.
 * @returns Tree snapshot, or `undefined` if `rootPid` is absent from `entries`.
 */
export function buildTreeCpuSampleFromWindows(
  rootPid: number,
  entries: readonly WindowsProcessEntry[],
): TreeCpuSample | undefined {
  const byPid = new Map<number, WindowsProcessEntry>()
  const childrenOf = new Map<number, WindowsProcessEntry[]>()
  for (const entry of entries) {
    byPid.set(entry.pid, entry)
    const list = childrenOf.get(entry.ppid)
    if (list === undefined) childrenOf.set(entry.ppid, [entry])
    else list.push(entry)
  }
  const root = byPid.get(rootPid)
  if (root === undefined) return undefined

  const visited = new Set<number>([root.pid])
  const queue: WindowsProcessEntry[] = [root]
  let totalCpuMs = 0
  const members: string[] = []

  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    totalCpuMs += current.totalProcessorTimeMs
    members.push(formatMemberKey({
      pid: current.pid,
      ...(current.creationDate === undefined ? {} : { startTime: current.creationDate }),
    }))
    for (const child of childrenOf.get(current.pid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      queue.push(child)
    }
  }

  members.sort()
  return { totalCpuMs, members }
}

/**
 * Compare two consecutive process-tree CPU snapshots to classify hot vs. cold (`06 §5.1`, `§11.6`).
 *
 * - If either sample is `undefined` (unreadable), returns `{ verdict: 'hot', reason: 'unreadable-or-tree-changed' }`.
 * - If the sorted process-tree member sets differ, returns `{ verdict: 'hot', reason: 'unreadable-or-tree-changed' }`.
 * - If `second.totalCpuMs - first.totalCpuMs >= minCpuDeltaMs` (default `50` ms), returns `{ verdict: 'hot', reason: 'cpu-active', deltaMs }`.
 * - Otherwise returns `{ verdict: 'cold', reason: 'cpu-idle', deltaMs }`.
 * @param first - First tree snapshot.
 * @param second - Second tree snapshot taken after the sample interval.
 * @param options - Optional minimum CPU delta threshold in milliseconds.
 * @returns Hot/cold evaluation with diagnostic reason.
 */
export function evaluateCpuDelta(
  first: TreeCpuSample | undefined,
  second: TreeCpuSample | undefined,
  options: EvaluateCpuDeltaOptions = {},
): CpuDeltaEvaluation {
  const minCpuDeltaMs = options.minCpuDeltaMs ?? DEFAULT_MIN_CPU_DELTA_MS
  if (first === undefined || second === undefined) {
    return { verdict: 'hot', reason: 'unreadable-or-tree-changed' }
  }
  if (!sameMembers(first.members, second.members)) {
    return { verdict: 'hot', reason: 'unreadable-or-tree-changed' }
  }
  const deltaMs = second.totalCpuMs - first.totalCpuMs
  if (!Number.isFinite(deltaMs)) {
    return { verdict: 'hot', reason: 'unreadable-or-tree-changed' }
  }
  if (deltaMs >= minCpuDeltaMs) {
    return { verdict: 'hot', reason: 'cpu-active', deltaMs }
  }
  return { verdict: 'cold', reason: 'cpu-idle', deltaMs }
}

/**
 * Sample cumulative CPU time across `pid` and all its live descendants on the current OS (`06 §5.1`, `§11.6`).
 *
 * Uses `/proc` on Linux (falling back to `ps`), `ps` on other POSIX platforms, and PowerShell
 * `Get-CimInstance Win32_Process` (falling back to `Get-Process`) on Windows. Any sampling or
 * parsing failure returns `undefined`, which callers MUST treat as hot (`§11.6`).
 * @param pid - Root process ID to measure.
 * @param platform - Target OS platform; defaults to `process.platform`.
 * @param options - Optional subprocess timeout.
 * @returns Cumulative CPU snapshot, or `undefined` if unreadable.
 */
export async function sampleProcessTreeCpu(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  options: SampleProcessTreeOptions = {},
): Promise<TreeCpuSample | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const timeoutMs = options.timeoutMs ?? DEFAULT_SAMPLER_TIMEOUT_MS
  if (platform === 'win32') {
    const koffiResult = sampleWindowsProcessTreeKoffi(pid)
    if (koffiResult.kind === 'ok') return koffiResult.sample
    if (koffiResult.kind === 'not-found') return undefined
    return sampleWindowsTreeCpu(pid, timeoutMs)
  }
  if (platform === 'linux') {
    const procSample = sampleLinuxProcTreeCpu(pid)
    if (procSample !== undefined) return procSample
  }
  return samplePosixPsTreeCpu(pid, timeoutMs)
}

/** Live worker process metadata examined by {@link ProcessStallDetector}. */
export interface MonitoredWorkerProcess {
  /** Active assignment identifier. */
  readonly assignmentId: string
  /** Owning ticket identifier. */
  readonly ticketId: string
  /** Current assignment lease epoch (`§9.1.5`). */
  readonly leaseEpoch: number
  /** Root worker process ID. */
  readonly pid: number
  /** Epoch milliseconds of the worker's last output or spawn time. */
  readonly lastOutputAtMs: number
  /** Whether a person is currently active on the ticket (`§9.1.5`). */
  readonly userActive?: boolean
  /** Process identity (`pid@start`) the scanner observed; an intervention must still see this one. */
  readonly processIdentity?: string
  /** Optional trace identifier forwarded to Watchdog audit events. */
  readonly traceId?: string
}

/** Configuration for {@link ProcessStallDetector}. */
export interface ProcessStallDetectorOptions {
  /** Watchdog service receiving read-only snapshots and `AssignmentSignal` observations. */
  readonly watchdog: Watchdog
  /** Silence duration before dual-sampling starts; defaults to 8 minutes (`§5.5`). */
  readonly silenceThresholdMs?: number
  /** Interval between first and second CPU samples; defaults to 2,500 ms (`§5.5`). */
  readonly sampleIntervalMs?: number
  /** Minimum CPU delta to consider the process tree hot; defaults to 50 ms. */
  readonly minCpuDeltaMs?: number
  /** Injectable process-tree CPU sampler (defaults to {@link sampleProcessTreeCpu}). */
  readonly sampleTreeCpu?: (pid: number) => Promise<TreeCpuSample | undefined>
  /** Injectable sleep between dual samples (defaults to `setTimeout`). */
  readonly sleep?: (ms: number) => Promise<void>
  /** Injectable wall clock returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
}

/** Result of one {@link ProcessStallDetector.inspect} pass. */
export type ProcessInspectionResult =
  | { readonly status: 'active'; readonly silentMs: number; readonly findings: readonly FindingRecordValue[] }
  | {
      readonly status: 'hot'
      readonly silentMs: number
      readonly evaluation: Extract<CpuDeltaEvaluation, { readonly verdict: 'hot' }>
      readonly findings: readonly FindingRecordValue[]
    }
  | {
      readonly status: 'stalled'
      readonly silentMs: number
      readonly evaluation: Extract<CpuDeltaEvaluation, { readonly verdict: 'cold' }>
      readonly findings: readonly FindingRecordValue[]
    }

/**
 * Silence + dual-sample CPU stall detector feeding {@link Watchdog.observe} (`06 §5.1`, `§5.5`, `§11.6`).
 *
 * Tracks silence duration and per-assignment hot timestamps so an active long build is not
 * re-sampled on every tick. Emits `no_progress` or `orphaned_tree` {@link AssignmentSignal}
 * entries into `Watchdog.observe()` and NEVER terminates processes directly.
 */
export class ProcessStallDetector {
  private readonly silenceThresholdMs: number
  private readonly sampleIntervalMs: number
  private readonly minCpuDeltaMs: number
  private readonly sampleTreeCpu: (pid: number) => Promise<TreeCpuSample | undefined>
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly lastHotAt = new Map<string, number>()

  /**
   * @param options - Watchdog target, thresholds, and optional test seams.
   */
  constructor(private readonly options: ProcessStallDetectorOptions) {
    this.silenceThresholdMs = options.silenceThresholdMs ?? DEFAULT_SILENCE_THRESHOLD_MS
    this.sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_CPU_SAMPLE_INTERVAL_MS
    this.minCpuDeltaMs = options.minCpuDeltaMs ?? DEFAULT_MIN_CPU_DELTA_MS
    this.sampleTreeCpu = options.sampleTreeCpu ?? (pid => sampleProcessTreeCpu(pid))
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? Date.now
  }

  /**
   * Inspect one live worker process for CPU stall after silence exceeds the threshold (`06 §5.1`).
   *
   * Never kills processes. When dual-sampling confirms a cold tree (`verdict === 'cold'`),
   * emits a `no_progress` {@link AssignmentSignal} to `Watchdog.observe()`. When either sample
   * is unreadable or tree membership changes, treats the process as hot (`§11.6`) and advances
   * its hot watermark without emitting a stall signal.
   * @param candidate - Live worker process metadata.
   * @returns Inspection outcome and any Watchdog findings produced.
   */
  async inspect(candidate: MonitoredWorkerProcess): Promise<ProcessInspectionResult> {
    const baseline = Math.max(candidate.lastOutputAtMs, this.lastHotAt.get(candidate.assignmentId) ?? 0)
    const silentMs = Math.max(0, this.now() - baseline)
    if (silentMs < this.silenceThresholdMs) {
      return { status: 'active', silentMs, findings: [] }
    }

    const first = await this.sampleTreeCpu(candidate.pid)
    if (first === undefined) {
      this.lastHotAt.set(candidate.assignmentId, this.now())
      this.observeUnreadable(candidate)
      return {
        status: 'hot',
        silentMs,
        evaluation: { verdict: 'hot', reason: 'unreadable-or-tree-changed' },
        findings: [],
      }
    }

    await this.sleep(this.sampleIntervalMs)

    const second = await this.sampleTreeCpu(candidate.pid)
    const evaluation = evaluateCpuDelta(first, second, { minCpuDeltaMs: this.minCpuDeltaMs })
    if (evaluation.verdict === 'hot') {
      this.lastHotAt.set(candidate.assignmentId, this.now())
      if (evaluation.reason === 'unreadable-or-tree-changed') {
        this.observeUnreadable(candidate)
      }
      return { status: 'hot', silentMs, evaluation, findings: [] }
    }

    const observedAt = new Date(this.now()).toISOString()
    const signal: AssignmentSignal = {
      kind: 'no_progress',
      severity: 'warning',
      evidence: {
        ref: `process:stall/${String(candidate.pid)}/${String(Math.round(evaluation.deltaMs))}ms`,
        pid: candidate.pid,
        silentMs,
        deltaMs: evaluation.deltaMs,
        sampleIntervalMs: this.sampleIntervalMs,
        members: second?.members ?? [],
        ...(candidate.processIdentity === undefined ? {} : { processIdentity: candidate.processIdentity }),
      },
    }

    const findings = this.options.watchdog.observe({
      assignmentId: candidate.assignmentId,
      ticketId: candidate.ticketId,
      leaseEpoch: candidate.leaseEpoch,
      observedAt,
      ...(candidate.userActive === undefined ? {} : { userActive: candidate.userActive }),
      ...(candidate.processIdentity === undefined ? {} : { processIdentity: candidate.processIdentity }),
      ...(candidate.traceId === undefined ? {} : { traceId: candidate.traceId }),
      cpuSampleReadable: true,
      signals: [signal],
    })

    return { status: 'stalled', silentMs, evaluation, findings }
  }

  /**
   * Check whether a process tree outlived an ended/stopped assignment and report `orphaned_tree` (`§11.1`).
   *
   * Never kills the process tree; only observes and reports to `Watchdog.observe()`.
   * @param candidate - Ended assignment metadata and suspected surviving PID.
   * @returns Watchdog findings produced (empty if the process tree is gone/unreadable).
   */
  async inspectOrphanedTree(
    candidate: Omit<MonitoredWorkerProcess, 'lastOutputAtMs'> & { readonly detail?: string },
  ): Promise<FindingRecordValue[]> {
    const sample = await this.sampleTreeCpu(candidate.pid)
    if (sample === undefined) return []
    const observedAt = new Date(this.now()).toISOString()
    const signal: AssignmentSignal = {
      kind: 'orphaned_tree',
      severity: 'critical',
      evidence: {
        ref: `process:orphaned/${String(candidate.pid)}/${String(sample.members.length)}`,
        pid: candidate.pid,
        members: sample.members,
        totalCpuMs: sample.totalCpuMs,
        detail:
          candidate.detail
          ?? `Process tree rooted at PID ${String(candidate.pid)} is still alive with ${String(sample.members.length)} member(s)`,
      },
    }
    return this.options.watchdog.observe({
      assignmentId: candidate.assignmentId,
      ticketId: candidate.ticketId,
      leaseEpoch: candidate.leaseEpoch,
      observedAt,
      ...(candidate.userActive === undefined ? {} : { userActive: candidate.userActive }),
      ...(candidate.processIdentity === undefined ? {} : { processIdentity: candidate.processIdentity }),
      ...(candidate.traceId === undefined ? {} : { traceId: candidate.traceId }),
      cpuSampleReadable: true,
      signals: [signal],
    })
  }

  /**
   * Drop tracked hot-check state once an assignment ends.
   * @param assignmentId - Assignment identifier to clear.
   */
  forget(assignmentId: string): void {
    this.lastHotAt.delete(assignmentId)
  }

  private observeUnreadable(candidate: MonitoredWorkerProcess): void {
    const observedAt = new Date(this.now()).toISOString()
    this.options.watchdog.observe({
      assignmentId: candidate.assignmentId,
      ticketId: candidate.ticketId,
      leaseEpoch: candidate.leaseEpoch,
      observedAt,
      ...(candidate.userActive === undefined ? {} : { userActive: candidate.userActive }),
      ...(candidate.processIdentity === undefined ? {} : { processIdentity: candidate.processIdentity }),
      ...(candidate.traceId === undefined ? {} : { traceId: candidate.traceId }),
      cpuSampleReadable: false,
    })
  }
}

// ----------------------------------------------------------------- internals

function formatMemberKey(member: TreeMember): string {
  return `${String(member.pid)}@${member.startTime ?? '?'}`
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

async function sampleWindowsTreeCpu(pid: number, timeoutMs: number): Promise<TreeCpuSample | undefined> {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$procs = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime',
    '$out = foreach ($p in $procs) {',
    '  $created = if ($null -ne $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString("o") } else { "" }',
    '  [PSCustomObject]@{',
    '    ProcessId = [int]$p.ProcessId',
    '    ParentProcessId = [int]$p.ParentProcessId',
    '    CreationDate = $created',
    '    TotalProcessorTimeMs = [math]::Round(([double]$p.KernelModeTime + [double]$p.UserModeTime) / 10000, 3)',
    '  }',
    '}',
    '$out | ConvertTo-Json -Compress',
  ].join('\n')

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShellCommand(script)],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    const entries = parseWindowsProcessSamples(stdout)
    if (entries === undefined) return undefined
    return buildTreeCpuSampleFromWindows(pid, entries)
  } catch {
    return sampleWindowsSingleProcessFallback(pid, timeoutMs)
  }
}

async function sampleWindowsSingleProcessFallback(
  pid: number,
  timeoutMs: number,
): Promise<TreeCpuSample | undefined> {
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$p = Get-Process -Id ${String(pid)}`,
    '$created = if ($null -ne $p.StartTime) { $p.StartTime.ToUniversalTime().ToString("o") } else { "" }',
    '[PSCustomObject]@{',
    '  ProcessId = [int]$p.Id',
    '  ParentProcessId = 0',
    '  CreationDate = $created',
    '  TotalProcessorTimeMs = [math]::Round($p.TotalProcessorTime.TotalMilliseconds, 3)',
    '} | ConvertTo-Json -Compress',
  ].join('\n')

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShellCommand(script)],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    )
    const entries = parseWindowsProcessSamples(stdout)
    if (entries === undefined) return undefined
    return buildTreeCpuSampleFromWindows(pid, entries)
  } catch {
    return undefined
  }
}

interface LinuxProcEntry {
  readonly pid: number
  readonly ppid: number
  readonly startTime: string
  readonly cpuMs: number
}

function parseLinuxProcEntry(pid: number, statText: string): LinuxProcEntry | undefined {
  const cpuMs = parseProcStatCpuMs(statText)
  if (cpuMs === undefined) return undefined
  const close = statText.lastIndexOf(')')
  if (close < 0) return undefined
  const fields = statText.slice(close + 1).trim().split(/\s+/u)
  const rawPpid = fields[1]
  const rawStart = fields[19]
  if (rawPpid === undefined || rawStart === undefined || !/^\d+$/u.test(rawPpid) || !/^\d+$/u.test(rawStart)) {
    return undefined
  }
  return {
    pid,
    ppid: Number(rawPpid),
    startTime: rawStart,
    cpuMs,
  }
}

function sampleLinuxProcTreeCpu(rootPid: number): TreeCpuSample | undefined {
  let rootStat: string
  try {
    rootStat = readFileSync(`/proc/${String(rootPid)}/stat`, 'utf8')
  } catch {
    return undefined
  }
  const rootEntry = parseLinuxProcEntry(rootPid, rootStat)
  if (rootEntry === undefined) return undefined

  let dirEntries: string[]
  try {
    dirEntries = readdirSync('/proc')
  } catch {
    return undefined
  }

  const byPid = new Map<number, LinuxProcEntry>([[rootPid, rootEntry]])
  const childrenOf = new Map<number, LinuxProcEntry[]>()

  for (const name of dirEntries) {
    if (!/^\d+$/u.test(name)) continue
    const pid = Number(name)
    if (pid === rootPid) continue
    let statText: string
    try {
      statText = readFileSync(`/proc/${name}/stat`, 'utf8')
    } catch {
      continue
    }
    const entry = parseLinuxProcEntry(pid, statText)
    if (entry === undefined) continue
    byPid.set(pid, entry)
    const list = childrenOf.get(entry.ppid)
    if (list === undefined) childrenOf.set(entry.ppid, [entry])
    else list.push(entry)
  }

  const visited = new Set<number>([rootPid])
  const queue: LinuxProcEntry[] = [rootEntry]
  let totalCpuMs = 0
  const members: string[] = []

  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    totalCpuMs += current.cpuMs
    members.push(formatMemberKey({ pid: current.pid, startTime: current.startTime }))
    for (const child of childrenOf.get(current.pid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      queue.push(child)
    }
  }

  members.sort()
  return { totalCpuMs, members }
}

interface PsProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly startTime?: string
}

function parsePsTreeRows(stdout: string): PsProcessRow[] {
  const rows: PsProcessRow[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const match = /^(\d+)\s+(\d+)(?:\s+(.*\S))?\s*$/u.exec(trimmed)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const startTime = match[3]
    rows.push({
      pid,
      ppid,
      ...(startTime === undefined ? {} : { startTime }),
    })
  }
  return rows
}

async function samplePosixPsTreeCpu(rootPid: number, timeoutMs: number): Promise<TreeCpuSample | undefined> {
  let treeOutput: string
  try {
    ;({ stdout: treeOutput } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,lstart='], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    }))
  } catch {
    try {
      ;({ stdout: treeOutput } = await execFileAsync('ps', ['-axo', 'pid=,ppid='], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      }))
    } catch {
      return undefined
    }
  }

  const rows = parsePsTreeRows(treeOutput)
  const byPid = new Map<number, PsProcessRow>()
  const childrenOf = new Map<number, PsProcessRow[]>()
  for (const row of rows) {
    byPid.set(row.pid, row)
    const list = childrenOf.get(row.ppid)
    if (list === undefined) childrenOf.set(row.ppid, [row])
    else list.push(row)
  }
  const root = byPid.get(rootPid)
  if (root === undefined) return undefined

  const members: TreeMember[] = []
  const visited = new Set<number>([rootPid])
  const queue: PsProcessRow[] = [root]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    members.push({
      pid: current.pid,
      ...(current.startTime === undefined ? {} : { startTime: current.startTime }),
    })
    for (const child of childrenOf.get(current.pid) ?? []) {
      if (visited.has(child.pid)) continue
      visited.add(child.pid)
      queue.push(child)
    }
  }

  let timeOutput: string
  try {
    ;({ stdout: timeOutput } = await execFileAsync(
      'ps',
      ['-p', members.map(m => String(m.pid)).join(','), '-o', 'pid=,time='],
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
    ))
  } catch {
    return undefined
  }

  const cpuByPid = new Map<number, number>()
  for (const line of timeOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(line)
    if (match === null) continue
    const parsedMs = parseCpuTimeMs(match[2] ?? '')
    if (parsedMs === undefined) return undefined
    cpuByPid.set(Number(match[1]), parsedMs)
  }

  let totalCpuMs = 0
  for (const member of members) {
    const ms = cpuByPid.get(member.pid)
    if (ms === undefined) return undefined
    totalCpuMs += ms
  }

  return {
    totalCpuMs,
    members: members.map(formatMemberKey).sort(),
  }
}
