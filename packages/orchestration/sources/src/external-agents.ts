/**
 * Optional external CLI agent provider registry (`§5.1`, `§11.4`).
 *
 * Probes user-installed external CLI subagent providers behind a pluggable
 * {@link ExternalAgentProbe}. When a provider binary is missing or fails its probe, that
 * provider is marked `{ available: false, reason }` with an English diagnostic while local
 * workers continue unaffected.
 * @module @tzs/sources/external-agents
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ApiError } from '@tzs/contracts'
import type { HealthBoard } from '@tzs/core'
import { SourceCliError } from './github.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_PROBE_ARGS: readonly string[] = ['--version']
const DEFAULT_PROBE_TIMEOUT_MS = 10_000

/** Health check name prefix when reporting optional external agent status to `HealthBoard`. */
export const EXTERNAL_AGENT_HEALTH_PREFIX = 'external-agent-'

/** Specification of one optional external CLI agent provider (`§5.1`). */
export interface ExternalAgentProviderSpec {
  /** Stable provider identifier (for example `'codex'` or `'aider'`). */
  readonly id: string
  /** Human-readable provider display name. */
  readonly displayName: string
  /** Executable binary name or path to probe. */
  readonly binary: string
  /** Arguments passed when probing availability; defaults to `['--version']`. */
  readonly probeArgs?: readonly string[]
  /** Per-probe timeout in milliseconds; defaults to `10_000`. */
  readonly timeoutMs?: number
}

/** Raw result returned by a pluggable {@link ExternalAgentProbe}. */
export interface ExternalAgentProbeOutcome {
  /** Whether the external CLI provider is installed and usable. */
  readonly available: boolean
  /** Detected CLI version string when available. */
  readonly version?: string
  /** English diagnostic reason when unavailable (`Line 8`). */
  readonly reason?: string
}

/** Pluggable probe function inspecting one external CLI agent provider (`§5.1`, `§11.4`). */
export type ExternalAgentProbe = (
  spec: ExternalAgentProviderSpec,
) => Promise<ExternalAgentProbeOutcome>

/** Recorded availability snapshot for one registered external CLI agent provider. */
export interface ExternalAgentStatus {
  /** Stable provider identifier. */
  readonly id: string
  /** Human-readable provider display name. */
  readonly displayName: string
  /** Executable binary name or path. */
  readonly binary: string
  /** True only when the provider was probed and confirmed available. */
  readonly available: boolean
  /** Detected CLI version string, when available. */
  readonly version?: string
  /** English explanation when unavailable (`Line 8`). */
  readonly reason?: string
  /** Instant the provider was last probed, ISO 8601 UTC. */
  readonly checkedAt?: string
}

/** Configuration for {@link ExternalAgentRegistry}. */
export interface ExternalAgentRegistryOptions {
  /** Pluggable probe implementation; defaults to {@link probeExternalAgentBinary}. */
  readonly probe?: ExternalAgentProbe
  /** Initial external CLI agent providers to register. */
  readonly providers?: readonly ExternalAgentProviderSpec[]
  /** Optional health board updated per provider without blocking local workers. */
  readonly healthBoard?: HealthBoard
  /** Wall clock in epoch milliseconds; injected so tests can pin timestamps. */
  readonly now?: () => number
}

/**
 * Default {@link ExternalAgentProbe} spawning `spec.binary` via `execFile`.
 * @param spec - External CLI agent provider specification.
 * @returns Probe outcome with an English reason whenever the binary is missing or fails.
 */
export async function probeExternalAgentBinary(
  spec: ExternalAgentProviderSpec,
): Promise<ExternalAgentProbeOutcome> {
  const args = spec.probeArgs ?? DEFAULT_PROBE_ARGS
  const timeoutMs = spec.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  try {
    const { stdout } = await execFileAsync(spec.binary, [...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
    })
    const version = stdout.split(/\r?\n/u)[0]?.trim()
    return {
      available: true,
      ...(version !== undefined && version !== '' ? { version } : {}),
    }
  } catch (error: unknown) {
    return {
      available: false,
      reason: unavailableReasonFromError(spec, error),
    }
  }
}

/**
 * Registry and availability prober for optional external CLI agent providers (`§5.1`, `§11.4`).
 *
 * Missing or failing external providers are isolated as `{ available: false, reason }` and
 * never throw during probing, leaving local workers completely unaffected.
 */
export class ExternalAgentRegistry {
  private readonly probeFn: ExternalAgentProbe
  private readonly specs = new Map<string, ExternalAgentProviderSpec>()
  private readonly statuses = new Map<string, ExternalAgentStatus>()

  /**
   * @param options - Optional pluggable probe, initial providers, health board, and clock.
   */
  constructor(private readonly options: ExternalAgentRegistryOptions = {}) {
    this.probeFn = options.probe ?? probeExternalAgentBinary
    if (options.providers !== undefined) {
      for (const spec of options.providers) {
        this.register(spec)
      }
    }
  }

  /**
   * Register or update an external CLI agent provider specification.
   * @param spec - Provider definition.
   * @returns `this` for fluent registration.
   * @throws ApiError `invalid-params` when `id`, `displayName`, or `binary` is empty.
   */
  register(spec: ExternalAgentProviderSpec): this {
    const id = assertNonEmpty(spec.id, 'id', 'External agent provider id must not be empty')
    const displayName = assertNonEmpty(
      spec.displayName,
      'displayName',
      'External agent provider displayName must not be empty',
    )
    const binary = assertNonEmpty(
      spec.binary,
      'binary',
      'External agent provider binary must not be empty',
    )
    const normalized: ExternalAgentProviderSpec = {
      id,
      displayName,
      binary,
      ...(spec.probeArgs === undefined ? {} : { probeArgs: [...spec.probeArgs] }),
      ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    }
    this.specs.set(id, normalized)
    this.statuses.set(id, {
      id,
      displayName,
      binary,
      available: false,
      reason: `External agent provider "${id}" (${binary}) has not been probed yet`,
    })
    return this
  }

