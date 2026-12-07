// reuse-exempt: 急停、队列、审批与审计按 S33 冻结护栏组合，作用域为单个任务。
import { createHash, randomUUID } from 'node:crypto'
import type { CuaTraceCounts, CuaTraceEvent, CuaTraceSink } from './trace.ts'
import { V03_ERROR_CODES, type DesktopCuaAction, type DesktopCuaGuardDecision, type DesktopCuaTarget } from '@tzs/contracts'
import { contains, logicalToPhysical, physicalToLogical, validBounds, validPoint, type Point } from './dpi.ts'
import type { DesktopObservation, DesktopScreenshot, DesktopUiaDriver, DesktopWindow, DriverAction, DriverControl, DriverNode } from './driver.ts'
import { DesktopCuaError, safeError } from './errors.ts'
import { checkAction, checkTarget, handle, sameControl, sameTarget, sameWindow, virtualKey, type DesktopAllowRule } from './policy.ts'
import { createSnapshot, selectNode, type DesktopSnapshot, type SnapshotState } from './snapshot.ts'

export type DesktopCuaCommand = DesktopCuaAction | { readonly kind: 'click'; readonly ref: string }

export interface DesktopCuaContext {
  readonly tainted?: boolean
  readonly approvalToken?: string
  readonly ref?: string
}

export type DesktopCuaResult = { readonly kind: 'inspect'; readonly snapshot: DesktopSnapshot }
  | { readonly kind: 'screenshot'; readonly screenshot: DesktopScreenshot }
  | { readonly kind: 'click' | 'typeText' | 'pressKey' }

interface AuditSummary {
  readonly nodeCount: number
  readonly passwordCount: number
  readonly truncated: boolean
  readonly screenshotSha256?: string
}

export interface DesktopCuaAuditEntry {
  readonly kind: DesktopCuaCommand['kind']
  readonly windowHandle: string
  readonly coordinate?: Readonly<Point>
  readonly textLength?: number
  readonly decision: DesktopCuaGuardDecision
  readonly outcome: 'completed' | 'rejected' | 'failed'
  readonly elapsedMs: number
  readonly before?: AuditSummary
  readonly after?: AuditSummary
}

export interface DesktopCuaControllerOptions {
  readonly driver: DesktopUiaDriver
  readonly allow: readonly DesktopAllowRule[]
  readonly now?: () => number
  readonly minIntervalMs?: number
  readonly windowMs?: number
  readonly maxActions?: number
  readonly trace?: CuaTraceSink
}

type Request = {
  readonly target: DesktopCuaTarget
  readonly command: DesktopCuaCommand
  readonly context: DesktopCuaContext
}

interface Job extends Request {
  readonly resolve: (result: DesktopCuaResult) => void
  readonly reject: (error: DesktopCuaError) => void
}

const ALLOW = Object.freeze({ decision: 'allow' } as const)
const APPROVAL = Object.freeze({ decision: 'require-approval', reason: 'tainted-context' } as const)

function decision(error: DesktopCuaError): DesktopCuaGuardDecision {
  if (error.reason === 'tainted-context') return APPROVAL
  return Object.freeze({
    decision: 'deny', code: V03_ERROR_CODES.E31,
    reason: error.reason === 'driver-unavailable' ? 'target-denied' : error.reason,
  })
}

function isWrite(command: DesktopCuaCommand): boolean {
  return command.kind !== 'inspect' && command.kind !== 'screenshot'
}

function reference(request: Request): string | undefined {
  return 'ref' in request.command ? request.command.ref : request.context.ref
}

function approvalKey(request: Request): string {
  const { windowHandle, processName, windowTitle, automationId } = request.target
  return createHash('sha256').update(JSON.stringify([
    handle(windowHandle), processName, windowTitle, automationId, request.command, reference(request),
  ])).digest('hex')
}

function protectedNode(node: DriverControl): void {
  if (node.isPassword !== false) throw new DesktopCuaError('password-control')
}

