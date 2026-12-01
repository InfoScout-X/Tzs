/**
 * Lane F — Virtual combo models and 5-strategy combo routing (`fallback`,
 * `round-robin` with `stickyLimit` cache affinity, `smart`, `usage`, `pace`).
 *
 * A combo advertises the strict *intersection* of its members' capacities so
 * no fallback step can ever receive an image or context length it cannot honor.
 *
 * @module @tzs/llm-our-free-model/combos
 */

import { createHash } from 'node:crypto'
import type {
  CanonicalEffort,
  ModelCachingSpec,
  ModelDescriptor,
  ModelPricingSpec,
  ModelQuirksSpec,
  ModelReasoningSpec,
} from '@tzs/llm'

/** Lane/channel identifier assigned to all virtual combo models. */
export const COMBO_CHANNEL = 'combo'

/** Virtual model ID prefix reserved for combos. */
export const COMBO_PREFIX = 'combo:'

/** All supported combo member-selection strategies. */
export const COMBO_STRATEGIES = [
  'fallback',
  'round-robin',
  'smart',
  'usage',
  'pace',
] as const

/** One of the five supported combo routing strategies. */
export type ComboStrategy = (typeof COMBO_STRATEGIES)[number]

/** User-configured combo definition before catalog resolution. */
export interface ComboDefinition {
  /** Stable combo model ID prefixed with `combo:`. */
  readonly id: string
  /** Human-readable display name. */
  readonly name: string
  /** Ordered list of member model IDs (may include nested combo IDs). */
  readonly models: readonly string[]
  /** Strategy used to order member candidates per turn. */
  readonly strategy: ComboStrategy
  /** Number of consecutive turns to stick to one candidate in `round-robin` mode. */
  readonly stickyLimit: number
  /** Whether this combo is active and exposed in the catalog. */
  readonly enabled: boolean
  /** Optional provider ID owning this combo (defaults to `'our-free-model'`). */
  readonly provider?: string
}

/** Resolved virtual {@link ModelDescriptor} for a combo chain. */
export interface ComboModelDescriptor extends ModelDescriptor {
  readonly lane: 'combo'
  /** Ordered list of resolved member model IDs. */
  readonly comboMembers: readonly string[]
  /** Routing strategy applied to this combo. */
  readonly strategy: ComboStrategy
  /** Sticky turn count for `round-robin` cache affinity. */
  readonly stickyLimit: number
  /** Distinct lanes represented among the combo's members. */
  readonly memberLanes: readonly string[]
}

/** One quota window reading used by `smart` and `pace` strategies. */
export interface ComboQuotaWindow {
  /** Window category (e.g. `'daily'`, `'weekly'`). */
  readonly kind?: string
  /** Window duration in seconds (604800 marks a weekly window). */
  readonly windowSeconds?: number
  /** Remaining quota percentage in `[0, 100]`. */
  readonly remainingPercent: number
  /** ISO-8601 UTC timestamp when this quota window resets. */
  readonly resetsAt?: string
}

/** Per-model quota snapshot consumed by {@link ComboRouter.resolveCandidates}. */
export interface ComboQuotaReading {
  /** Freshness status (`'ok'` or `'available'` are treated as valid). */
  readonly status: string
  /** ISO-8601 UTC timestamp when the reading was recorded. */
  readonly checkedAt: string
  /** Active quota windows for the candidate model. */
  readonly windows?: readonly ComboQuotaWindow[]
}

/** Options accepted by {@link ComboRouter.resolveCandidates}. */
export interface ComboResolveOptions {
  /** Compute candidate order without advancing `round-robin` cursors. */
  readonly peek?: boolean
  /** Current epoch time in milliseconds (for deterministic testing). */
  readonly now?: number
  /** Per-model quota readings keyed by model ID (used by `smart` / `usage` / `pace`). */
  readonly quota?: Readonly<Record<string, ComboQuotaReading | undefined>>
  /** Per-model call counts keyed by model ID (used by `usage`). */
  readonly usage?: Readonly<Record<string, number | undefined>>
}

