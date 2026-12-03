/**
 * 复用形态: F5 | 来源: apps/desktop/electron:main.ts:438-451（健康探针的请求头与超时范式，改为急停调用）
 *
 * S33: the Shell half of the CUA kill switch.
 *
 * `@tzs/desktop-cua` owns `armed`/`killed` and the queue; the Shell only has to
 * deliver the signal while CUA is active. Two rules keep a process-wide `Esc`
 * from becoming an input sink:
 *
 * - The accelerator exists only while the kill switch is armed. Arming registers
 *   it, disarming and window teardown unregister it, so ordinary typing in any
 *   other window is untouched between CUA sessions.
 * - The kill request is fired, not awaited, so the Renderer's key handling is
 *   never blocked behind a loopback round trip — the abort has to land before
 *   the next action is dispatched, and the pending action joins the queue.
 */

/** Accelerator registered while CUA is active. */
export const CUA_KILL_SHORTCUT = 'Escape'

/** Renderer channel that tells the Shell whether CUA holds the desktop right now. */
export const CUA_ACTIVITY_CHANNEL = 'tzs:cua-activity'

/** Host route that aborts the queue and every in-flight desktop action. */
export const CUA_KILL_PATH = '/api/v1/cua/kill'

/**
 * Trusted local Shell launch only; reject ambiguous, relative, UNC and device paths.
 * Renderer activity cannot create a policy or pass this flag to the Host.
 */
export function readCuaShellAllowlist(argv: readonly string[], platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return undefined
  const flag = '--desktop-cua-allowlist'
  const matches = argv.filter(arg => arg === flag || arg.startsWith(flag + '='))
  if (matches.length !== 1 || !matches[0]?.startsWith(flag + '=')) return undefined
  const path = matches[0].slice(flag.length + 1)
  return /^[a-z]:[\\/][^\x00-\x1f:*?"<>|]+\.json$/i.test(path) ? path : undefined
}

/** A Shell may arm only the first Host child, and only once its Esc hook exists. */
export function createCuaHostLaunchGate(allowlist: string | undefined, board: Pick<CuaKillSwitch, 'arm'>) {
  let consumed = false
  let active = false
  let stopping = false
  return {
    get active(): boolean { return active },
    get stopping(): boolean { return stopping },
    takeArgs(): readonly string[] {
      if (consumed) return []
      consumed = true
      if (allowlist === undefined || !board.arm()) return []
      active = true
      return ['--cua-allowlist', allowlist, '--cua-arm']
    },
    beginStop(): boolean {
      if (!active || stopping) return false
      stopping = true
      return true
    },
    retire(): void {
      consumed = true
      active = false
    },
  }
}
/** Bound on the loopback kill request; a hung Host must not hold the Shell. */
export const CUA_KILL_REQUEST_TIMEOUT_MS = 1_000

/** The `globalShortcut` surface this module needs; `electron.globalShortcut` satisfies it. */
export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}

export interface CuaKillSwitchOptions {
  readonly shortcuts: GlobalShortcutLike
  /** Perform the kill; called once per trigger and never awaited by the handler. */
  readonly kill: () => Promise<void>
  readonly shortcut?: string
  /** Observes a failed kill. The message must not carry the Host token. */
  readonly onError?: (error: unknown) => void
}

export interface CuaKillSwitch {
  /** Register the accelerator. Idempotent; returns whether it is now armed. */
  arm(): boolean
  /** Unregister and forget. Safe when never armed. */
  disarm(): void
  readonly armed: boolean
  /** Unconditional release for window teardown and app quit. */
  dispose(): void
}

/**
 * Build the kill switch.
 *
 * `arm()` reports `false` when the OS refuses the accelerator (another app holds
 * `Esc`, or a bare `Escape` is not a legal global accelerator on the platform);
 * the Renderer can then only rely on the in-window button. The switch stays
 * disarmed rather than pretending the hotkey works.
 */
export function createCuaKillSwitch(options: CuaKillSwitchOptions): CuaKillSwitch {
  const accelerator = options.shortcut ?? CUA_KILL_SHORTCUT
  let armed = false

  const trigger = (): void => {
    // Fired without awaiting: the abort must not queue behind anything.
    void options.kill().catch((error: unknown) => { options.onError?.(error) })
  }

  return {
    arm(): boolean {
      if (armed) return true
      if (!options.shortcuts.register(accelerator, trigger)) return false
      armed = true
      return true
    },
    disarm(): void {
      if (!armed) return
      options.shortcuts.unregister(accelerator)
      armed = false
    },
    get armed(): boolean {
      return armed
    },
    dispose(): void {
      if (!armed) return
      armed = false
      options.shortcuts.unregister(accelerator)
    },
  }
}

/**
 * Ask the Host to kill CUA.
 *
 * Same request shape as the health probe: loopback only, `x-tzs-request`, bearer
 * token. The token is read from the closure and never stringified into an error
 * or a log line — failures surface as the route's status code only.
 * @param connection - the live Host origin and bearer token.
 * @param fetchImpl - query seam.
 * @returns whether the Host accepted the kill.
 */
export async function requestHostCuaKill(
  connection: { readonly origin: string; readonly token: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const response = await fetchImpl(`${connection.origin}${CUA_KILL_PATH}`, {
    method: 'POST',
    headers: { 'x-tzs-request': '1', authorization: `Bearer ${connection.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(CUA_KILL_REQUEST_TIMEOUT_MS),
  })
  void response.body?.cancel().catch(() => {})
  if (!response.ok) throw new Error(`CUA kill was rejected with status ${String(response.status)}`)
  return true
}
