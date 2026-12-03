// reuse-exempt: Shell-side wiring assertions; the S24 backend logic itself is covered by the package's own tests.
/**
 * S24 — the Shell's sealed-credential channels.
 *
 * The Electron module is not loaded here: the channels take a `SafeStorageLike`
 * seam, so a fake keychain proves the round trip, the E18 refusal, and the
 * sender gate without an Electron binary.
 */
import { describe, expect, it, vi } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts/src/v03-errors.ts'
import {
  MAX_SEALED_INPUT_BYTES,
  SEALED_CREDENTIAL_CHANNELS,
  createElectronSafeStorageBridge,
  createSealedCredentialChannels,
  type SenderIdentity,
  type SafeStorageLike,
} from '../src/safe-storage-bridge.ts'

/** A keychain that reverses itself, standing in for the OS backend. */
function fakeStorage(available = true): SafeStorageLike & { readonly calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => {
      calls.push('encrypt')
      return Buffer.from(plainText, 'utf8')
    },
    decryptString: (encrypted: Buffer) => {
      calls.push('decrypt')
      return encrypted.toString('utf8')
    },
  }
}

const trusted: SenderIdentity = { windowId: 7, url: 'http://127.0.0.1:5173/tickets', isMainFrame: true }

function channels(storage: SafeStorageLike, isTrusted = true) {
  return createSealedCredentialChannels({ storage, isTrustedSender: (sender) => isTrusted && sender.isMainFrame })
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined
}

describe('sealed credential channels', () => {
  it('round-trips one value through the bridge without leaking the plaintext into the envelope', async () => {
    const sealed = channels(fakeStorage())
    const result = await sealed.seal(trusted, { value: 'sk-live-1234', keyScope: 'provider:openai' })
    expect(result.sealed).not.toContain('sk-live-1234')
    expect(JSON.parse(result.sealed)).toMatchObject({ format: 'tzs-os-sealed/v1', backend: 'electron-safe-storage', keyScope: 'provider:openai' })
    await expect(sealed.unseal(trusted, { sealed: result.sealed, keyScope: 'provider:openai' })).resolves.toEqual({ value: 'sk-live-1234' })
  })

  it('reports available: false and throws E18 instead of pretending to encrypt', async () => {
    const sealed = channels(fakeStorage(false))
    await expect(sealed.status(trusted)).resolves.toEqual({ available: false })
    await expect(sealed.seal(trusted, { value: 'secret' })).rejects.toSatisfy((error: unknown) => errorCode(error) === V03_ERROR_CODES.E18)
  })

  it('refuses a sender the Shell did not vouch for before touching the keychain', async () => {
    const storage = fakeStorage()
    const sealed = channels(storage, false)
    await expect(sealed.status(trusted)).rejects.toThrow('Sealed credentials are unavailable to this page')
    expect(storage.calls).toEqual([])
  })

  it('rejects an empty value, an oversized value and a missing envelope', async () => {
    const sealed = channels(fakeStorage())
    await expect(sealed.seal(trusted, { value: '' })).rejects.toThrow('needs a plaintext value')
    await expect(sealed.seal(trusted, { value: 'x'.repeat(MAX_SEALED_INPUT_BYTES + 1) })).rejects.toThrow('too large')
    await expect(sealed.unseal(trusted, {})).rejects.toThrow('needs an envelope')
  })

  it('detects a tampered envelope as E19 rather than returning garbage', async () => {
    const sealed = channels(fakeStorage())
    const { sealed: envelope } = await sealed.seal(trusted, { value: 'right-value' })
    const tampered = JSON.parse(envelope) as { payloadBase64: string }
    tampered.payloadBase64 = Buffer.from('forged-value', 'utf8').toString('base64')
    await expect(sealed.unseal(trusted, { sealed: JSON.stringify(tampered) }))
      .rejects.toSatisfy((error: unknown) => errorCode(error) === V03_ERROR_CODES.E19)
  })
})

describe('createElectronSafeStorageBridge', () => {
  it('copies the ciphertext out and wipes the Buffer Electron handed back', () => {
    const returned = Buffer.from('ciphertext', 'utf8')
    const wipe = vi.spyOn(returned, 'fill')
    const bridge = createElectronSafeStorageBridge({
      isEncryptionAvailable: () => true,
      encryptString: () => returned,
      decryptString: (encrypted: Buffer) => encrypted.toString('utf8'),
    })
    expect(bridge.encryptString('x')).toEqual(Uint8Array.from(Buffer.from('ciphertext', 'utf8')))
    expect(wipe).toHaveBeenCalledWith(0)
  })

  it('omits getSelectedStorageBackend when the platform does not expose it', () => {
    const bridge = createElectronSafeStorageBridge(fakeStorage())
    expect(bridge.getSelectedStorageBackend).toBeUndefined()
  })

  it('keeps the channel names stable', () => {
    expect(SEALED_CREDENTIAL_CHANNELS).toEqual({
      status: 'tzs:sealed-credential-status',
      seal: 'tzs:sealed-credential-seal',
      unseal: 'tzs:sealed-credential-unseal',
    })
  })
})
