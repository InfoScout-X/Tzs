/**
 * 复用形态: F6 | 四问全否：Q1 仓内 preflight 只判 manifest 兼容性，没有文件清单校验同构实现 / Q2 校验必须发生在 compat 加载器内，依赖方向合法 / Q3 无唯一实例要求，纯函数即可 / Q4 无上游实现可跟随
 *
 * Package integrity gate for external plugin directories (`§7.8`, T10).
 *
 * Two kinds of file list are honoured, in this order:
 *
 * 1. A package that publishes releases ships `feed/manifest.json` (the list its
 *    updater checks, signed by the publisher). When that file exists it is the
 *    authority: every listed file must be present with the listed digest.
 * 2. Otherwise the package may opt in through its `package.json`:
 *    `{"tzs": {"integrity": "integrity.json"}}` (or `dsh`).
 *
 * The shipped list wins over the self-declared one on purpose: a package must
 * not be able to opt out of its own published pins by declaring a manifest that
 * matches its bytes. The signature on the shipped list is not checked here — the
 * public key lives inside the package, so verifying it only proves
 * self-consistency, and a check that cannot establish who signed is not reported
 * as one.
 *
 * Enablement is blocked when a listed file is missing or its digest differs. A
 * package with neither list is left alone, so existing packages keep loading.
 * The messages describe what did not match — they never claim the package was
 * tampered with.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** One reason a package failed its integrity check. */
export interface PluginIntegrityIssue {
  readonly kind: 'missing-file' | 'hash-mismatch' | 'manifest-missing' | 'manifest-invalid'
  /** Path relative to the package root. */
  readonly path: string
  readonly expected?: string
  readonly actual?: string
  readonly detail?: string
}

/** The outcome of checking one package. `ok: false` blocks enablement. */
export interface PluginIntegrityReport {
  readonly ok: boolean
  /** Manifest path relative to the package root, when one was declared. */
  readonly manifestPath?: string
  /** Number of files the manifest lists (0 when no manifest is declared). */
  readonly checked: number
  readonly issues: readonly PluginIntegrityIssue[]
}

interface IntegrityManifestFile {
  readonly path: string
  readonly sha256: string
}

const SHA256_HEX = /^[0-9a-f]{64}$/i

/** File list shipped by a package that publishes signed releases. */
export const OFFICIAL_MANIFEST_PATH = 'feed/manifest.json'

/**
 * Check a plugin package against the file list it ships or declares.
 * @param rootDir - package directory.
 * @param manifest - parsed `package.json`.
 * @returns a report; `ok` is false when any listed file is missing or differs.
 */
export function verifyPluginPackageIntegrity(
  rootDir: string,
  manifest: Readonly<Record<string, unknown>>,
): PluginIntegrityReport {
  // A published file list beats a self-declared one: it cannot be opted out of.
  if (existsSync(join(rootDir, OFFICIAL_MANIFEST_PATH))) return verifyManifestFile(rootDir, OFFICIAL_MANIFEST_PATH)

  const declared = declaredManifestPath(manifest)
  if (declared === undefined) return { ok: true, checked: 0, issues: [] }

  const manifestPath = relative(rootDir, resolve(rootDir, declared)).split(sep).join('/')
  const unsafe = isAbsolute(declared) || manifestPath.startsWith('../') || manifestPath === '..'
  if (unsafe) {
    return {
      ok: false,
      manifestPath,
      checked: 0,
      issues: [{ kind: 'manifest-invalid', path: manifestPath, detail: 'manifest path escapes the package directory' }],
    }
  }

  return verifyManifestFile(rootDir, manifestPath)
}

