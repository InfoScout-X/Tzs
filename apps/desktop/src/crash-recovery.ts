/**
 * 复用形态: F5 | 来源: packages/platform/desktop-ipc:src/residency.ts:58-78
 * The renderer uses the same backoff within a sliding budget owned by the Client program.
 */
/// <reference path="./recovery-css.d.ts" />
// Keep recovery usable without a running Host or an external stylesheet.
import palette from '../../../packages/client/ui-theme/src/styles/design-platform.css?raw'
import base from '../../../packages/client/ui-theme/src/styles/base.css?raw'
import focus from '../../../packages/client/ui-theme/src/styles/focus.css?raw'
import recoveryStyles from './recovery.css?raw'
import type { ShellToHostMessage } from './windows.ts'

const CRASH_WINDOW_MS = 5 * 60_000
const HEALTHY_MS = 60_000
const RENDERER_LIMIT = 3

export function formatExitCodeHex(code: number): string {
  return Number.isFinite(code) ? `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}` : 'unknown'
}

export class CrashBudgetTracker {
  private attempts: number[] = []

  used(now: number, healthySince?: number): number {
    const last = this.attempts.at(-1)
    if (last !== undefined && healthySince !== undefined && now - Math.max(healthySince, last) >= HEALTHY_MS) {
      this.reset()
    }
    this.attempts = this.attempts.filter(at => now - at < CRASH_WINDOW_MS)
    return this.attempts.length
  }

  take(now: number, healthySince?: number): number | null {
    const used = this.used(now, healthySince)
    if (used >= RENDERER_LIMIT) return null
    this.attempts.push(now)
    return used === 0 ? 0 : 1_000 * 2 ** (used - 1)
  }

  reset(): void {
    this.attempts = []
  }
}

type RendererRecovery =
  | { readonly action: 'ignore' | 'wait-for-host' | 'show-safe-mode' }
  | { readonly action: 'recreate-window'; readonly delayMs: number }

export function decideRendererRecovery(input: {
  readonly reason: string
  readonly hostHealthy: boolean
  readonly budget: CrashBudgetTracker
  readonly now: number
  readonly healthySince?: number | undefined
}): RendererRecovery {
  if (!isUnexpectedExit(input.reason)) return { action: 'ignore' }
  if (!input.hostHealthy) {
    return { action: input.budget.used(input.now, input.healthySince) < RENDERER_LIMIT
      ? 'wait-for-host' : 'show-safe-mode' }
  }
  const delayMs = input.budget.take(input.now, input.healthySince)
  return delayMs === null ? { action: 'show-safe-mode' } : { action: 'recreate-window', delayMs }
}

export function isUnexpectedExit(reason: string): boolean {
  return reason !== 'clean-exit' && reason !== 'killed'
}

export function decideGpuFallback(timestamps: readonly number[], now: number): boolean {
  return timestamps.filter(at => at <= now && now - at < CRASH_WINDOW_MS).length >= 2
}

const CRASH_REASONS = [
  'clean-exit', 'killed', 'crashed', 'oom', 'launch-failed', 'integrity-failure',
  'abnormal-exit', 'memory-eviction', 'exit', 'ready', 'gave-up', 'protocol-error',
  'unresponsive', 'responsive', 'load-failed', 'recovered', 'uncaught-exception',
  'unhandled-rejection', 'diagnostics-unavailable', 'update-rollback',
  'cua-hotkey-unavailable', 'cua-kill-failed',
] as const
const PROCESS_TYPES = ['Renderer', 'GPU', 'Utility', 'Host', 'Main', 'Zygote', 'Sandbox helper', 'PPAPI plugin', 'PPAPI broker']
const ROUTE_FAMILIES = ['/tickets', '/settings', '/sessions', '/workspaces', '/workspace', '/chat']

export interface CrashEventInput {
  readonly now?: number
  readonly kind: 'renderer' | 'child' | 'host' | 'main'
  readonly reason: string
  readonly processType: string
  readonly exitCode?: number | null
  readonly pid?: number | undefined
  readonly route?: string
  readonly hostHealthy?: boolean
  readonly attempt?: number
  readonly action?: RendererRecovery['action'] | 'restart-host' | 'gpu-fallback' | 'update-rollback' | 'record'
}

