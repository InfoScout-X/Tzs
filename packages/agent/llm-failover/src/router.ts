// 复用形态: F5 | 来源: Orchestration-Engineering/adk-js-main/tests/e2e/routing/model_fallback_test.ts:26
import {
  V03_ERROR_CODES, type FailoverDecision, type ProviderCapabilityRequirements, type ProviderHealthState,
} from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { isContentChunk, ProviderError, type ByokProviderAdapter } from '@tzs/llm-providers'

type ProviderRequest = Parameters<ByokProviderAdapter['stream']>[0]
type ProviderChunk = ReturnType<ByokProviderAdapter['stream']> extends AsyncIterable<infer Chunk> ? Chunk : never
type RouteDecision = Extract<FailoverDecision, { readonly action: 'keep' | 'switch' }>

export interface ProviderRoute {
  readonly providerId: string
  readonly modelId: string
}

export interface FailoverCandidate {
  readonly adapter: ByokProviderAdapter
  readonly modelId: string
}

/** Highest priority first. A per-request selection can override the first attempt. */
export type FailoverChain = readonly FailoverCandidate[]

export interface ByokFailoverOptions {
  readonly chain: FailoverChain
  readonly autoFailoverEnabled?: boolean
  readonly now?: () => number
  /** Route ownership can change while an earlier attempt is awaiting the provider. */
  readonly isActive?: (adapter: ByokProviderAdapter) => boolean
}

export interface FailoverStreamOptions {
  readonly selected?: ProviderRoute
  readonly requirements?: ProviderCapabilityRequirements
  readonly signal?: AbortSignal
  readonly onDecision?: (decision: RouteDecision) => void
}

export class ProviderRoutingError extends TzsError {
  readonly manualCandidates: readonly Readonly<ProviderRoute>[]
  readonly failure?: ProviderError['failure']

  constructor(code: string, message: string, candidates: readonly ProviderRoute[] = [], cause?: ProviderError) {
    super(message, code, cause === undefined ? undefined : { cause })
    this.manualCandidates = Object.freeze(candidates.map(candidate => Object.freeze({ ...candidate })))
    if (cause?.code === code) this.failure = cause.failure
  }
}

const cooldownSteps = [15_000, 60_000, 300_000] as const
const maxTimestamp = 8_640_000_000_000_000

interface Candidate {
  readonly route: Readonly<ProviderRoute>
  readonly adapter: ByokProviderAdapter
  health: Readonly<ProviderHealthState>
  probing: boolean
}

function healthy(route: ProviderRoute): Readonly<ProviderHealthState> {
  return Object.freeze({ ...route, status: 'healthy', consecutiveFailures: 0 })
}

function sameRoute(route: ProviderRoute, other: ProviderRoute): boolean {
  return route.providerId === other.providerId && route.modelId === other.modelId
}

function compatible(candidate: Candidate, requirements: ProviderCapabilityRequirements): boolean {
  const model = candidate.adapter.resolveModel(candidate.route.modelId)
  const context = model === undefined ? 0 : Math.min(model.contextWindow, model.realServingCeiling ?? Infinity)
  return (!requirements.requiresTools || model?.tools === true)
    && (!requirements.requiresVision || model?.vision === true)
    && context >= (requirements.minContextWindow ?? 0)
}

function requestRequirements(request: ProviderRequest, requirements?: ProviderCapabilityRequirements): ProviderCapabilityRequirements {
  return {
    ...requirements,
    requiresTools: Boolean(requirements?.requiresTools || (request.toolChoice !== 'none' && request.tools?.length)),
    requiresVision: Boolean(requirements?.requiresVision || request.messages.some(message =>
      typeof message.content !== 'string' && message.content.some(part => part.type === 'image'))),
  }
}

function retryable(error: ProviderError): boolean {
  return (error.status === 429 || (error.status !== undefined && error.status >= 500))
    || ['EMPTY_RESPONSE', 'TIMEOUT', 'RATE_LIMIT', 'SERVER', 'TRANSPORT', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'QUOTA'].includes(error.code)
}