const QUOTA_MAX_AGE_MS = 15 * 60_000
const QUOTA_FUTURE_SKEW_MS = 60_000
const WEEKLY_WINDOW_SECONDS = 604_800
const MS_PER_HOUR = 3_600_000

/**
 * Type guard checking whether a {@link ModelDescriptor} is a virtual combo.
 *
 * @param entry - Candidate model descriptor.
 * @returns `true` when the descriptor is a {@link ComboModelDescriptor}.
 */
export function isComboModel(entry: ModelDescriptor | undefined): entry is ComboModelDescriptor {
  return (
    entry !== undefined
    && entry.lane === COMBO_CHANNEL
    && 'comboMembers' in entry
    && Array.isArray((entry as ComboModelDescriptor).comboMembers)
  )
}

/**
 * Convert a human-readable combo name into a stable `combo:` identifier.
 * Non-ASCII names include a deterministic SHA-256 suffix so IDs remain URL-safe.
 *
 * @param name - Raw combo display name.
 * @returns Normalized `combo:<slug>` identifier, or empty string if blank.
 */
export function comboId(name: string): string {
  const normalized = name.trim().toLowerCase()
  if (normalized === '') {
    return ''
  }
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const isPureAscii = !/[^\x20-\x7e]/.test(normalized)
  const identity = slug !== '' && isPureAscii
    ? slug
    : `${slug || 'u'}-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`
  return `${COMBO_PREFIX}${identity}`
}

function isComboStrategy(value: unknown): value is ComboStrategy {
  return typeof value === 'string' && (COMBO_STRATEGIES as readonly string[]).includes(value)
}

/**
 * Validate and normalize untrusted combo definitions loaded from storage.
 * Drops entries without valid IDs or members and coerces unknown strategies
 * back to `'fallback'`.
 *
 * @param raw - Untrusted array of raw combo configuration rows.
 * @returns Sanitized list of {@link ComboDefinition} objects.
 */
export function normalizeCombos(raw: unknown): readonly ComboDefinition[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const seen = new Set<string>()
  const out: ComboDefinition[] = []
  for (const row of raw) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      continue
    }
    const rec = row as Record<string, unknown>
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : ''
    const rawName = typeof rec.name === 'string' ? rec.name.trim() : ''
    const id = rawId.startsWith(COMBO_PREFIX) && rawId.length > COMBO_PREFIX.length
      ? rawId
      : comboId(rawName !== '' ? rawName : rawId)
    if (id === '' || seen.has(id)) {
      continue
    }
    const rawModels = Array.isArray(rec.models) ? rec.models : []
    const modelSet = new Set<string>()
    for (const item of rawModels) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed !== '' && trimmed !== id) {
        modelSet.add(trimmed)
      }
    }
    const models = [...modelSet]
    if (models.length === 0) {
      continue
    }
    seen.add(id)
    const rawSticky = Number(rec.stickyLimit)
    const stickyLimit = Number.isFinite(rawSticky) && rawSticky > 0 ? Math.trunc(rawSticky) : 1
    const provider = typeof rec.provider === 'string' && rec.provider.trim() !== ''
      ? rec.provider.trim()
      : undefined
    out.push({
      id,
      name: rawName !== '' ? rawName : id.slice(COMBO_PREFIX.length),
      models,
      strategy: isComboStrategy(rec.strategy) ? rec.strategy : 'fallback',
      stickyLimit,
      enabled: rec.enabled !== false,
      ...(provider === undefined ? {} : { provider }),
    })
  }
  return out
}

function intersectEfforts(members: readonly ModelDescriptor[], canDisable: boolean): readonly CanonicalEffort[] {
  const reasoningMembers = members.filter(m => m.reasoning.supported)
  if (reasoningMembers.length === 0) {
    return []
  }
  const first = reasoningMembers[0]
  if (first === undefined) {
    return []
  }
  let shared = [...first.reasoning.efforts]
  for (let i = 1; i < reasoningMembers.length; i += 1) {
    const candidate = reasoningMembers[i]
    if (candidate === undefined) continue
    const set = new Set(candidate.reasoning.efforts)
    shared = shared.filter(effort => set.has(effort))
  }
  const filtered = canDisable ? shared : shared.filter(effort => effort !== 'off')
  if (filtered.length > 0) {
    return filtered
  }
  return canDisable ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high']
}

