/**
 * Compatibility preflight evaluation (`§7.1`, `§8.10`, `07 §3`).
 *
 * Classifies candidate plugins into `native`, `adapted`, or `incompatible` without
 * executing plugin code, and raises `422 compat-preflight-failed` on rejection.
 * @module @tzs/compat/preflight
 */

import { ApiError } from '@tzs/contracts'
import {
  BANNED_CLIENT_UI_PRIMITIVES,
  BASELINE_SERVICE_SET,
  DSH_BASELINE_VERSION,
  isReservedApi,
} from './baseline.ts'
import { isValidSemVerRange, satisfiesSemVer } from './semver.ts'

/** Compatibility level enum (`§7.1`, `07 §3`). */
export const COMPAT_LEVELS = ['native', 'adapted', 'incompatible'] as const

/** One of {@link COMPAT_LEVELS}. */
export type CompatLevel = (typeof COMPAT_LEVELS)[number]

/** Machine-routable diagnostic codes produced by {@link evaluateCompatibility}. */
export type CompatIssueCode =
  | 'engines-dsh-invalid'
  | 'engines-dsh-incompatible'
  | 'missing-service'
  | 'stripped-service-incompatible'
  | 'stripped-service-shimmed'
  | 'reserved-api'
  | 'banned-client-primitive'
  | 'superagent-mutual-exclusion'

