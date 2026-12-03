/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/04-SLICES-S23-TO-S26.md:209-223
 *
 * `UpdateManifestV1` acceptance rules, the deterministic canonical payload the
 * signature covers, and offline Ed25519 signing/verification on `node:crypto`.
 * Every rejection is an {@link UpdateSignatureError} carrying `E22`.
 * @module @tzs/updater/manifest
 */

import { sign, verify, type KeyObject } from 'node:crypto'
import { V03_ERROR_CODES, type UpdateManifestV1 } from '@tzs/contracts'
import { TzsError } from '@tzs/error'

/** Ceiling for an accepted artifact; larger payloads are refused before a byte is fetched. */
export const MAX_ARTIFACT_SIZE_BYTES = 512 * 1024 * 1024

/** Ed25519 signatures are 64 raw bytes. */
const ED25519_SIGNATURE_BYTES = 64

const SEMVER_PATTERN
  = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
/** Path separators, drive letters and traversal segments never belong in a version. */
const FORBIDDEN_VERSION_CHARS = /[/\\:]|\.\./
const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]'])

/** A manifest that failed acceptance: malformed, forged, downgraded, or byte-mismatched. */
export class UpdateSignatureError extends TzsError {
  override readonly code: 'UPDATE_SIGNATURE_INVALID'

  constructor(message: string, options?: ErrorOptions) {
    super(message, V03_ERROR_CODES.E22, options)
    this.code = V03_ERROR_CODES.E22
  }
}

/** Options that change which artifact URLs count as acceptable. */
export interface ManifestValidationOptions {
  /** Test-only switch: also accept plain HTTP when the host is a loopback address. */
  readonly allowLoopbackHttp?: boolean
}

/** The manifest before its signature is attached. */
export type UnsignedUpdateManifest = Omit<UpdateManifestV1, 'ed25519SignatureBase64'>

function invalid(message: string): UpdateSignatureError {
  return new UpdateSignatureError(`update manifest rejected: ${message}`)
}

function recordOf(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw invalid('the payload is not an object')
  }
  return input as Record<string, unknown>
}

function textField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw invalid(`${key} must be a string`)
  return value
}

function integerField(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw invalid(`${key} must be a safe integer`)
  return value
}

function isStrictBase64(value: string): boolean {
  if (value === '' || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return false
  return Buffer.from(value, 'base64').toString('base64') === value
}

/**
 * Whether the version is legal SemVer and cannot be spelled into a filesystem path.
 * Exported so a caller that reaches a slot without a manifest still refuses an
 * unsafe version.
 * @param version - the version a manifest or a caller claims.
 * @throws {UpdateSignatureError} `E22` when it carries a path segment or is not SemVer.
 */
export function assertUpdateVersion(version: string): void {
  if (FORBIDDEN_VERSION_CHARS.test(version)) throw invalid(`version contains a path segment: ${version}`)
  if (!SEMVER_PATTERN.test(version)) throw invalid(`version is not SemVer: ${version}`)
}

/** Whether `value` is a real calendar instant, not just a pattern match. */
function isCalendarInstant(value: string): boolean {
  if (!ISO_INSTANT_PATTERN.test(value)) return false
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return false
  // `2026-02-30` parses as March: only a component round-trip catches it.
  return parsed.toISOString().slice(0, 19) === value.slice(0, 19)
}

/** Whether the artifact URL is HTTPS, or loopback HTTP when the caller opted in. */
function assertArtifactUrl(value: string, options: ManifestValidationOptions): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw invalid(`artifactUrl is not an absolute URL: ${value}`)
  }
  if (url.username !== '' || url.password !== '') throw invalid('artifactUrl must not carry credentials')
  if (url.protocol === 'https:') return
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
  if (loopback && options.allowLoopbackHttp === true) return
  throw invalid(`artifactUrl must use https: (got ${url.protocol})`)
}

/**
 * Validate the wire shape and every security boundary of a manifest except the
 * signature. The returned object holds only the frozen contract fields in
 * canonical key order, so nothing an attacker appended can reach the signature
 * payload.
 * @param input - the decoded manifest, usually straight from `JSON.parse`.
 * @param options - URL rules; loopback HTTP is opt-in for tests only.
 * @returns the validated fields, ready to sign or to check a signature against.
 * @throws {UpdateSignatureError} `E22` for any malformed or out-of-bounds field.
 */
export function validateUnsignedUpdateManifest(
  input: unknown,
  options: ManifestValidationOptions = {},
): UnsignedUpdateManifest {
  const record = recordOf(input)
  const version = textField(record, 'version')
  assertUpdateVersion(version)

  const channel = textField(record, 'channel')
  if (!CHANNEL_PATTERN.test(channel)) throw invalid(`channel is not a legal channel name: ${channel}`)

  const releaseDate = textField(record, 'releaseDate')
  if (!isCalendarInstant(releaseDate)) throw invalid(`releaseDate is not an ISO instant: ${releaseDate}`)

  const artifactUrl = textField(record, 'artifactUrl')
  assertArtifactUrl(artifactUrl, options)

  const sha256 = textField(record, 'sha256')
  if (!SHA256_PATTERN.test(sha256)) throw invalid('sha256 must be 64 lowercase hex characters')

  const sizeBytes = integerField(record, 'sizeBytes')
  if (sizeBytes <= 0) throw invalid('sizeBytes must be positive')
  if (sizeBytes > MAX_ARTIFACT_SIZE_BYTES) throw invalid('sizeBytes exceeds the 512 MiB ceiling')

  const minHostSchemaVersion = integerField(record, 'minHostSchemaVersion')
  if (minHostSchemaVersion < 0) throw invalid('minHostSchemaVersion must not be negative')

  return { version, channel, releaseDate, artifactUrl, sha256, sizeBytes, minHostSchemaVersion }
}