function routeFamily(route: string | undefined): string | null {
  if (route === undefined) return null
  // Only emit a known route family. Query, fragment and dynamic path segments may carry user data.
  const path = route.split(/[?#]/u, 1)[0]
  return ROUTE_FAMILIES.find(family => path === family || path?.startsWith(`${family}/`)) ?? '/'
}

export function buildCrashEventRecord(input: CrashEventInput) {
  const exitCode = typeof input.exitCode === 'number' && Number.isFinite(input.exitCode) ? input.exitCode : null
  return {
    timestamp: new Date(input.now ?? Date.now()).toISOString(),
    kind: input.kind,
    reason: CRASH_REASONS.find(reason => reason === input.reason) ?? 'unknown',
    exitCode,
    exitCodeHex: formatExitCodeHex(exitCode ?? NaN),
    processType: PROCESS_TYPES.includes(input.processType) ? input.processType : 'Other',
    pid: input.pid ?? null,
    route: routeFamily(input.route),
    hostHealthy: input.hostHealthy ?? null,
    attempt: input.attempt ?? null,
    action: input.action ?? 'record',
  }
}

export type RecoveryPageKind = 'renderer' | 'host'

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

export function renderSafeModeHtml(
  event: { readonly reason: string; readonly exitCodeHex: string },
  kind: RecoveryPageKind = 'renderer',
  dark = false,
): string {
  const host = kind === 'host'
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Tzs Recovery</title>
  <style>${palette}\n${base}\n${focus}\n${recoveryStyles}</style>
</head>
<body${dark ? ' data-ds-dark-theme' : ''}>
<main>
  <p class="recovery-brand">Tzs</p>
  <h1>${host ? 'Host 恢复 / Host recovery' : '安全恢复 / Safe mode'}</h1>
  <p>${host ? 'Host 已停止自动重启。 Automatic Host restarts have stopped.' : '窗口已停止自动重建。 Automatic window recovery has stopped.'}</p>
  <dl class="recovery-failure">
    <dt>最近故障 / Last failure</dt>
    <dd><code>${escapeHtml(event.reason)} · ${escapeHtml(event.exitCodeHex)}</code></dd>
  </dl>
  <div class="recovery-actions">
    ${host
      ? '<button type="button" class="primary" data-recovery-action="retry-host">重试启动 Host / Retry Host</button>'
      : '<button type="button" class="primary" data-recovery-action="reopen">重新打开窗口 / Reopen</button><button type="button" data-recovery-action="disable-gpu">禁用硬件加速并重启 / Restart with software rendering</button>'}
    <button type="button" data-recovery-action="diagnostics">打开本地诊断 / Open diagnostics</button>
    ${host ? '<button type="button" class="ghost" data-recovery-action="quit">退出 / Quit</button>' : ''}
  </div>
  <footer>
    <p class="recovery-note">本地转储在同级 crash-dumps。 Local dumps are in the sibling crash-dumps folder.</p>
    <p role="status" id="recovery-status"></p>
  </footer>
</main>
</body>
</html>`
}

/** Structural transport shared by the Shell and the packaged Host test. */
interface HostChild {
  readonly connected: boolean
  send(message: ShellToHostMessage, callback: (error: Error | null) => void): boolean
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  once(event: 'close', listener: (code: number | null) => void): unknown
  on(event: 'error', listener: () => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'close', listener: (code: number | null) => void): unknown
}

export function createHostChannel(child: HostChild, shutdownTimeoutMs: number) {
  let forcedExit: ReturnType<typeof setTimeout> | undefined
  let secret: ShellToHostMessage | undefined
  let started = false
  let shuttingDown = false
  const requestShutdown = (): void => {
    child.send({ type: 'shutdown' }, error => {
      if (error !== null && !child.connected) child.kill('SIGTERM')
    })
  }
  // Failed spawns emit error and then close, with no exit event.
  child.on('error', () => {})
  child.once('close', () => clearTimeout(forcedExit))
  return {
    send(message: ShellToHostMessage): void {
      // The packaged Host must install its handshake handler before the secret arrives.
      secret = message
    },
    kill(signal: 'SIGTERM' | 'SIGKILL'): void {
      if (signal === 'SIGTERM' && child.connected) {
        if (!shuttingDown && started) requestShutdown()
        shuttingDown = true
        // Startup/protocol shutdowns also need a deadline if IPC goes unanswered.
        forcedExit ??= setTimeout(() => { child.kill('SIGKILL') }, shutdownTimeoutMs)
      } else {
        child.kill(signal)
      }
    },
    onMessage(listener: (message: unknown) => void): () => void {
      const receive = (message: unknown): void => {
        if (typeof message === 'object' && message !== null && 'type' in message) {
          if (message.type === 'starting' && !started && child.connected) {
            started = true
            if (secret !== undefined) child.send(secret, () => {})
            secret = undefined
            if (shuttingDown) requestShutdown()
          }
          // Shell-owned CLI acknowledgements use the same private pipe but not the lifecycle protocol.
          if (message.type === 'autoloop-cli-approved') return
          // A late URL must not move the supervisor out of its stopping state.
          if (shuttingDown && message.type === 'url') return
        }
        listener(message)
      }
      child.on('message', receive)
      return () => { child.off('message', receive) }
    },
    onExit(listener: (code: number | null) => void): () => void {
      child.once('close', listener)
      return () => { child.off('close', listener) }
    },
  }
}

export function createHostTimers() {
  let nextDelay = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    delayNextRestart(milliseconds: number): void { nextDelay = milliseconds },
    cancel(): void {
      clearTimeout(timer)
      nextDelay = 0
    },
    setTimeout(action: () => void, milliseconds: number): unknown {
      timer = setTimeout(action, Math.max(milliseconds, nextDelay))
      nextDelay = 0
      return timer
    },
    clearTimeout(handle: unknown): void {
      clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
  }
}

export function abandonedLockDelay(now: number, mtime: number, staleMs: number): number {
  return Math.max(0, staleMs + 1_000 - Math.max(0, now - mtime))
}