/** One diagnostic item emitted during compatibility preflight. */
export interface CompatIssue {
  readonly code: CompatIssueCode
  readonly severity: 'error' | 'warning'
  readonly message: string
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Input descriptor evaluated by {@link evaluateCompatibility} and {@link assertCompatible}. */
export interface CompatCandidate {
  /** Plugin package name. */
  readonly name: string
  /** Optional plugin package version. */
  readonly version?: string | undefined
  /** Runtime version requirements from `package.json.engines`. */
  readonly engines?: Readonly<Record<string, string | undefined>> | undefined
  /** Cordis services injected/required by the plugin. */
  readonly requiredServices?: readonly string[] | undefined
  /** Additional host services available beyond the canonical DSH 0.2.2-rc.5 baseline. */
  readonly availableServices?: readonly string[] | undefined
  /** Reserved APIs referenced by the plugin (e.g. `appendPluginRecord`, `experimental/*`). */
  readonly usesReservedApis?: readonly string[] | undefined
  /** Whether the plugin imports or requires `dsh-client-ui-primitives` (banned per CF ban list). */
  readonly requiresClientUiPrimitives?: boolean | undefined
  /** Optional client external module list checked for banned UI primitives. */
  readonly clientExternals?: readonly string[] | undefined
  /** Whether the plugin is a SuperAgent-family orchestration bundle (mutually exclusive with built-in orchestrator). */
  readonly isSuperAgentBundle?: boolean | undefined
  /** Baseline DSH version to evaluate `engines.dsh` against; defaults to `DSH_BASELINE_VERSION`. */
  readonly baselineVersion?: string | undefined
}

/** Full evaluation result produced by {@link evaluateCompatibility}. */
export interface CompatEvaluationResult {
  readonly level: CompatLevel
  readonly compatible: boolean
  readonly issues: readonly CompatIssue[]
  readonly shimsRequired: readonly string[]
}

/**
 * Evaluate a plugin candidate against the Tzs DSH 0.2.2-rc.5 compatibility baseline (`07 §3`).
 *
 * Rules applied:
 * - `engines.dsh` must be a valid SemVer range satisfied by the baseline (`0.2.2-rc.5`).
 * - Reserved APIs (`appendPluginRecord`, `experimental/*`) are always incompatible.
 * - Requiring `dsh-client-ui-primitives` is always incompatible (CF ban list).
 * - `deepseekMarketplace` is incompatible (stripped; replace with Tzs plugin index).
 * - `deepseekAccount` and `productTelemetryOtel` are adapted via explicit local shims.
 * - Unknown services absent from the baseline (and `availableServices`) are incompatible.
 * - SuperAgent orchestration bundles are marked `adapted` with a mutual-exclusion warning.
 *
 * @param candidate - metadata describing the candidate plugin.
 * @returns compatibility classification, boolean flag, diagnostics, and required shims.
 */
export function evaluateCompatibility(candidate: CompatCandidate): CompatEvaluationResult {
  const baselineVersion = candidate.baselineVersion ?? DSH_BASELINE_VERSION
  const issues: CompatIssue[] = []
  const shimsRequired: string[] = []
  const seenShims = new Set<string>()

  // 1. Validate engines.dsh range against baseline
  const dshRange = candidate.engines?.dsh
  if (dshRange !== undefined) {
    const trimmedRange = dshRange.trim()
    if (!isValidSemVerRange(trimmedRange)) {
      issues.push({
        code: 'engines-dsh-invalid',
        severity: 'error',
        message: `Plugin "${candidate.name}" declares an invalid engines.dsh range "${dshRange}"`,
        detail: { field: 'engines.dsh', range: dshRange, baselineVersion },
      })
    } else if (!satisfiesSemVer(baselineVersion, trimmedRange)) {
      issues.push({
        code: 'engines-dsh-incompatible',
        severity: 'error',
        message: `Plugin "${candidate.name}" requires engines.dsh "${trimmedRange}", which is incompatible with Tzs baseline ${baselineVersion}`,
        detail: { field: 'engines.dsh', range: trimmedRange, baselineVersion },
      })
    }
  }

  // 2. Reject reserved internal APIs (07 §3)
  for (const api of candidate.usesReservedApis ?? []) {
    if (isReservedApi(api)) {
      issues.push({
        code: 'reserved-api',
        severity: 'error',
        message: `Plugin "${candidate.name}" uses reserved API "${api}", which is rejected outside the core repository`,
        detail: { api },
      })
    }
  }

  // 3. Reject banned client UI primitives (CF ban list, 07 §3, 10 §3)
  const usesBannedPrimitives =
    candidate.requiresClientUiPrimitives === true
    || (candidate.clientExternals ?? []).includes(BANNED_CLIENT_UI_PRIMITIVES)
  if (usesBannedPrimitives) {
    issues.push({
      code: 'banned-client-primitive',
      severity: 'error',
      message: `Plugin "${candidate.name}" requires banned package "${BANNED_CLIENT_UI_PRIMITIVES}"; use Tzs client slot contracts instead`,
      detail: { package: BANNED_CLIENT_UI_PRIMITIVES },
    })
  }

  // 4. Inspect required Cordis services
  const available = new Set<string>(BASELINE_SERVICE_SET)
  for (const extra of candidate.availableServices ?? []) {
    available.add(extra)
  }

  for (const service of candidate.requiredServices ?? []) {
    if (service === 'deepseekMarketplace') {
      issues.push({
        code: 'stripped-service-incompatible',
        severity: 'error',
        message: `Plugin "${candidate.name}" requires stripped service "deepseekMarketplace", which is unavailable in Tzs; configure a Tzs index instead`,
        detail: { service },
      })
      continue
    }

    if (service === 'deepseekAccount') {
      if (!seenShims.has(service)) {
        seenShims.add(service)
        shimsRequired.push(service)
      }
      issues.push({
        code: 'stripped-service-shimmed',
        severity: 'warning',
        message: `Plugin "${candidate.name}" requires stripped service "deepseekAccount"; Tzs will adapt it with LocalCredentialsShim`,
        detail: { service, shim: 'LocalCredentialsShim' },
      })
      continue
    }

    if (service === 'productTelemetryOtel') {
      if (!seenShims.has(service)) {
        seenShims.add(service)
        shimsRequired.push(service)
      }
      issues.push({
        code: 'stripped-service-shimmed',
        severity: 'warning',
        message: `Plugin "${candidate.name}" requires stripped service "productTelemetryOtel"; Tzs will adapt it with LocalTelemetryShim (disabled by default, local-only)`,
        detail: { service, shim: 'LocalTelemetryShim' },
      })
      continue
    }

    if (!available.has(service)) {
      issues.push({
        code: 'missing-service',
        severity: 'error',
        message: `Plugin "${candidate.name}" requires unavailable service "${service}" not present in Tzs baseline ${baselineVersion}`,
        detail: { service, baselineVersion },
      })
    }
  }

  // 5. SuperAgent orchestration bundles are adapted with explicit mutual-exclusion warning
  if (candidate.isSuperAgentBundle === true) {
    issues.push({
      code: 'superagent-mutual-exclusion',
      severity: 'warning',
      message: `Plugin "${candidate.name}" is a SuperAgent orchestration bundle and is mutually exclusive with the built-in Tzs orchestrator (single-writer constraint)`,
      detail: { mutualExclusion: 'built-in-orchestrator' },
    })
  }

  const hasError = issues.some((issue) => issue.severity === 'error')
  if (hasError) {
    return {
      level: 'incompatible',
      compatible: false,
      issues,
      shimsRequired,
    }
  }

  const needsAdaptation =
    shimsRequired.length > 0
    || candidate.isSuperAgentBundle === true
    || issues.some((issue) => issue.severity === 'warning')

  return {
    level: needsAdaptation ? 'adapted' : 'native',
    compatible: true,
    issues,
    shimsRequired,
  }
}

/**
 * Evaluate plugin compatibility and throw a `422 compat-preflight-failed` {@link ApiError}
 * carrying the full `issues` list when the plugin is incompatible (`§8.10`).
 * @param candidate - metadata describing the candidate plugin.
 * @returns compatibility evaluation result when compatible (`native` or `adapted`).
 * @throws ApiError with code `compat-preflight-failed` (HTTP 422) when incompatible.
 */
export function assertCompatible(candidate: CompatCandidate): CompatEvaluationResult {
  const result = evaluateCompatibility(candidate)
  if (!result.compatible) {
    throw new ApiError('compat-preflight-failed', 'Plugin compatibility preflight failed', {
      plugin: candidate.name,
      level: result.level,
      issues: result.issues,
    })
  }
  return result
}
