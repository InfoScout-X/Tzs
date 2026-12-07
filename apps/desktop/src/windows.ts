/**
 * Multi-window Host registry, typed Shell IPC bridge contract, and `§11.6` close-residency policy.
 *
 * Kept strictly free of Node, Electron, Cordis, and Agent internals (`08 §3–§4`) so it compiles
 * cleanly under `tsconfig.client.json` and runs in both browser renderers and unit tests.
 * @module @tzs/desktop/windows
 */

/** Loopback hostnames permitted for the management API (`§8.0`, `§8.13`). */
const LOOPBACK_HOSTNAMES: readonly string[] = ['127.0.0.1', '[::1]', 'localhost']

/** Shared Host connection coordinates handed to every desktop window (`08 §3` #9). */
export interface HostConnection {
  /** Loopback HTTP origin announced by the single Host process (`§8.13`). */
  readonly origin: string
  /** Ephemeral per-process bearer token for authenticating API calls (`§8.0`). */
  readonly token: string
}

/** One registered desktop window pointing at the shared Host on its own client route. */
export interface WindowDescriptor {
  /** Stable identifier for this BrowserWindow instance. */
  readonly id: string
  /** Window-local client route (for example `/tickets` or `/tickets/<id>`). */
  readonly route: string
  /** Shared Host loopback origin. */
  readonly origin: string
  /** Shared Host bearer token. */
  readonly token: string
  /** ISO 8601 UTC timestamp recording when the window opened. */
  readonly openedAt: string
}

/** Control messages emitted by the Host process toward the Shell (`§8.13`). */
export type HostToShellMessage =
  | { readonly type: 'starting' }
  | { readonly type: 'url'; readonly url: string; readonly token: string }
  | { readonly type: 'shutdown-complete' }

/** Control messages emitted by the Shell toward the Host process (`§8.13`). */
export type ShellToHostMessage =
  | { readonly type: 'secret'; readonly secret: string }
  | { readonly type: 'shutdown' }

/**
 * Typed preload / shell bridge contract exposed to a Renderer window (`08 §3` #1).
 *
 * Carries only control lifecycle coordinates (Host connection + graceful close requests),
 * never Agent business state or direct filesystem/Node access.
 */
export interface ShellIpcBridge {
  /** Retrieve the current shared Host loopback origin and bearer token. */
  getHostConnection(): Promise<HostConnection>
  /** Subscribe to Host connection updates after a `§8.13` Host restart. */
  onHostChanged(listener: (connection: HostConnection) => void): () => void
  /** Request opening an additional window targeting `route` on the same Host. */
  openWindow(route: string): Promise<string>
  /** Notify the Shell that this window is closing. */
  requestClose(windowId: string): Promise<CloseActionDecision>
  /** Optional native folder picker dialog exposed by the Electron Shell. */
  pickDirectory?(): Promise<string | null>
  /** Select and authorize a specific local Feishu CLI executable in the Shell. */
  pickLarkCli?(): Promise<string | null>
  /** Optional safe external URL opener (for WorkBuddy OAuth login in the user's browser). */
  openExternal?(url: string): Promise<void>
  /** Optional Windows titlebar overlay theme sync (light vs dark). */
  setTitleBarTheme?(dark: boolean): Promise<void>
}

/** Facts evaluated when a desktop window closes (`§11.6`). */
export interface CloseActionInput {
  /** Number of desktop windows still open after this window closes. */
  readonly openWindowCount: number
  /** Number of active (running or queued) Assignments currently owned by the Host. */
  readonly activeAssignments: number
}

/** Decision returned by {@link decideCloseAction} (`§11.6`). */
export type CloseActionDecision =
  | { readonly action: 'keep-open'; readonly reason: 'windows-remaining' }
  | { readonly action: 'reside-in-tray'; readonly reason: 'active-assignment' }
  | { readonly action: 'shutdown'; readonly reason: 'idle' }

/**
 * Check whether `origin` is a plain-HTTP loopback origin allowed by `§8.0` and `§8.13`.
 * @param origin - URL string to validate.
 * @returns true when `origin` is plain `http:` on `127.0.0.1`, `[::1]`, or `localhost` without credentials.
 */
export function isLoopbackHostOrigin(origin: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  return LOOPBACK_HOSTNAMES.includes(parsed.hostname)
}