  /**
   * Remove a registered provider and its cached status.
   * @param id - Provider identifier.
   * @returns `true` if the provider existed and was removed.
   */
  unregister(id: string): boolean {
    const trimmed = id.trim()
    const removed = this.specs.delete(trimmed)
    this.statuses.delete(trimmed)
    if (removed) {
      this.options.healthBoard?.clear(`${EXTERNAL_AGENT_HEALTH_PREFIX}${trimmed}`)
    }
    return removed
  }

  /**
   * Probe one registered external CLI agent provider without throwing on CLI absence (`§11.4`).
   * @param id - Registered provider identifier.
   * @returns Updated availability snapshot for `id`.
   * @throws ApiError `not-found` when `id` is not registered.
   */
  async probe(id: string): Promise<ExternalAgentStatus> {
    const trimmed = id.trim()
    const spec = this.specs.get(trimmed)
    if (spec === undefined) {
      throw new ApiError('not-found', `External agent provider "${trimmed}" is not registered`, {
        providerId: trimmed,
      })
    }

    const checkedAt = this.iso()
    let status: ExternalAgentStatus
    try {
      const outcome = await this.probeFn(spec)
      if (outcome.available) {
        status = {
          id: spec.id,
          displayName: spec.displayName,
          binary: spec.binary,
          available: true,
          ...(outcome.version !== undefined && outcome.version.trim() !== ''
            ? { version: outcome.version.trim() }
            : {}),
          checkedAt,
        }
      } else {
        const reason =
          outcome.reason !== undefined && outcome.reason.trim() !== ''
            ? outcome.reason.trim()
            : `External agent provider "${spec.id}" (${spec.binary}) is unavailable`
        status = {
          id: spec.id,
          displayName: spec.displayName,
          binary: spec.binary,
          available: false,
          reason,
          checkedAt,
        }
      }
    } catch (error: unknown) {
      status = {
        id: spec.id,
        displayName: spec.displayName,
        binary: spec.binary,
        available: false,
        reason: unavailableReasonFromError(spec, error),
        checkedAt,
      }
    }

    this.statuses.set(spec.id, status)
    this.syncHealth(status)
    return status
  }

  /**
   * Probe all registered external CLI agent providers in registration order (`§5.1`, `§11.4`).
   *
   * Never throws when any or all providers are missing so local workers are unaffected.
   * @returns Updated availability snapshots for every registered provider.
   */
  async probeAll(): Promise<readonly ExternalAgentStatus[]> {
    const ids = [...this.specs.keys()]
    const results: ExternalAgentStatus[] = []
    for (const id of ids) {
      results.push(await this.probe(id))
    }
    return results
  }

  /**
   * Look up the latest recorded status for one provider.
   * @param id - Provider identifier.
   * @returns Recorded status snapshot, or `undefined` when not registered.
   */
  getStatus(id: string): ExternalAgentStatus | undefined {
    return this.statuses.get(id.trim())
  }

  /** Return all registered provider statuses in registration order. */
  listStatuses(): readonly ExternalAgentStatus[] {
    return [...this.statuses.values()]
  }

  /** Return only the external CLI agent providers currently marked available. */
  listAvailable(): readonly ExternalAgentStatus[] {
    return this.listStatuses().filter(status => status.available)
  }

  /**
   * Check whether a registered external CLI agent provider is currently marked available.
   * @param id - Provider identifier.
   * @returns `true` if registered and available, `false` otherwise.
   */
  isAvailable(id: string): boolean {
    return this.statuses.get(id.trim())?.available === true
  }

  private syncHealth(status: ExternalAgentStatus): void {
    const healthBoard = this.options.healthBoard
    if (healthBoard === undefined) return
    const checkName = `${EXTERNAL_AGENT_HEALTH_PREFIX}${status.id}`
    if (status.available) {
      healthBoard.report(checkName, 'ok', undefined, status.checkedAt)
    } else {
      healthBoard.report(
        checkName,
        'degraded',
        status.reason ?? `External agent provider "${status.id}" (${status.binary}) is unavailable`,
        status.checkedAt,
      )
    }
  }

  private iso(): string {
    return new Date(this.options.now?.() ?? Date.now()).toISOString()
  }
}

function assertNonEmpty(value: string, field: string, message: string): string {
  const trimmed = value.trim()
  if (trimmed === '') {
    throw new ApiError('invalid-params', message, { field })
  }
  return trimmed
}

function unavailableReasonFromError(spec: ExternalAgentProviderSpec, error: unknown): string {
  if (isMissingBinaryError(error)) {
    return `External agent provider "${spec.id}" (${spec.binary}) was not found in PATH`
  }
  const code = extractErrorCode(error)
  if (code !== undefined) {
    return `External agent provider "${spec.id}" (${spec.binary}) probe failed (${code})`
  }
  return `External agent provider "${spec.id}" (${spec.binary}) is unavailable`
}

function isMissingBinaryError(error: unknown): boolean {
  if (error instanceof SourceCliError && error.code === 'CLI_MISSING') return true
  return extractErrorCode(error) === 'ENOENT'
}

function extractErrorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && code.trim() !== '') return code.trim()
  }
  return undefined
}
