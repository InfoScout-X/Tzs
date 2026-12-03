// reuse-exempt: The YAML provider uses a structural OS sealing port to keep its dependency boundary.
export interface LocalSealBackend {
  readonly kind: 'electron-safe-storage' | 'win32-dpapi' | 'unavailable'
  isAvailable(): Promise<boolean>
  seal(plaintextUtf8: string): Promise<string>
  unseal(envelopeJson: string): Promise<string>
}

export type LocalSealPolicyMode = 'strict' | 'warn-plaintext'
export const SEAL_UNAVAILABLE = 'OS_SEAL_UNAVAILABLE'
const DECRYPT_FAILED = 'OS_SEAL_DECRYPT_FAILED'
const PREFIX = 'tzs-sealed:'

export function localSealUnavailable(): Error {
  return Object.assign(new Error('OS credential sealing is unavailable'), { code: SEAL_UNAVAILABLE })
}

export function localDecryptFailed(): Error {
  return Object.assign(new Error('OS credential decryption failed'), { code: DECRYPT_FAILED })
}

export function isSealedValue(value: unknown): value is `tzs-sealed:${string}` {
  return typeof value === 'string' && value.startsWith(PREFIX)
}

function checkedBase64(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64')
  if (value.length > 0 && bytes.toString('base64') === value) return bytes
  bytes.fill(0)
  throw localDecryptFailed()
}

function envelopeBackend(json: string): LocalSealBackend['kind'] {
  try {
    const value: unknown = JSON.parse(json)
    if (typeof value === 'object' && value !== null && Object.keys(value).length === 5) {
      const { format, backend, keyScope, payloadBase64, sealedAt } = value as Record<string, unknown>
      if (format === 'tzs-os-sealed/v1' && (backend === 'electron-safe-storage' || backend === 'win32-dpapi')
        && typeof keyScope === 'string' && keyScope.trim() !== '' && typeof payloadBase64 === 'string'
        && typeof sealedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(sealedAt)) {
        const timestamp = new Date(sealedAt)
        const canonical = sealedAt.length === 20 ? sealedAt.replace(/Z$/, '.000Z') : sealedAt
        if (Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === canonical) {
          checkedBase64(payloadBase64).fill(0)
          return backend
        }
      }
    }
  } catch {
    // Discard JSON parser errors that can quote the input.
  }
  throw localDecryptFailed()
}

export async function availableLocalSealer(sealer?: LocalSealBackend): Promise<LocalSealBackend | undefined> {
  try {
    if (sealer && sealer.kind !== 'unavailable' && await sealer.isAvailable()) return sealer
  } catch {
    // IPC failures can carry request or response data.
  }
  return undefined
}

export async function sealValue(sealer: LocalSealBackend, value: string): Promise<string> {
  try {
    const envelope = await sealer.seal(value)
    if (envelopeBackend(envelope) === sealer.kind) {
      const bytes = Buffer.from(envelope, 'utf8')
      try {
        return PREFIX + bytes.toString('base64')
      } finally {
        bytes.fill(0)
      }
    }
  } catch {
    // Backend failures never lead to a plaintext write.
  }
  throw localSealUnavailable()
}

export async function unsealValue(sealer: LocalSealBackend | undefined, value: string): Promise<string> {
  const bytes = checkedBase64(value.slice(PREFIX.length))
  let envelope: string
  try {
    envelope = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw localDecryptFailed()
  } finally {
    bytes.fill(0)
  }
  const backend = envelopeBackend(envelope)
  const available = await availableLocalSealer(sealer)
  if (!available) throw localSealUnavailable()
  if (available.kind !== backend) throw localDecryptFailed()
  try {
    return await available.unseal(envelope)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === SEAL_UNAVAILABLE) throw localSealUnavailable()
    throw localDecryptFailed()
  }
}