function assertValidHostConnection(connection: HostConnection): HostConnection {
  if (!isLoopbackHostOrigin(connection.origin)) {
    throw new Error(
      `Refusing non-loopback host origin ${JSON.stringify(connection.origin)}: management API is loopback-only`,
    )
  }
  if (connection.token.trim() === '') {
    throw new Error('Refusing host connection with an empty bearer token')
  }
  return { origin: connection.origin, token: connection.token }
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer; got ${String(value)}`)
  }
}

/**
 * Decide what the desktop Shell must do when a window closes (`§11.6`).
 *
 * - If another window remains open, keep the application running normally.
 * - If the last window closed while at least one Assignment is active, keep the Host resident
 *   in the system tray so work completes without interruption.
 * - If the last window closed and no Assignment is active, initiate graceful Host shutdown.
 * @param input - remaining window count and active assignment count.
 * @returns deterministic close action and machine-readable reason.
 */
export function decideCloseAction(input: CloseActionInput): CloseActionDecision {
  assertNonNegativeInteger(input.openWindowCount, 'openWindowCount')
  assertNonNegativeInteger(input.activeAssignments, 'activeAssignments')

  if (input.openWindowCount > 0) {
    return { action: 'keep-open', reason: 'windows-remaining' }
  }
  if (input.activeAssignments > 0) {
    return { action: 'reside-in-tray', reason: 'active-assignment' }
  }
  return { action: 'shutdown', reason: 'idle' }
}

/**
 * Registry coordinating multiple desktop windows against one single-instance Host (`08 §3` #9).
 *
 * Every registered window shares the exact same validated loopback `origin` and `token` while
 * navigating independent client routes. When the Host restarts (`§8.13`), calling {@link setHost}
 * atomically rotates the shared coordinates across all open windows.
 */
export class WindowRegistry {
  private connection: HostConnection
  private readonly windows = new Map<string, WindowDescriptor>()
  private sequence = 0
  private readonly clock: () => string

  /**
   * Create a multi-window registry bound to a single Host connection.
   * @param initialHost - validated loopback origin and bearer token from `§8.13` handshake.
   * @param now - optional ISO UTC clock override for deterministic tests.
   */
  constructor(initialHost: HostConnection, now: () => string = () => new Date().toISOString()) {
    this.connection = assertValidHostConnection(initialHost)
    this.clock = now
  }

  /** Current shared Host loopback origin and bearer token. */
  get host(): HostConnection {
    return this.connection
  }

  /** Number of currently open desktop windows. */
  get size(): number {
    return this.windows.size
  }

  /**
   * Register a new desktop window targeting `route` on the shared Host.
   * @param route - window-local client route (defaults to `'/tickets'`).
   * @param explicitId - optional caller-provided window identifier.
   * @returns the created window descriptor.
   */
  openWindow(route = '/tickets', explicitId?: string): WindowDescriptor {
    const normalizedRoute = route.startsWith('/') ? route : `/${route}`
    const id = explicitId ?? `win-${String(++this.sequence)}`
    if (this.windows.has(id)) {
      throw new Error(`Window ${JSON.stringify(id)} is already registered`)
    }
    const descriptor: WindowDescriptor = {
      id,
      route: normalizedRoute,
      origin: this.connection.origin,
      token: this.connection.token,
      openedAt: this.clock(),
    }
    this.windows.set(id, descriptor)
    return descriptor
  }

  /**
   * Update the route of one open window without affecting sibling windows.
   * @param id - identifier of the window to navigate.
   * @param route - next client route.
   * @returns the updated window descriptor.
   */
  navigate(id: string, route: string): WindowDescriptor {
    const existing = this.windows.get(id)
    if (existing === undefined) {
      throw new Error(`Window ${JSON.stringify(id)} is not registered`)
    }
    const normalizedRoute = route.startsWith('/') ? route : `/${route}`
    const updated: WindowDescriptor = { ...existing, route: normalizedRoute }
    this.windows.set(id, updated)
    return updated
  }

  /**
   * Remove a closed window from the registry.
   * @param id - identifier of the window to close.
   * @returns true if the window existed and was removed.
   */
  closeWindow(id: string): boolean {
    return this.windows.delete(id)
  }

  /**
   * Close a window and immediately evaluate the `§11.6` close-residency policy.
   * @param id - identifier of the window being closed.
   * @param activeAssignments - number of currently active Assignments on the Host.
   * @returns the resulting close decision.
   */
  closeWindowAndDecide(id: string, activeAssignments: number): CloseActionDecision {
    this.windows.delete(id)
    return decideCloseAction({ openWindowCount: this.windows.size, activeAssignments })
  }

  /**
   * Rotate the shared Host connection across every open window after a Host restart (`§8.13`).
   * @param nextHost - new validated loopback origin and bearer token.
   */
  setHost(nextHost: HostConnection): void {
    const validated = assertValidHostConnection(nextHost)
    this.connection = validated
    for (const [id, descriptor] of this.windows) {
      this.windows.set(id, {
        ...descriptor,
        origin: validated.origin,
        token: validated.token,
      })
    }
  }

  /** Look up one registered window by id. */
  get(id: string): WindowDescriptor | undefined {
    return this.windows.get(id)
  }

  /** Return all currently open windows in registration order. */
  list(): readonly WindowDescriptor[] {
    return [...this.windows.values()]
  }
}
