// 复用形态: F5 | 来源: Letta Memory-Engineering/letta-code-main/src/auth/desktop-credentials.ts:28-51
import { createHash } from 'node:crypto'
import type { OsSealBackend } from '@tzs/contracts'
import { createEnvelope, decryptFailed, readEnvelope, unavailable } from './envelope.ts'

type Awaitable<T> = T | Promise<T>

export interface ElectronSafeStorageBridge {
  /** Reports availability of OS-backed encryption in the Electron main process. */
  isEncryptionAvailable(): Awaitable<boolean>
  getSelectedStorageBackend?(): Awaitable<string>
  /** Transfers ciphertext bytes to the caller, which clears them after encoding. */
  encryptString(value: string): Awaitable<Uint8Array>
  decryptString(value: Buffer): Awaitable<string>
}

function digest(keyScope: string, value: string): string {
  return createHash('sha256').update(JSON.stringify([keyScope, value])).digest('hex')
}

export class ElectronSafeStorageBackend implements OsSealBackend {
  readonly kind = 'electron-safe-storage'
  private readonly keyScope: string

  constructor(private readonly bridge: ElectronSafeStorageBridge, options?: { readonly keyScope?: string }) {
    this.keyScope = options?.keyScope ?? 'current-user'
  }

  async isAvailable(): Promise<boolean> {
    try {
      return this.keyScope.trim() !== '' && await this.bridge.isEncryptionAvailable()
        && (await this.bridge.getSelectedStorageBackend?.()) !== 'basic_text'
    } catch {
      return false
    }
  }

  async seal(plaintextUtf8: string): Promise<string> {
    if (!await this.isAvailable()) throw unavailable()
    try {
      // Check integrity after decryption even on safeStorage backends using CBC.
      const encrypted = await this.bridge.encryptString(digest(this.keyScope, plaintextUtf8) + plaintextUtf8)
      const bytes = Buffer.from(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength)
      try {
        return createEnvelope(this.kind, this.keyScope, bytes.toString('base64'))
      } finally {
        bytes.fill(0)
      }
    } catch {
      throw unavailable()
    }
  }

  async unseal(envelopeJson: string): Promise<string> {
    const envelope = readEnvelope(envelopeJson, this.kind, this.keyScope)
    if (!await this.isAvailable()) throw unavailable()
    const bytes = Buffer.from(envelope.payloadBase64, 'base64')
    try {
      const frame = await this.bridge.decryptString(bytes)
      const plaintext = frame.slice(64)
      if (frame.slice(0, 64) !== digest(this.keyScope, plaintext)) throw decryptFailed()
      return plaintext
    } catch {
      if (!await this.isAvailable()) throw unavailable()
      throw decryptFailed()
    } finally {
      bytes.fill(0)
    }
  }
}