/**
 * Construct a virtual {@link ComboModelDescriptor} from a combo definition and
 * its resolved member descriptors using strict capability intersection:
 * - `contextWindow`: `Math.min(...)` across all members
 * - `maxOutputTokens`: `Math.min(...)` across all members
 * - `vision`: `members.every(m => m.vision)`
 * - `reasoning.supported`: `members.some(m => m.reasoning.supported)`
 * - `reasoning.canDisable`: `members.every(m => m.reasoning.canDisable)`
 * - `wireOverheadTokens`: `Math.max(...)` across all members
 *
 * @param combo - Combo definition metadata.
 * @param memberModels - Non-empty list of resolved member descriptors.
 * @returns Virtual combo model descriptor.
 * @throws {RangeError} When `memberModels` is empty.
 */
export function buildComboModel(
  combo: Pick<ComboDefinition, 'id' | 'name' | 'strategy' | 'stickyLimit' | 'provider'>,
  memberModels: readonly ModelDescriptor[],
): ComboModelDescriptor {
  if (memberModels.length === 0) {
    throw new RangeError(`Combo "${combo.id}" requires at least one resolved member model`)
  }

  const contextWindow = Math.min(...memberModels.map(m => m.contextWindow))
  const effectiveCeilings = memberModels.map(m => Math.min(m.contextWindow, m.realServingCeiling ?? m.contextWindow))
  const minEffectiveCeiling = Math.min(...effectiveCeilings)
  const maxOutputTokens = Math.min(...memberModels.map(m => m.maxOutputTokens))
  const vision = memberModels.every(m => m.vision)
  const reasoningSupported = memberModels.some(m => m.reasoning.supported)
  const canDisable = memberModels.every(m => m.reasoning.canDisable)
  const efforts = intersectEfforts(memberModels, canDisable)
  const firstReasoningMember = memberModels.find(m => m.reasoning.supported)
  const defaultEffort: CanonicalEffort = !reasoningSupported
    ? 'off'
    : efforts.includes('high')
      ? 'high'
      : efforts.find(e => e !== 'off') ?? 'low'

  const reasoning: ModelReasoningSpec = {
    supported: reasoningSupported,
    canDisable,
    efforts,
    defaultEffort,
    dialect: reasoningSupported ? (firstReasoningMember?.reasoning.dialect ?? 'reasoning_effort') : 'none',
    alwaysThinkingFactor: reasoningSupported && !canDisable ? 2 : 1,
  }

  const systemCaps = memberModels
    .map(m => m.caching.maxSystemBlocks)
    .filter((n): n is number => n !== undefined)
  const cacheBreakpoints = memberModels
    .map(m => m.caching.cacheBreakpoints)
    .filter((n): n is number => n !== undefined)
  const allCacheable = memberModels.every(m => m.caching.mode !== 'none')
  const firstMember = memberModels[0]!
  const caching: ModelCachingSpec = {
    mode: allCacheable ? firstMember.caching.mode : 'none',
    accounting: memberModels.every(m => m.caching.accounting === 'disjoint') ? 'disjoint' : 'inclusive',
    perAccountIsolated: memberModels.some(m => m.caching.perAccountIsolated),
    ...(systemCaps.length > 0 ? { maxSystemBlocks: Math.min(...systemCaps) } : {}),
    ...(cacheBreakpoints.length > 0 ? { cacheBreakpoints: Math.min(...cacheBreakpoints) } : {}),
    ...(memberModels.some(m => m.caching.unstableCache === true) ? { unstableCache: true } : {}),
  }

  const allFree = memberModels.every(m => m.pricing.kind === 'free')
  const pricing: ModelPricingSpec = allFree
    ? { kind: 'free', inputPerTokenUsd: 0, outputPerTokenUsd: 0 }
    : { kind: 'metered', inputPerTokenUsd: null, outputPerTokenUsd: null }

  const nonMaxCaps = memberModels
    .map(m => m.quirks.maxNonMaxOutputTokens)
    .filter((n): n is number => n !== undefined)
  const throttles = memberModels
    .map(m => m.quirks.singleRequestThrottleTokens)
    .filter((n): n is number => n !== undefined)

  const quirks: ModelQuirksSpec = {
    disallowDeveloperRole: memberModels.some(m => m.quirks.disallowDeveloperRole),
    requireSystemHead: memberModels.some(m => m.quirks.requireSystemHead),
    disallowToolChoiceNone: memberModels.some(m => m.quirks.disallowToolChoiceNone),
    ...(nonMaxCaps.length > 0 ? { maxNonMaxOutputTokens: Math.min(...nonMaxCaps) } : {}),
    ...(throttles.length > 0 ? { singleRequestThrottleTokens: Math.min(...throttles) } : {}),
    ...(memberModels.some(m => m.quirks.sanitizeInflatedUsage === true) ? { sanitizeInflatedUsage: true } : {}),
    dsmlRecovery: memberModels.some(m => m.quirks.dsmlRecovery),
    requiresStreamIncludeUsage: memberModels.some(m => m.quirks.requiresStreamIncludeUsage),
    ...(memberModels.every(m => m.quirks.rtkDefaultOn === true) ? { rtkDefaultOn: true } : {}),
  }

  const memberLanes = [...new Set(
    memberModels.flatMap(m => (isComboModel(m) ? m.memberLanes : [m.lane ?? m.provider])),
  )]
  const wireOverheadTokens = Math.max(...memberModels.map(m => m.wireOverheadTokens))
  const stickyLimit = Number.isFinite(combo.stickyLimit) && combo.stickyLimit > 0
    ? Math.trunc(combo.stickyLimit)
    : 1

  return {
    id: combo.id,
    provider: combo.provider ?? 'our-free-model',
    lane: COMBO_CHANNEL,
    displayName: combo.name,
    wire: 'openai-chat',
    contextWindow,
    ...(minEffectiveCeiling < contextWindow ? { realServingCeiling: minEffectiveCeiling } : {}),
    maxOutputTokens,
    vision,
    isFree: allFree,
    regionSensitive: false,
    wireOverheadTokens,
    reasoning,
    caching,
    pricing,
    quirks,
    comboMembers: memberModels.map(m => m.id),
    strategy: combo.strategy,
    stickyLimit,
    memberLanes,
  }
}