export class ByokFailoverRouter {
  autoFailoverEnabled: boolean
  readonly #chain: readonly Candidate[]
  readonly #now: () => number
  readonly #isActive: (adapter: ByokProviderAdapter) => boolean

  constructor(options: ByokFailoverOptions) {
    this.autoFailoverEnabled = options.autoFailoverEnabled ?? false
    this.#now = options.now ?? Date.now
    this.#isActive = options.isActive ?? (() => true)
    const chain: Candidate[] = []
    for (const { adapter, modelId } of options.chain) {
      const route = Object.freeze({ providerId: adapter.id, modelId })
      if (!chain.some(candidate => sameRoute(candidate.route, route))) {
        chain.push({ route, adapter, health: healthy(route), probing: false })
      }
    }
    this.#chain = chain
  }

  getHealthSnapshot(): readonly Readonly<ProviderHealthState>[] {
    return Object.freeze(this.#chain.map(candidate => candidate.health))
  }

  private order(selected?: ProviderRoute): { primary: Candidate | undefined; ordered: readonly Candidate[] } {
    if (selected === undefined) return { primary: this.#chain[0], ordered: this.#chain }
    const primary = this.#chain.find(candidate => sameRoute(candidate.route, selected))
    if (primary === undefined) {
      throw new ProviderRoutingError(V03_ERROR_CODES.E20, 'Selected provider and model are not configured')
    }
    return { primary, ordered: [primary, ...this.#chain.filter(candidate => candidate !== primary)] }
  }

  private available(candidate: Candidate): boolean {
    if (!this.#isActive(candidate.adapter)) return false
    return candidate.health.status === 'healthy'
      || (candidate.health.status === 'cooldown' && !candidate.probing
        && Date.parse(candidate.health.cooldownUntil ?? '') <= this.#now())
  }

  private manualCandidates(candidate: Candidate, requirements: ProviderCapabilityRequirements): readonly ProviderRoute[] {
    return this.#chain
      .filter(other => other !== candidate && this.#isActive(other.adapter)
        && other.health.status === 'healthy' && compatible(other, requirements))
      .map(other => other.route)
  }

  private updateFailure(candidate: Candidate, error: ProviderError): void {
    const consecutiveFailures = candidate.health.consecutiveFailures + 1
    if (error.code === 'AUTH') {
      candidate.health = Object.freeze({ ...candidate.route, status: 'disabled', consecutiveFailures })
      return
    }
    if (!retryable(error) || candidate.health.status === 'disabled') return
    const now = this.#now()
    const backoff = cooldownSteps[Math.min(consecutiveFailures - 1, cooldownSteps.length - 1)] ?? cooldownSteps[0]
    const limited = error.status === 429 || error.code === 'RATE_LIMIT' || error.code === 'QUOTA'
    const expires = limited && error.limitedUntil !== undefined ? Date.parse(error.limitedUntil)
      : now + (limited ? error.retryAfterMs ?? backoff : backoff)
    const until = Math.min(maxTimestamp, Math.max(now, expires, Date.parse(candidate.health.cooldownUntil ?? '') || now))
    candidate.health = Object.freeze({
      ...candidate.route, status: 'cooldown', consecutiveFailures, cooldownUntil: new Date(until).toISOString(),
    })
  }

  /** Preflight candidate selection. A stream acquires the half-open probe when it starts. */
  select(requirements: ProviderCapabilityRequirements = {}, selected?: ProviderRoute): RouteDecision {
    const { primary, ordered } = this.order(selected)
    const compatibleRoutes = this.checkCapabilities(this.autoFailoverEnabled ? ordered : ordered.slice(0, 1), requirements)
    const candidate = compatibleRoutes.find(route => this.available(route))
    if (candidate === undefined) throw this.exhausted(primary, requirements)
    return this.decision(candidate, primary)
  }

  private decision(candidate: Candidate, primary: Candidate | undefined): RouteDecision {
    return { action: candidate === primary ? 'keep' : 'switch', ...candidate.route }
  }

  private checkCapabilities(ordered: readonly Candidate[], requirements: ProviderCapabilityRequirements): readonly Candidate[] {
    const matching = ordered.filter(candidate => compatible(candidate, requirements))
    if (ordered.length > 0 && matching.length === 0) {
      throw new ProviderRoutingError(V03_ERROR_CODES.E21, 'Configured models do not meet request capability requirements')
    }
    return matching
  }

  private exhausted(primary: Candidate | undefined, requirements: ProviderCapabilityRequirements, cause?: ProviderError): ProviderRoutingError {
    return new ProviderRoutingError(V03_ERROR_CODES.E20, 'No compatible provider is available',
      primary !== undefined && !this.autoFailoverEnabled ? this.manualCandidates(primary, requirements) : [], cause)
  }

  async *stream(request: ProviderRequest, options: FailoverStreamOptions = {}): AsyncGenerator<ProviderChunk, RouteDecision> {
    const requirements = requestRequirements(request, options.requirements)
    const { primary, ordered } = this.order(options.selected)
    this.checkCapabilities(this.autoFailoverEnabled ? ordered : ordered.slice(0, 1), requirements)
    let lastFailure: ProviderError | undefined
    const attempted = new Set<Candidate>()
    for (const candidate of ordered) {
      if (!this.autoFailoverEnabled && candidate !== primary) break
      if (options.signal?.aborted) throw ProviderError.normalize(undefined, 'ABORTED')
      if (!compatible(candidate, requirements) || !this.available(candidate)) continue

      const decision = this.decision(candidate, primary)
      options.onDecision?.(decision)
      // The callback can re-enter the router or change the switch.
      if (!this.autoFailoverEnabled && candidate !== primary) break
      if (!this.available(candidate) || !compatible(candidate, requirements)) continue

      const previousHealth = candidate.health
      const probe = previousHealth.status === 'cooldown'
      attempted.add(candidate)
      if (probe) candidate.probing = true
      let emitted = false
      const pending: ProviderChunk[] = []
      try {
        for await (const chunk of candidate.adapter.stream({ ...request, model: candidate.route.modelId }, options.signal)) {
          if (chunk.type === 'error') throw ProviderError.normalize(chunk.error)
          if (chunk.type === 'finish' && chunk.finishReason === 'error') throw ProviderError.normalize(undefined, 'SERVER')
          if (chunk.type === 'finish' && chunk.finishReason === 'cancelled') throw ProviderError.normalize(undefined, 'ABORTED')
          if (!emitted) {
            if (!isContentChunk(chunk)) {
              pending.push(chunk)
              continue
            }
            for (const event of pending) yield event
            emitted = true
          }
          yield chunk
        }
        if (!emitted) throw ProviderError.normalize(undefined, 'EMPTY_RESPONSE')
        if (candidate.health === previousHealth) candidate.health = healthy(candidate.route)
        return decision
      } catch (error) {
        const failure = ProviderError.normalize(error, options.signal?.aborted ? 'ABORTED' : undefined)
        if (failure.code === 'ABORTED') throw failure
        this.updateFailure(candidate, failure)
        if (emitted || !this.autoFailoverEnabled || !retryable(failure) || failure.code === 'AUTH') {
          throw new ProviderRoutingError(failure.code, failure.message, this.manualCandidates(candidate, requirements), failure)
        }
        lastFailure = failure
      } finally {
        if (probe) candidate.probing = false
      }
    }
    const remaining = ordered.filter(candidate => !attempted.has(candidate))
    if (this.autoFailoverEnabled && lastFailure !== undefined
      && remaining.length > 0 && remaining.every(candidate => !compatible(candidate, requirements))) {
      throw new ProviderRoutingError(V03_ERROR_CODES.E21, 'Remaining models do not meet request capability requirements', [], lastFailure)
    }
    throw this.exhausted(primary, requirements, lastFailure)
  }
}
