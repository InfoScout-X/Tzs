/** The @tzs/credentials-os-seal Wave 1 entry point. */
import type { OsSealBackend } from '@tzs/contracts'
import { Win32DpapiBackend, type Win32DpapiOptions } from './dpapi.ts'
import { ElectronSafeStorageBackend, type ElectronSafeStorageBridge } from './electron.ts'
import { unavailable } from './envelope.ts'

export const VERSION = '0.0.0'

export type { OsSealBackend, OsSealPolicyMode, SealedCredentialEnvelope } from '@tzs/contracts'
export { isSealedEnvelope, parseSealedEnvelope, sealRecord, unsealRecord, type SealRecordOptions } from './envelope.ts'
export { ElectronSafeStorageBackend, type ElectronSafeStorageBridge } from './electron.ts'
export { Win32DpapiBackend, type DpapiRunner, type Win32DpapiOptions } from './dpapi.ts'

export class UnavailableSealBackend implements OsSealBackend {
  readonly kind = 'unavailable'

  async isAvailable(): Promise<boolean> {
    return false
  }

  async seal(_plaintextUtf8: string): Promise<string> {
    throw unavailable()
  }

  async unseal(_envelopeJson: string): Promise<string> {
    throw unavailable()
  }
}

export async function resolveOsSealBackend(
  options: Win32DpapiOptions & { readonly safeStorage?: ElectronSafeStorageBridge } = {},
): Promise<OsSealBackend> {
  if (options.safeStorage) {
    const electron = new ElectronSafeStorageBackend(options.safeStorage, options)
    if (await electron.isAvailable()) return electron
  }
  const dpapi = new Win32DpapiBackend(options)
  if (await dpapi.isAvailable()) return dpapi
  return new UnavailableSealBackend()
}