export class DesktopCuaController {
  readonly #driver: DesktopUiaDriver
  readonly #allow: readonly DesktopAllowRule[]
  readonly #now: () => number
  readonly #interval: number
  readonly #windowMs: number
  readonly #maxActions: number
  readonly #queue: Job[] = []
  readonly #attempts: number[] = []
  readonly #audit: DesktopCuaAuditEntry[] = []
  readonly #approvals = new Map<string, { readonly key: string; readonly expires: number }>()
  #active: { job: Job; abort: AbortController } | undefined
  #listing: AbortController | undefined
  #latest: { state: SnapshotState; window: DesktopWindow } | undefined
  #unregister: (() => void) | undefined
  readonly #trace: CuaTraceSink | undefined
  #dispatched = 0
  #settled = 0
  #cancelled = 0
  #state: 'disarmed' | 'armed' | 'killed' = 'disarmed'

  constructor(options: DesktopCuaControllerOptions) {
    this.#trace = options.trace
    this.#driver = options.driver
    this.#allow = options.allow.map(rule => ({ ...rule }))
    this.#now = options.now ?? (() => performance.now())
    this.#interval = options.minIntervalMs ?? 100
    this.#windowMs = options.windowMs ?? 1_000
    this.#maxActions = options.maxActions ?? 5
    if (!Number.isFinite(this.#interval) || this.#interval < 0 || !Number.isFinite(this.#windowMs)
      || this.#windowMs <= 0 || !Number.isSafeInteger(this.#maxActions) || this.#maxActions <= 0) {
      throw new DesktopCuaError('rate-limited')
    }
  }

  /** Wave 2 supplies the trusted host registration for the hardware Esc event. */
  registerKillSwitch(register: (stop: () => void) => () => void): () => void {
    if (this.#unregister !== undefined) throw new DesktopCuaError('not-armed')
    let attached = true
    const dispose = register(() => { if (attached) this.kill() })
    if (typeof dispose !== 'function') {
      attached = false
      throw new DesktopCuaError('not-armed')
    }
    const unregister = () => {
      if (!attached) return
      attached = false
      process.off('disconnect', unregister)
      this.kill()
      this.#unregister = undefined
      dispose()
    }
    this.#unregister = unregister
    // A CUA controller owned by a Shell must lose its capabilities with the IPC link.
    // Standalone hosts have no parent IPC and retain their original lifecycle.
    if (typeof process.send === 'function') {
      process.once('disconnect', unregister)
      if (!process.connected) unregister()
    }
    return unregister
  }

  arm(): void {
    if (this.#state === 'killed') throw new DesktopCuaError('killed')
    if (this.#unregister === undefined) throw new DesktopCuaError('not-armed')
    this.#state = 'armed'
  }

  reset(): void {
    if (this.#state === 'killed') this.#state = 'disarmed'
  }

  rearm(): void {
    this.reset()
    this.arm()
  }

  kill(): void {
    this.traceQueue('kill-begin')
    this.#state = 'killed'
    this.#listing?.abort(new DesktopCuaError('killed'))
    this.#latest = undefined
    this.#approvals.clear()
    const error = new DesktopCuaError('killed')
    // A repeated kill cannot cancel the same still-reaping active job again.
    if (this.#trace !== undefined) this.#cancelled += this.#queue.length
      + (this.#active !== undefined && !this.#active.abort.signal.aborted ? 1 : 0)
    this.#active?.abort.abort(error)
    this.#active?.job.reject(error)
    for (const job of this.#queue.splice(0)) {
      this.record(job, { decision: decision(error), outcome: 'rejected', elapsedMs: 0 })
      job.reject(error)
    }
    this.traceQueue('kill-applied')
  }

  /** Only allowed metadata leaves the controller; native identities and nonmatches never enter the tool response. */
  async listAllowedWindows(signal: AbortSignal): Promise<readonly Pick<DesktopWindow,
    'windowHandle' | 'windowTitle' | 'processName' | 'windowBounds'>[]> {
    if (this.#state === 'killed' || signal.aborted) throw new DesktopCuaError('killed')
    if (this.#state !== 'armed') throw new DesktopCuaError('not-armed')
    if (this.#listing !== undefined) throw new DesktopCuaError('rate-limited')
    const listing = new AbortController()
    this.#listing = listing
    const effectiveSignal = AbortSignal.any([signal, listing.signal, AbortSignal.timeout(5_000)])
    try {
      const windows = await this.#driver.listWindows?.(effectiveSignal)
      if (effectiveSignal.aborted) throw new DesktopCuaError('killed')
      if (windows === undefined || windows.length > 256) throw new DesktopCuaError('driver-unavailable')
      const allowed = []
      const seen = new Set<string>()
      for (const window of windows) {
        try {
          checkTarget(window, this.#allow, window)
          if (!sameWindow(window, window) || !validBounds(window.windowBounds)) continue
        } catch { continue }
        const windowHandle = handle(window.windowHandle)
        if (seen.has(windowHandle)) continue
        seen.add(windowHandle)
        const { x, y, width, height } = window.windowBounds
        allowed.push({ windowHandle, windowTitle: window.windowTitle, processName: window.processName,
          windowBounds: { x, y, width, height } })
        if (allowed.length >= 64) break
      }
      return allowed
    } catch (error) {
      throw safeError(error, effectiveSignal)
    } finally {
      this.#listing = undefined
    }
  }

  /** Register a single-use approval from the trusted UI for the exact proposed action. */
  grantApproval(target: DesktopCuaTarget, command: DesktopCuaCommand, context: Pick<DesktopCuaContext, 'ref'> = {}): string {
    this.checkState(command)
    if (!isWrite(command)) throw new DesktopCuaError('target-denied')
    checkTarget(target, this.#allow)
    const now = this.#now()
    for (const [token, approval] of this.#approvals) if (approval.expires <= now) this.#approvals.delete(token)
    if (this.#approvals.size >= 64) throw new DesktopCuaError('rate-limited')
    const token = randomUUID()
    this.#approvals.set(token, { key: approvalKey({ target, command, context }), expires: now + 30_000 })
    return token
  }

  getAuditLog(): readonly DesktopCuaAuditEntry[] {
    return Object.freeze([...this.#audit])
  }

  async guard(target: DesktopCuaTarget, command: DesktopCuaCommand, context: DesktopCuaContext = {}): Promise<DesktopCuaGuardDecision> {
    const abort = new AbortController()
    try {
      const request = { target: { ...target }, command: { ...command }, context: { ...context } }
      await this.prepare(request, abort.signal)
      return ALLOW
    } catch (error) {
      return decision(safeError(error))
    }
  }

  execute(target: DesktopCuaTarget, command: DesktopCuaCommand, context: DesktopCuaContext = {}): Promise<DesktopCuaResult> {
    const request = { target: { ...target }, command: { ...command }, context: { ...context } }
    try {
      this.checkState(command)
      if (this.#queue.length >= 64) throw new DesktopCuaError('rate-limited')
    } catch (error) {
      const failure = safeError(error)
      this.record(request, { decision: decision(failure), outcome: 'rejected', elapsedMs: 0 })
      return Promise.reject(failure)
    }
    return new Promise((resolve, reject) => {
      this.#queue.push({ ...request, resolve, reject })
      this.traceQueue('enqueued')
      this.drain()
    })
  }

  private drain(): void {
    if (this.#active !== undefined) return
    const job = this.#queue.shift()
    if (job === undefined) return
    const abort = new AbortController()
    this.#active = { job, abort }
    this.traceQueue('active')
    void this.run(job, abort.signal).then(job.resolve, job.reject).finally(() => {
      this.#active = undefined
      if (this.#trace !== undefined) this.#settled++
      this.traceQueue('settled')
      this.drain()
    })
  }

  private traceQueue(event: CuaTraceEvent): void {
    const trace = this.#trace
    if (trace === undefined) return
    const counts: CuaTraceCounts = { queued: this.#queue.length, active: this.#active === undefined ? 0 : 1,
      dispatched: this.#dispatched, settled: this.#settled, cancelled: this.#cancelled }
    try { trace(event, counts) } catch { /* diagnostics must not alter controller behavior */ }
  }

  private checkState(command: DesktopCuaCommand, signal?: AbortSignal): void {
    if (this.#state === 'killed' || signal?.aborted) throw new DesktopCuaError('killed')
    if (isWrite(command) && this.#state !== 'armed') throw new DesktopCuaError('not-armed')
  }

  private approval(request: Request): string | undefined {
    if (!isWrite(request.command) || request.context.tainted !== true) return undefined
    const token = request.context.approvalToken
    const approval = token === undefined ? undefined : this.#approvals.get(token)
    if (approval === undefined || approval.expires <= this.#now() || approval.key !== approvalKey(request)) {
      throw new DesktopCuaError('tainted-context')
    }
    return token
  }

  private checkRate(): number {
    const now = this.#now()
    while (this.#attempts[0] !== undefined && this.#attempts[0] <= now - Math.max(this.#windowMs, this.#interval)) {
      this.#attempts.shift()
    }
    const last = this.#attempts.at(-1)
    const count = this.#attempts.filter(at => at > now - this.#windowMs).length
    if ((last !== undefined && now - last < this.#interval) || count >= this.#maxActions) {
      throw new DesktopCuaError('rate-limited')
    }
    return now
  }

  private async observe(target: DesktopCuaTarget, signal: AbortSignal, point?: Point): Promise<DesktopObservation> {
    const state = await this.#driver.observe(target, signal, point)
    if (signal.aborted) throw new DesktopCuaError('killed')
    if (state.secureDesktop) throw new DesktopCuaError('secure-desktop')
    checkTarget(state.window, this.#allow, state.window)
    if (!sameTarget(target, state.window) || !sameWindow(state.window, state.window)) throw new DesktopCuaError('target-denied')
    return state
  }

  private node(request: Request, observed: DesktopObservation): DriverNode | undefined {
    const ref = reference(request)
    if (ref !== undefined) {
      const latest = this.#latest
      const saved = latest?.state.refs.get(ref)
      if (latest === undefined || saved === undefined || !sameWindow(observed.window, latest.window)) {
        throw new DesktopCuaError('target-denied')
      }
      protectedNode(saved)
      const live = selectNode(observed.tree, 'id', saved.id)
      if (!sameControl(live, saved)) throw new DesktopCuaError('target-denied')
      if (request.target.automationId !== undefined && live.automationId !== request.target.automationId) {
        throw new DesktopCuaError('target-denied')
      }
      protectedNode(live)
      return live
    }
    if (request.target.automationId === undefined) return undefined
    if (request.target.automationId === '') throw new DesktopCuaError('target-denied')
    const live = selectNode(observed.tree, 'automationId', request.target.automationId)
    protectedNode(live)
    return live
  }

  private action(request: Request, state: DesktopObservation, element?: DriverNode): DriverAction | undefined {
    const command = request.command
    if (element !== undefined && isWrite(command) && element.isEnabled !== true) throw new DesktopCuaError('target-denied')
    const control = element === undefined ? {} : { element: {
      id: element.id, automationId: element.automationId, controlType: element.controlType,
      isPassword: element.isPassword, isEnabled: element.isEnabled,
    } }
    switch (command.kind) {
      case 'inspect': case 'screenshot': return undefined
      case 'click': {
        if ('x' in command && !validPoint(command)) throw new DesktopCuaError('target-denied')
        const bounds = element?.bounds
        const point = bounds ? {
          x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2),
        } : 'x' in command && element === undefined ? logicalToPhysical(command, state.displays) : undefined
        if (point === undefined) throw new DesktopCuaError('target-denied')
        const pixel = { x: Math.round(point.x), y: Math.round(point.y) }
        physicalToLogical(pixel, state.displays)
        if (!contains(state.window.windowBounds, pixel)) throw new DesktopCuaError('target-denied')
        return { kind: 'click', point: pixel, ...control }
      }
      case 'typeText':
        if (typeof command.text !== 'string' || command.text.length === 0 || command.text.length > 4_096 || command.text.includes('\0')) {
          throw new DesktopCuaError('target-denied')
        }
        return { kind: 'typeText', text: command.text, ...control }
      case 'pressKey':
        virtualKey(command.key)
        return { kind: 'pressKey', key: command.key, ...control }
    }
  }

  private async prepare(request: Request, signal: AbortSignal): Promise<{
    state: DesktopObservation; element: DriverNode | undefined; action: DriverAction | undefined
  }> {
    this.checkState(request.command, signal)
    checkTarget(request.target, this.#allow)
    const initial = await this.observe(request.target, signal)
    const element = this.node(request, initial)
    const action = this.action(request, initial, element)
    if (action === undefined) {
      if (request.command.kind === 'screenshot') this.checkScreenshot(initial)
      this.checkState(request.command, signal)
      return { state: initial, element, action }
    }
    const state = action.kind === 'click' ? await this.observe(request.target, signal, action.point) : initial
    if (!sameWindow(initial.window, state.window)) throw new DesktopCuaError('target-denied')
    checkAction(state, action)
    this.checkState(request.command, signal)
    this.approval(request)
    this.checkRate()
    return { state, element, action }
  }

  private checkScreenshot(state: DesktopObservation, snapshot = createSnapshot(state).snapshot): void {
    if (state.focused?.isPassword === true || snapshot.passwordCount > 0) throw new DesktopCuaError('password-control')
    if (snapshot.truncated || handle(state.foregroundHandle ?? '') !== handle(state.window.windowHandle)) {
      throw new DesktopCuaError('target-denied')
    }
  }

  private async summarize(state: DesktopObservation, signal: AbortSignal): Promise<AuditSummary> {
    const snapshot = createSnapshot(state).snapshot
    const { nodeCount, passwordCount, truncated } = snapshot
    const base = { nodeCount, passwordCount, truncated }
    try {
      this.checkScreenshot(state, snapshot)
      const image = await this.#driver.screenshot(state.window, signal)
      return Object.freeze({ ...base, screenshotSha256: createHash('sha256').update(image.pngBase64, 'base64').digest('hex') })
    } catch {
      return Object.freeze(base)
    }
  }

  private async run(request: Request, signal: AbortSignal): Promise<DesktopCuaResult> {
    const start = this.#now()
    let guard: DesktopCuaGuardDecision = ALLOW
    let outcome: DesktopCuaAuditEntry['outcome'] = 'rejected'
    let coordinate: Point | undefined
    let before: AuditSummary | undefined
    let after: AuditSummary | undefined
    try {
      let prepared = await this.prepare(request, signal)
      if (request.command.kind === 'inspect') {
        const state = createSnapshot(prepared.state, prepared.element)
        this.#latest = { state, window: { ...prepared.state.window } }
        outcome = 'completed'
        return { kind: 'inspect', snapshot: state.snapshot }
      }
      if (request.command.kind === 'screenshot') {
        const screenshot = await this.#driver.screenshot(prepared.state.window, signal)
        this.checkState(request.command, signal)
        outcome = 'completed'
        return { kind: 'screenshot', screenshot }
      }
      if (prepared.action === undefined) throw new DesktopCuaError('target-denied')
      const authorizedWindow = prepared.state.window
      before = await this.summarize(prepared.state, signal)
      prepared = await this.prepare(request, signal)
      const { action, state } = prepared
      if (action === undefined || !sameWindow(authorizedWindow, state.window)) throw new DesktopCuaError('target-denied')
      this.checkState(request.command, signal)
      const token = this.approval(request)
      this.#attempts.push(this.checkRate())
      if (token !== undefined) this.#approvals.delete(token)
      if (action.kind === 'click') coordinate = Object.freeze({ ...action.point })
      outcome = 'failed'
      if (this.#trace !== undefined) this.#dispatched++
      this.traceQueue('native-dispatch')
      await this.#driver.perform(state.window, action, signal)
      this.checkState(request.command, signal)
      try {
        const observed = await this.observe(request.target, signal)
        if (sameWindow(state.window, observed.window)) after = await this.summarize(observed, signal)
      } catch {
        // The action may legitimately close or replace the window.
      }
      this.checkState(request.command, signal)
      outcome = 'completed'
      return { kind: action.kind }
    } catch (error) {
      const failure = safeError(error, signal)
      guard = decision(failure)
      throw failure
    } finally {
      this.record(request, {
        decision: guard, outcome, elapsedMs: Math.max(0, this.#now() - start),
        ...(coordinate === undefined ? {} : { coordinate }),
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
      })
    }
  }

  private record(request: Request, entry: Omit<DesktopCuaAuditEntry, 'kind' | 'windowHandle' | 'textLength'>): void {
    this.#audit.push(Object.freeze({
      ...entry, kind: request.command.kind, windowHandle: handle(request.target.windowHandle),
      ...(request.command.kind === 'typeText' && typeof request.command.text === 'string' ? { textLength: request.command.text.length } : {}),
    }))
    if (this.#audit.length > 256) this.#audit.shift()
  }
}