/**
 * Resolve all enabled combos against the active real-model catalog, dropping
 * missing members and rejecting cyclic combo definitions.
 *
 * @param combos - Normalized combo definitions.
 * @param catalog - Available real (non-combo) model descriptors.
 * @returns Built virtual {@link ComboModelDescriptor} rows.
 */
export function buildComboCatalog(
  combos: readonly ComboDefinition[],
  catalog: readonly ModelDescriptor[],
): readonly ComboModelDescriptor[] {
  const realById = new Map<string, ModelDescriptor>()
  for (const model of catalog) {
    if (!isComboModel(model)) {
      realById.set(model.id, model)
    }
  }
  const definitions = new Map(combos.map(combo => [combo.id, combo]))
  const visits = new Map<string, 1 | 2>()
  const cyclic = new Set<string>()

  const hasCycle = (id: string): boolean => {
    const state = visits.get(id)
    if (state === 1) return true
    if (state === 2) return cyclic.has(id)
    const def = definitions.get(id)
    if (def === undefined || !def.enabled) return false
    visits.set(id, 1)
    const found = def.models
      .filter(memberId => definitions.has(memberId))
      .some(memberId => hasCycle(memberId))
    visits.set(id, 2)
    if (found) cyclic.add(id)
    return found
  }

  for (const combo of combos) {
    hasCycle(combo.id)
  }

  const built = new Map<string, ComboModelDescriptor>()
  const resolveCombo = (combo: ComboDefinition, path: ReadonlySet<string>): ComboModelDescriptor | undefined => {
    const cached = built.get(combo.id)
    if (cached !== undefined) return cached
    if (!combo.enabled || cyclic.has(combo.id) || path.has(combo.id)) return undefined

    const branch = new Set([...path, combo.id])
    const members: ModelDescriptor[] = []
    for (const memberId of combo.models) {
      const real = realById.get(memberId)
      if (real !== undefined) {
        members.push(real)
        continue
      }
      const nested = definitions.get(memberId)
      if (nested === undefined || branch.has(memberId)) {
        continue
      }
      const child = resolveCombo(nested, branch)
      if (child !== undefined) {
        members.push(child)
      }
    }
    if (members.length === 0) return undefined
    const descriptor = buildComboModel(combo, members)
    built.set(combo.id, descriptor)
    return descriptor
  }

  const out: ComboModelDescriptor[] = []
  for (const combo of combos) {
    const resolved = resolveCombo(combo, new Set())
    if (resolved !== undefined) {
      out.push(resolved)
    }
  }
  return out
}

