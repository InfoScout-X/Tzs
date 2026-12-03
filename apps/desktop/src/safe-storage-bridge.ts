/**
 * 复用形态: F5 | 来源: packages/credentials/credentials-os-seal:src/electron.ts:12-17
 *
 * S24 `Electron SafeStorage IPC Bridge`: the Renderer never receives the raw
 * `safeStorage` module — only three sealed-credential channels gated on the
 * sender being a live Shell window on the current Host origin. Plaintext
 * crosses the main process once per call and is never logged or echoed back;
 * with no OS backend the channels report `available: false` instead of
 * pretending the value was encrypted.
 */

import { ElectronSafeStorageBackend, type ElectronSafeStorageBridge } from '@tzs/credentials-os-seal/src/electron.ts'
import { unavailable } from '@tzs/credentials-os-seal/src/envelope.ts'
import { SEALED_CREDENTIAL_CHANNELS } from './credential-channels.ts'

export { SEALED_CREDENTIAL_CHANNELS }

/** Upper bound on one sealed payload; a credential larger than this is a bug, not a secret. */
export const MAX_SEALED_INPUT_BYTES = 1_048_576

/** The `safeStorage` surface this module needs; `electron.safeStorage` satisfies it. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  getSelectedStorageBackend?(): string
}

/** What the Shell knows about an IPC sender when it decides to trust it. */
export interface SenderIdentity {
  readonly windowId: number
  readonly url: string
  readonly isMainFrame: boolean
}

/**
 * Wrap `electron.safeStorage` as the port `@tzs/credentials-os-seal` expects.
 *
 * The ciphertext is copied out of Electron's Buffer and the original is wiped,
 * because Electron hands back a pooled slice that outlives this call.
 */
export function createElectronSafeStorageBridge(storage: SafeStorageLike): ElectronSafeStorageBridge {
  const selected = storage.getSelectedStorageBackend
  return {
    isEncryptionAvailable: () => storage.isEncryptionAvailable(),
    ...(typeof selected === 'function' ? { getSelectedStorageBackend: () => selected.call(storage) } : {}),
    encryptString: (value: string) => {
      const encrypted = storage.encryptString(value)
      const copy = Uint8Array.from(encrypted)
      encrypted.fill(0)
      return copy
    },
    decryptString: (value: Buffer) => storage.decryptString(value),
  }
}

function readKeyScope(raw: unknown): string {
  if (raw === undefined) return 'current-user'
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 200) {
    throw new Error('A sealed-credential request needs a non-empty key scope')
  }
  return raw
}

function readPlaintext(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') throw new Error('A sealed-credential request needs a plaintext value')
  if (Buffer.byteLength(raw, 'utf8') > MAX_SEALED_INPUT_BYTES) throw new Error('The sealed-credential value is too large')
  return raw
}

/**
 * The three handlers behind {@link SEALED_CREDENTIAL_CHANNELS}.
 *
 * Every entry point re-checks the sender: a window that was not created by this
 * Shell, a subframe, or a page on a foreign origin is refused before the OS
 * keychain is touched.
 */
export function createSealedCredentialChannels(options: {
  readonly storage: SafeStorageLike
  readonly isTrustedSender: (sender: SenderIdentity) => boolean
}) {
  const bridge = createElectronSafeStorageBridge(options.storage)
  const guard = (sender: SenderIdentity): void => {
    if (!options.isTrustedSender(sender)) throw new Error('Sealed credentials are unavailable to this page')
  }
  return {
    async status(sender: SenderIdentity): Promise<{ readonly available: boolean }> {
      guard(sender)
      return { available: await new ElectronSafeStorageBackend(bridge).isAvailable() }
    },
    async seal(sender: SenderIdentity, request: unknown): Promise<{ readonly sealed: string }> {
      guard(sender)
      const body = typeof request === 'object' && request !== null ? request as Record<string, unknown> : {}
      const backend = new ElectronSafeStorageBackend(bridge, { keyScope: readKeyScope(body['keyScope']) })
      if (!await backend.isAvailable()) throw unavailable()
      return { sealed: await backend.seal(readPlaintext(body['value'])) }
    },
    async unseal(sender: SenderIdentity, request: unknown): Promise<{ readonly value: string }> {
      guard(sender)
      const body = typeof request === 'object' && request !== null ? request as Record<string, unknown> : {}
      const envelope = body['sealed']
      if (typeof envelope !== 'string' || envelope === '') throw new Error('A sealed-credential request needs an envelope')
      const backend = new ElectronSafeStorageBackend(bridge, { keyScope: readKeyScope(body['keyScope']) })
      if (!await backend.isAvailable()) throw unavailable()
      return { value: await backend.unseal(envelope) }
    },
  }
}
