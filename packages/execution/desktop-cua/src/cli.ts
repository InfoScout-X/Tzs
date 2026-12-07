// 复用形态: F5 | 来源: vercel-labs/agent-desktop/apps/docs/content/docs/commands/observation.mdx:1-35
import type { DesktopCuaTarget } from '@tzs/contracts'
import type { Bounds, Point } from './dpi.ts'
import type { DesktopObservation, DesktopScreenshot, DesktopUiaDriver, DesktopWindow, DriverAction, DriverNode } from './driver.ts'
import { DesktopCuaError, safeError } from './errors.ts'
import { checkAction, handle, sameControl, sameWindow } from './policy.ts'
import { runDesktopProcess, type DesktopProcessRunner } from './process.ts'
import { MAX_DEPTH, MAX_NODES, selectNode } from './snapshot.ts'
import { Win32UiaDriver } from './win32.ts'

export interface AgentDesktopCliDriverOptions {
  readonly executable?: string
  readonly runner?: DesktopProcessRunner
  /** Trusted OS observation backing exact window, DPI, and password checks. */
  readonly guardDriver?: DesktopUiaDriver
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function sameBounds(left: Bounds, right: unknown): boolean {
  const point = record(right)
  return (['x', 'y', 'width', 'height'] as const).every(key =>
    typeof point[key] === 'number' && Math.abs(left[key] - point[key]) <= 1,
  )
}

function refFromSnapshot(data: Record<string, unknown>, expected: DriverNode): string | undefined {
  if (!expected.automationId || expected.bounds === null || typeof data.snapshot_id !== 'string') return undefined
  const [id, bounds] = [expected.automationId, expected.bounds]
  const refs: string[] = []
  let count = 0
  function visit(value: unknown, depth: number): void {
    if (depth > MAX_DEPTH || count >= MAX_NODES) return
    count++
    const node = record(value)
    const ref = node.ref_id
    if (node.native_id === id && sameBounds(bounds, node.bounds) && typeof ref === 'string'
      && /^@[a-z0-9_-]{1,64}:e[1-9]\d{0,5}$/i.test(ref) && ref.startsWith(`@${data.snapshot_id}:`)) refs.push(ref)
    if (depth < MAX_DEPTH && Array.isArray(node.children)) for (const child of node.children) {
      if (count >= MAX_NODES || refs.length > 1) break
      visit(child, depth + 1)
    }
  }

  if (Array.isArray(data.tree)) for (const root of data.tree) {
    if (count >= MAX_NODES || refs.length > 1) break
    visit(root, 1)
  } else visit(data.tree, 1)
  return data.complete === true && refs.length === 1 ? refs[0] : undefined
}

export class AgentDesktopCliDriver implements DesktopUiaDriver {
  readonly #executable: string
  readonly #run: DesktopProcessRunner
  readonly #guard: DesktopUiaDriver
  #available = false

  constructor(options: AgentDesktopCliDriverOptions = {}) {
    this.#executable = options.executable ?? 'agent-desktop'
    this.#run = options.runner ?? runDesktopProcess
    this.#guard = options.guardDriver ?? new Win32UiaDriver()
  }

  private async invoke(args: readonly string[], signal: AbortSignal, input?: string): Promise<Record<string, unknown>> {
    if (signal.aborted) throw new DesktopCuaError('killed')
    try {
      const response = await this.#run({
        executable: this.#executable, args, signal,
        ...(input === undefined ? {} : { input }),
      })
      if (signal.aborted) throw new DesktopCuaError('killed')
      const result = record(JSON.parse(response.output) as unknown)
      if (response.status !== 0 || result.ok !== true) {
        if (['STALE_REF', 'SNAPSHOT_NOT_FOUND', 'AMBIGUOUS_TARGET', 'WINDOW_NOT_FOUND', 'POLICY_DENIED'].includes(
          String(record(result.error).code),
        )) throw new DesktopCuaError('target-denied')
        throw new DesktopCuaError('driver-unavailable')
      }
      return record(result.data)
    } catch (error) {
      throw safeError(error, signal)
    }
  }

  async probe(signal: AbortSignal): Promise<void> {
    await this.invoke(['version'], signal)
    this.#available = true
  }

  listWindows(signal: AbortSignal): Promise<readonly DesktopWindow[]> {
    return this.#guard.listWindows?.(signal) ?? Promise.reject(new DesktopCuaError('driver-unavailable'))
  }

  async observe(target: DesktopCuaTarget, signal: AbortSignal, point?: Point): Promise<DesktopObservation> {
    if (!this.#available) await this.probe(signal)
    return this.#guard.observe(target, signal, point)
  }

  async screenshot(window: DesktopWindow, signal: AbortSignal): Promise<DesktopScreenshot> {
    if (!this.#available) await this.probe(signal)
    return this.#guard.screenshot(window, signal)
  }

  async perform(window: DesktopWindow, action: DriverAction, signal: AbortSignal): Promise<void> {
    const point = action.kind === 'click' ? action.point : undefined
    const state = await this.observe(window, signal, point)
    if (!sameWindow(window, state.window)) throw new DesktopCuaError('target-denied')
    checkAction(state, action)
    if (action.kind === 'pressKey' || action.element === undefined) return this.#guard.perform(window, action, signal)

    const node = selectNode(state.tree, 'id', action.element.id)
    if (node.isPassword !== false) throw new DesktopCuaError('password-control')
    if (!sameControl(node, action.element) || !node.isEnabled) throw new DesktopCuaError('target-denied')
    const hwnd = handle(window.windowHandle)
    const windowId = /^\d+$/.test(hwnd) ? `w-${hwnd}` : hwnd
    const snapshot = await this.invoke(['snapshot', '--window-id', windowId, '--include-bounds', '--max-depth', String(MAX_DEPTH)], signal)
    if (record(snapshot.window).id !== windowId) throw new DesktopCuaError('target-denied')
    const ref = refFromSnapshot(snapshot, node)
    if (ref === undefined) return this.#guard.perform(window, action, signal)

    const live = await this.#guard.observe(window, signal, point)
    if (!sameWindow(window, live.window)) throw new DesktopCuaError('target-denied')
    checkAction(live, action)
    const current = selectNode(live.tree, 'id', action.element.id)
    if (current.isPassword !== false) throw new DesktopCuaError('password-control')
    if (!sameControl(current, node) || !current.isEnabled || current.bounds === null || !sameBounds(current.bounds, node.bounds)) {
      throw new DesktopCuaError('target-denied')
    }
    if (action.kind === 'click') await this.invoke(['click', ref], signal)
    else await this.invoke(['type', ref, '--stdin'], signal, action.text)
  }
}

/** Prefer the installed CLI and fall back to the native guarded Windows driver. */
export async function selectDesktopUiaDriver(signal: AbortSignal, options: AgentDesktopCliDriverOptions = {}): Promise<DesktopUiaDriver> {
  const guardDriver = options.guardDriver ?? new Win32UiaDriver()
  const cli = new AgentDesktopCliDriver({ ...options, guardDriver })
  try {
    await cli.probe(signal)
    return cli
  } catch (error) {
    const failure = safeError(error, signal)
    if (failure.reason !== 'driver-unavailable' || (process.platform !== 'win32' && options.guardDriver === undefined)) throw failure
    return guardDriver
  }
}