interface RotationCursor {
  readonly index: number
  readonly used: number
}

interface ScoredCandidate {
  readonly model: ModelDescriptor
  readonly index: number
  readonly exhausted: boolean
  readonly known: boolean
  readonly resetAtMs: number
  readonly pace: number | null
  readonly usage: number | null
}

/**
 * Stateful combo member router implementing all 5 routing strategies:
 * - `'fallback'`: fixed priority order.
 * - `'round-robin'`: sticky rotation cursor advancing every `stickyLimit` turns for prompt-cache affinity.
 * - `'smart'`: soonest non-exhausted quota reset first.
 * - `'usage'`: least-called non-exhausted member first.
 * - `'pace'`: highest weekly remaining%/hour burn allowance first.
 */
export class ComboRouter {
  private readonly rotation = new Map<string, RotationCursor>()

  /**
   * Resolve a combo model into an ordered list of concrete candidate models
   * for one turn.
   *
   * @param combo - Target virtual combo descriptor.
   * @param catalog - Full model catalog (concrete models plus any nested combos).
   * @param options - Strategy telemetry (`quota`, `usage`, `now`) and `peek` flag.
   * @returns Ordered concrete candidate descriptors for failover execution.
   */
  resolveCandidates(
    combo: ComboModelDescriptor,
    catalog: readonly ModelDescriptor[],
    options: ComboResolveOptions = {},
  ): readonly ModelDescriptor[] {
    const byId = new Map<string, ModelDescriptor>()
    for (const model of catalog) {
      byId.set(model.id, model)
    }
    const members = this.flattenMembers(combo, byId, options, new Set())
    if (members.length <= 1) {
      return members
    }

    if (combo.strategy === 'smart' || combo.strategy === 'usage' || combo.strategy === 'pace') {
      return this.rankByTelemetry(combo.strategy, members, options)
    }

    if (combo.strategy === 'round-robin') {
      const limit = Number.isFinite(combo.stickyLimit) && combo.stickyLimit > 0
        ? Math.trunc(combo.stickyLimit)
        : 1
      const cursor = this.rotation.get(combo.id) ?? { index: 0, used: 0 }
      const index = Math.min(Math.max(cursor.index, 0), members.length - 1)
      const ordered = [...members.slice(index), ...members.slice(0, index)]
      if (options.peek !== true) {
        const nextUsed = cursor.used + 1
        this.rotation.set(
          combo.id,
          nextUsed >= limit
            ? { index: (index + 1) % members.length, used: 0 }
            : { index, used: nextUsed },
        )
      }
      return ordered
    }

    // Default: 'fallback'
    return members
  }

  /**
   * Remove stale `round-robin` cursors for combos that no longer exist.
   *
   * @param liveComboIds - Set or iterable of currently active combo IDs.
   */
  prune(liveComboIds: Iterable<string>): void {
    const live = new Set(liveComboIds)
    for (const key of this.rotation.keys()) {
      if (!live.has(key)) {
        this.rotation.delete(key)
      }
    }
  }

  /** Clear all in-memory rotation cursors. */
  reset(): void {
    this.rotation.clear()
  }

  private flattenMembers(
    combo: ComboModelDescriptor,
    byId: ReadonlyMap<string, ModelDescriptor>,
    options: ComboResolveOptions,
    visited: Set<string>,
  ): ModelDescriptor[] {
    if (visited.has(combo.id)) {
      return []
    }
    visited.add(combo.id)
    const seen = new Set<string>()
    const members: ModelDescriptor[] = []
    for (const memberId of combo.comboMembers) {
      const found = byId.get(memberId)
      if (found === undefined) continue
      const expanded = isComboModel(found)
        ? this.flattenMembers(found, byId, options, new Set(visited))
        : [found]
      for (const candidate of expanded) {
        if (!seen.has(candidate.id)) {
          seen.add(candidate.id)
          members.push(candidate)
        }
      }
    }
    return members
  }