function verifyManifestFile(rootDir: string, manifestPath: string): PluginIntegrityReport {
  const absoluteManifest = join(rootDir, manifestPath)
  if (!existsSync(absoluteManifest)) {
    return {
      ok: false,
      manifestPath,
      checked: 0,
      issues: [{ kind: 'manifest-missing', path: manifestPath }],
    }
  }

  let files: readonly IntegrityManifestFile[]
  try {
    files = parseManifest(readFileSync(absoluteManifest, 'utf8'))
  } catch (error: unknown) {
    return {
      ok: false,
      manifestPath,
      checked: 0,
      issues: [{
        kind: 'manifest-invalid',
        path: manifestPath,
        detail: error instanceof Error ? error.message : String(error),
      }],
    }
  }

  const issues: PluginIntegrityIssue[] = []
  for (const file of files) {
    const relativePath = normalizeListedPath(file.path)
    if (relativePath === undefined) {
      issues.push({ kind: 'manifest-invalid', path: file.path, detail: 'listed path escapes the package directory' })
      continue
    }
    const absolute = join(rootDir, relativePath)
    if (!existsSync(absolute) || !statSync(absolute).isFile()) {
      issues.push({ kind: 'missing-file', path: relativePath, expected: file.sha256 })
      continue
    }
    const actual = createHash('sha256').update(readFileSync(absolute)).digest('hex')
    if (actual.toLowerCase() !== file.sha256.toLowerCase()) {
      issues.push({ kind: 'hash-mismatch', path: relativePath, expected: file.sha256, actual })
    }
  }

  issues.sort((a, b) => a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind))
  return { ok: issues.length === 0, manifestPath, checked: files.length, issues }
}

/**
 * One operator-facing sentence naming what failed and where the manifest lives.
 * @param report - failed report from {@link verifyPluginPackageIntegrity}.
 * @returns the diagnostic stored on the plugin record and shown after a refusal.
 */
export function describePluginIntegrityFailure(report: PluginIntegrityReport): string {
  const missing = report.issues.filter(issue => issue.kind === 'missing-file')
  const mismatch = report.issues.filter(issue => issue.kind === 'hash-mismatch')
  const invalid = report.issues.filter(issue => issue.kind === 'manifest-invalid')
  const absent = report.issues.filter(issue => issue.kind === 'manifest-missing')

  const parts: string[] = []
  if (absent.length > 0) parts.push(`manifest ${report.manifestPath ?? 'integrity.json'} is missing`)
  if (invalid.length > 0) parts.push(`manifest is invalid (${invalid.map(issue => issue.detail ?? issue.path).join('; ')})`)
  if (missing.length > 0) parts.push(`missing ${String(missing.length)} file(s): ${listPaths(missing)}`)
  if (mismatch.length > 0) parts.push(`hash mismatch for ${String(mismatch.length)} file(s): ${listPaths(mismatch)}`)
  if (parts.length === 0) parts.push('no listed file could be verified')

  const checked = report.checked === 0 ? '' : ` (${String(report.checked)} listed file(s), manifest ${report.manifestPath ?? 'integrity.json'})`
  return `Plugin package integrity check failed; enablement blocked: ${parts.join('; ')}${checked}`
}

function declaredManifestPath(manifest: Readonly<Record<string, unknown>>): string | undefined {
  for (const field of ['tzs', 'dsh']) {
    const section = manifest[field]
    if (section === null || typeof section !== 'object' || Array.isArray(section)) continue
    const value = (section as Record<string, unknown>)['integrity']
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function parseManifest(text: string): readonly IntegrityManifestFile[] {
  const parsed: unknown = JSON.parse(text)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('manifest root must be an object')
  }
  const files = (parsed as Record<string, unknown>)['files']
  if (!Array.isArray(files) || files.length === 0) throw new Error('manifest must list at least one file')
  return files.map((entry: unknown, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`files[${String(index)}] must be an object`)
    }
    const path = (entry as Record<string, unknown>)['path']
    const sha256 = (entry as Record<string, unknown>)['sha256']
    if (typeof path !== 'string' || path.length === 0) throw new Error(`files[${String(index)}].path must be a non-empty string`)
    if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
      throw new Error(`files[${String(index)}].sha256 must be 64 hex characters`)
    }
    return { path, sha256 }
  })
}

function normalizeListedPath(path: string): string | undefined {
  if (isAbsolute(path)) return undefined
  const normalized = path.split('\\').join('/')
  if (normalized === '..' || normalized.startsWith('../')) return undefined
  return normalized
}

function listPaths(issues: readonly PluginIntegrityIssue[]): string {
  const names = issues.map(issue => issue.path)
  return names.length <= 5 ? names.join(', ') : `${names.slice(0, 5).join(', ')} … (+${String(names.length - 5)})`
}
