/**
 * `@tzs/doctor`: read-only health probes, dual-stage redaction, and ZIP bundles.
 *
 * The package is intentionally dependency-light: contracts, the domain error, the
 * outbound redactor, and Node built-ins. Every probe is read-only, and the bundle
 * path is fail-closed — a suspected secret aborts the archive rather than shipping it.
 */

export const VERSION = '0.0.0'

export type { DoctorBundleSummary, DoctorCheckCategory, DoctorCheckResult } from '@tzs/contracts'

export type {
  ChannelProbeResult,
  DebtLedger,
  DoctorCheckOptions,
  DoctorProbe,
  DoctorProbeContext,
  DoctorProbePorts,
} from './types.ts'

export { DOCTOR_CATEGORIES, DEFAULT_PROBE_TIMEOUT_MS, runDoctorChecks } from './runner.ts'

export {
  DoctorRedactionBreachError,
  USER_HOME_PLACEHOLDER,
  USER_NAME_PLACEHOLDER,
  assertZeroSecretLeak,
  containsUnredactedSecret,
  findSecretLeaks,
  sanitizeDiagnosticJson,
  sanitizeDiagnosticPayload,
  shannonEntropy,
  type SanitizeOptions,
  type SecretFinding,
} from './redact.ts'

export { buildZip, crc32, readZip, type ReadZipEntry, type ZipEntry } from './zip.ts'

export {
  DEFAULT_MAX_BUNDLE_BYTES,
  buildDoctorBundle,
  type DiagnosticLog,
  type DoctorBundleOptions,
} from './bundle.ts'