  private rankByTelemetry(
    strategy: 'smart' | 'usage' | 'pace',
    members: readonly ModelDescriptor[],
    options: ComboResolveOptions,
  ): readonly ModelDescriptor[] {
    const now = options.now !== undefined && Number.isFinite(options.now)
      ? options.now
      : Date.now()

    const readFreshWindows = (modelId: string): readonly ComboQuotaWindow[] => {
      const reading = options.quota?.[modelId]
      if (reading === undefined) return []
      if (reading.status !== 'ok' && reading.status !== 'available') return []
      const checkedAtMs = Date.parse(reading.checkedAt)
      if (
        !Number.isFinite(checkedAtMs)
        || now - checkedAtMs > QUOTA_MAX_AGE_MS
        || checkedAtMs > now + QUOTA_FUTURE_SKEW_MS
      ) {
        return []
      }
      return (reading.windows ?? []).filter((win) => {
        if (!Number.isFinite(win.remainingPercent) || win.remainingPercent < 0 || win.remainingPercent > 100) {
          return false
        }
        const resetMs = win.resetsAt === undefined ? Number.NaN : Date.parse(win.resetsAt)
        return !Number.isFinite(resetMs) || resetMs > now
      })
    }

    const scored: ScoredCandidate[] = members.map((model, index) => {
      const windows = readFreshWindows(model.id)
      const exhausted = windows.some(w => w.remainingPercent <= 0)
      const activeResets = windows
        .filter(w => w.remainingPercent > 0)
        .map(w => (w.resetsAt === undefined ? Number.NaN : Date.parse(w.resetsAt)))
        .filter(Number.isFinite)
      const resetAtMs = activeResets.length > 0 ? Math.min(...activeResets) : Number.POSITIVE_INFINITY

      const weekly = windows.find(
        w => w.kind === 'weekly' || w.windowSeconds === WEEKLY_WINDOW_SECONDS,
      )
      const weeklyResetMs = weekly?.resetsAt === undefined ? Number.NaN : Date.parse(weekly.resetsAt)
      const hoursUntilReset = Number.isFinite(weeklyResetMs) ? (weeklyResetMs - now) / MS_PER_HOUR : Number.NaN
      const pace = weekly !== undefined && Number.isFinite(hoursUntilReset) && hoursUntilReset > 0
        ? weekly.remainingPercent / Math.max(hoursUntilReset, 1 / 60)
        : null

      const rawUsage = options.usage?.[model.id]
      const usage = typeof rawUsage === 'number' && Number.isFinite(rawUsage) && rawUsage >= 0
        ? rawUsage
        : null

      return {
        model,
        index,
        exhausted,
        known: windows.length > 0,
        resetAtMs,
        pace,
        usage,
      }
    })

    scored.sort((left, right) => {
      if (left.exhausted !== right.exhausted) {
        return left.exhausted ? 1 : -1
      }
      if (strategy === 'usage') {
        if ((left.usage !== null) !== (right.usage !== null)) {
          return left.usage !== null ? -1 : 1
        }
        if (left.usage !== null && right.usage !== null && left.usage !== right.usage) {
          return left.usage - right.usage
        }
      } else if (strategy === 'pace') {
        if ((left.pace !== null) !== (right.pace !== null)) {
          return left.pace !== null ? -1 : 1
        }
        if (left.pace !== null && right.pace !== null && left.pace !== right.pace) {
          return right.pace - left.pace
        }
      } else {
        if (left.known !== right.known) {
          return left.known ? -1 : 1
        }
        if (left.resetAtMs !== right.resetAtMs) {
          return left.resetAtMs - right.resetAtMs
        }
      }
      return left.index - right.index
    })

    return scored.filter(entry => !entry.exhausted).map(entry => entry.model)
  }
}
