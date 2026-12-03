// reuse-exempt: S24 envelope validation and sealing policy are new to this package.
import { V03_ERROR_CODES, type OsSealBackend, type OsSealPolicyMode, type SealedCredentialEnvelope } from '@tzs/contracts'
import { TzsError } from '@tzs/error'

const FORMAT = 'tzs-os-sealed/v1'
const FIELDS = ['backend', 'keyScope', 'payloadBase64', 'sealedAt'] as const

export function unavailable(): TzsError {
  return new TzsError('OS credential sealing is unavailable', V03_ERROR_CODES.E18)
}

export function decryptFailed(): TzsError {
  return new TzsError('OS credential decryption failed', V03_ERROR_CODES.E19)
}

export function decodeBase64(value: unknown, allowEmpty = false): Buffer | undefined {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) return undefined
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') === value) return bytes
  bytes.fill(0)
  return undefined
}

export function isSealedEnvelope(value: unknown): value is SealedCredentialEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const fields = value as Record<string, unknown>
  const { format, backend, keyScope, payloadBase64, sealedAt } = fields
  if (
    Object.keys(fields).length !== 5 || !Object.hasOwn(fields, 'format')
    || !FIELDS.every(field => Object.hasOwn(fields, field))
    || format !== FORMAT || (backend !== 'electron-safe-storage' && backend !== 'win32-dpapi')
    || typeof keyScope !== 'string' || keyScope.trim() === ''
    || typeof sealedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(sealedAt)
  ) return false
  const timestamp = new Date(sealedAt)
  const canonical = sealedAt.length === 20 ? sealedAt.replace(/Z$/, '.000Z') : sealedAt
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString() !== canonical) return false
  const bytes = decodeBase64(payloadBase64)
  if (!bytes) return false
  bytes.fill(0)
  return true
}

export function parseSealedEnvelope(value: unknown): SealedCredentialEnvelope {
  try {
    const envelope: unknown = typeof value === 'string' ? JSON.parse(value) : value
    if (isSealedEnvelope(envelope)) return envelope
  } catch {
    // Parser errors can contain the original contents.
  }
  throw decryptFailed()
}

function claimsEnvelope(value: Readonly<Record<string, unknown>>): boolean {
  // Reserve the format family and the full envelope shape. Individual field
  // names also occur in application records.
  return (typeof value['format'] === 'string' && value['format'].startsWith('tzs-os-sealed/'))
    || ((value['backend'] === 'electron-safe-storage' || value['backend'] === 'win32-dpapi')
      && FIELDS.every(field => Object.hasOwn(value, field)))
}

export async function backendAvailable(backend: OsSealBackend): Promise<boolean> {
  try {
    return backend.kind !== 'unavailable' && await backend.isAvailable()
  } catch {
    return false
  }
}

export interface SealRecordOptions {
  readonly mode?: OsSealPolicyMode
  readonly onWarning?: (code: typeof V03_ERROR_CODES.E18) => void
}

export async function sealRecord(
  backend: OsSealBackend,
  data: Readonly<Record<string, unknown>> | SealedCredentialEnvelope,
  options?: SealRecordOptions,
): Promise<Readonly<Record<string, unknown>> | SealedCredentialEnvelope> {
  if (isSealedEnvelope(data)) return data
  if (claimsEnvelope(data)) throw decryptFailed()
  if (await backendAvailable(backend)) {
    try {
      const envelope = parseSealedEnvelope(await backend.seal(JSON.stringify(data)))
      if (envelope.backend !== backend.kind) throw unavailable()
      return envelope
    } catch {
      // Never fall back after attempting to seal with an available backend.
      throw unavailable()
    }
  }
  if (options?.mode !== 'warn-plaintext') throw unavailable()
  if (options.onWarning) options.onWarning(V03_ERROR_CODES.E18)
  else process.emitWarning('OS credential sealing is unavailable; storing plaintext', { code: V03_ERROR_CODES.E18 })
  return data
}

export async function unsealRecord<T extends Readonly<Record<string, unknown>>>(
  backend: OsSealBackend,
  data: T | SealedCredentialEnvelope,
): Promise<T>
export async function unsealRecord(backend: OsSealBackend, data: unknown): Promise<Readonly<Record<string, unknown>>>
export async function unsealRecord(backend: OsSealBackend, data: unknown): Promise<Readonly<Record<string, unknown>>> {
  if (typeof data === 'string') data = parseSealedEnvelope(data)
  if (!isSealedEnvelope(data)) {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw decryptFailed()
    const record = data as Readonly<Record<string, unknown>>
    if (claimsEnvelope(record)) throw decryptFailed()
    return record
  }
  if (!await backendAvailable(backend)) throw unavailable()
  if (data.backend !== backend.kind) throw decryptFailed()
  try {
    const decoded: unknown = JSON.parse(await backend.unseal(JSON.stringify(data)))
    if (typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) {
      return decoded as Readonly<Record<string, unknown>>
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === V03_ERROR_CODES.E18) throw unavailable()
  }
  throw decryptFailed()
}

export function createEnvelope(
  backend: SealedCredentialEnvelope['backend'],
  keyScope: string,
  payloadBase64: string,
): string {
  const envelope = { format: FORMAT, backend, keyScope, payloadBase64, sealedAt: new Date().toISOString() }
  if (!isSealedEnvelope(envelope)) throw unavailable()
  return JSON.stringify(envelope)
}

export function readEnvelope(
  json: string,
  backend: SealedCredentialEnvelope['backend'],
  keyScope: string,
): SealedCredentialEnvelope {
  const envelope = parseSealedEnvelope(json)
  if (envelope.backend !== backend || envelope.keyScope !== keyScope) throw decryptFailed()
  return envelope
}