/**
 * Validate a complete manifest, including its signature encoding.
 * @param input - the decoded manifest.
 * @param options - URL rules; loopback HTTP is opt-in for tests only.
 * @returns the validated manifest.
 * @throws {UpdateSignatureError} `E22` for any malformed field or signature.
 */
export function validateUpdateManifest(
  input: unknown,
  options: ManifestValidationOptions = {},
): UpdateManifestV1 {
  const unsigned = validateUnsignedUpdateManifest(input, options)
  const ed25519SignatureBase64 = textField(recordOf(input), 'ed25519SignatureBase64')
  if (!isStrictBase64(ed25519SignatureBase64)) throw invalid('ed25519SignatureBase64 is not canonical base64')
  if (Buffer.from(ed25519SignatureBase64, 'base64').byteLength !== ED25519_SIGNATURE_BYTES) {
    throw invalid(`ed25519SignatureBase64 must decode to ${String(ED25519_SIGNATURE_BYTES)} bytes`)
  }
  return { ...unsigned, ed25519SignatureBase64 }
}

/**
 * The exact bytes a manifest signature covers: the accepted fields without the
 * signature, serialized as UTF-8 JSON in a fixed key order. Key order and
 * whitespace therefore cannot make two verifiers disagree.
 * @param manifest - the accepted manifest.
 * @returns the canonical JSON text.
 */
export function canonicalManifestPayload(manifest: UnsignedUpdateManifest): string {
  return JSON.stringify({
    version: manifest.version,
    channel: manifest.channel,
    releaseDate: manifest.releaseDate,
    artifactUrl: manifest.artifactUrl,
    sha256: manifest.sha256,
    sizeBytes: manifest.sizeBytes,
    minHostSchemaVersion: manifest.minHostSchemaVersion,
  })
}

/** {@link canonicalManifestPayload} encoded as the signed bytes. */
export function canonicalManifestBytes(manifest: UnsignedUpdateManifest): Buffer {
  return Buffer.from(canonicalManifestPayload(manifest), 'utf8')
}

/**
 * Sign a manifest offline with an Ed25519 private key. Build scripts and tests
 * use it; the Host never signs anything it installed.
 * @param manifest - the fields to sign, without a signature.
 * @param privateKeyPem - PKCS#8 Ed25519 private key in PEM form.
 * @param options - URL rules; loopback HTTP is opt-in for tests only.
 * @returns the base64 signature to embed in the published manifest.
 */
export function signUpdateManifest(
  manifest: UnsignedUpdateManifest,
  privateKeyPem: string | KeyObject,
  options: ManifestValidationOptions = {},
): string {
  const validated = validateUnsignedUpdateManifest(manifest, options)
  return sign(null, canonicalManifestBytes(validated), privateKeyPem).toString('base64')
}

/**
 * Verify a manifest signature offline against the pinned public key.
 * @param manifest - the accepted manifest.
 * @param publicKeyPem - SPKI Ed25519 public key in PEM form.
 * @throws {UpdateSignatureError} `E22` when the signature does not cover the fields.
 */
export function verifyUpdateManifestSignature(
  manifest: UpdateManifestV1,
  publicKeyPem: string | KeyObject,
): void {
  const signature = Buffer.from(manifest.ed25519SignatureBase64, 'base64')
  let accepted: boolean
  try {
    accepted = verify(null, canonicalManifestBytes(manifest), publicKeyPem, signature)
  } catch (error) {
    throw new UpdateSignatureError('update manifest signature could not be checked', { cause: error })
  }
  if (!accepted) throw new UpdateSignatureError(`update manifest signature is invalid for version ${manifest.version}`)
}

interface ParsedSemver {
  readonly core: readonly number[]
  readonly prerelease: readonly string[]
}

function parseSemver(version: string): ParsedSemver {
  const matched = SEMVER_PATTERN.exec(version)
  if (matched === null) throw invalid(`version is not SemVer: ${version}`)
  const [, major = '0', minor = '0', patch = '0', prerelease] = matched
  return {
    core: [Number(major), Number(minor), Number(patch)],
    prerelease: prerelease === undefined || prerelease === '' ? [] : prerelease.split('.'),
  }
}

/**
 * Compare two SemVer versions by precedence, ignoring build metadata.
 * @returns negative when `left` is older, positive when newer, `0` when equal.
 * @throws {UpdateSignatureError} `E22` when either side is not SemVer.
 */
export function compareSemverVersions(left: string, right: string): number {
  const a = parseSemver(left)
  const b = parseSemver(right)
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference !== 0) return difference < 0 ? -1 : 1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0
    return a.prerelease.length === 0 ? 1 : -1
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const l = a.prerelease[index]
    const r = b.prerelease[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const leftNumeric = /^\d+$/.test(l)
    const rightNumeric = /^\d+$/.test(r)
    if (leftNumeric && rightNumeric) {
      const difference = Number(l) - Number(r)
      if (difference !== 0) return difference < 0 ? -1 : 1
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1
    } else if (l !== r) {
      return l < r ? -1 : 1
    }
  }
  return 0
}
