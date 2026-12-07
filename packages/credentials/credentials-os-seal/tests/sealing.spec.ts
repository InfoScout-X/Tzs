// reuse-exempt: Tests exercise the S24 wire format, IPC boundary, and native Windows backend.
import { inspect } from 'node:util'
import { win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeDpapiRunner } from '../src/dpapi-native.ts'
import {
  ElectronSafeStorageBackend, isSealedEnvelope, parseSealedEnvelope, resolveOsSealBackend,
  sealRecord, UnavailableSealBackend, unsealRecord, Win32DpapiBackend, type DpapiRunner, type OsSealBackend,
} from '../src/index.ts'

const SECRET = 's24-unlogged-credential-密钥'
const E18 = 'OS_SEAL_UNAVAILABLE'
const E19 = 'OS_SEAL_DECRYPT_FAILED'

async function expectSafeError(operation: () => unknown, code: string, forbidden = SECRET): Promise<void> {
  let failure: unknown
  try {
    await operation()
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ code })
  expect(inspect(failure, { showHidden: true, depth: null })).not.toContain(forbidden)
  expect(failure).not.toHaveProperty('cause')
}

/** Reversible IPC stand-in that lets corrupted bytes reach the adapter's integrity check. */
function mockBridge() {
  return {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(Buffer.from(value, 'utf8').map(byte => byte ^ 0xff))),
    decryptString: vi.fn((value: Buffer) => Buffer.from(value.map(byte => byte ^ 0xff)).toString('utf8')),
  }
}

function corruptPayload(payload: string): string {
  const bytes = Buffer.from(payload, 'base64')
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1
  return bytes.toString('base64')
}

describe('sealed credential envelope', () => {
  it('accepts a canonical envelope, distinguishes legacy records, and reserves the format', async () => {
    const backend = new ElectronSafeStorageBackend(mockBridge())
    const legacy = { format: 'business-v1', backend: 'vendor', payloadBase64: SECRET, keyScope: 'app', sealedAt: 'pending' }
    expect(await unsealRecord(backend, legacy)).toBe(legacy)
    const envelope = await sealRecord(backend, legacy)
    expect(isSealedEnvelope(envelope)).toBe(true)
    expect(await sealRecord(backend, envelope)).toBe(envelope)
    expect(await unsealRecord(backend, envelope)).toEqual(legacy)
    expect(await unsealRecord(backend, JSON.stringify(envelope))).toEqual(legacy)

    for (const change of [
      { payloadBase64: '' }, { payloadBase64: 'YQ' }, { payloadBase64: 'YR==' },
      { payloadBase64: 'Y Q==' }, { format: 'tzs-os-sealed/v2' }, { format: undefined },
      { format: 'damaged' }, { keyScope: '' }, { sealedAt: '2026-02-30T00:00:00Z' },
      { backend: 'unavailable' }, { additional: SECRET },
    ]) {
      const tampered = { ...envelope, ...change }
      expect(isSealedEnvelope(tampered)).toBe(false)
      await expectSafeError(() => parseSealedEnvelope(tampered), E19)
      await expectSafeError(() => unsealRecord(backend, tampered), E19)
    }
    await expectSafeError(() => parseSealedEnvelope(SECRET), E19)
    await expectSafeError(() => unsealRecord(backend, SECRET), E19)
  })

  it('defaults to strict and reports explicit plaintext fallback', async () => {
    const backend = new UnavailableSealBackend()
    const record = { apiKey: SECRET }
    await expectSafeError(() => sealRecord(backend, record), E18)
    const onWarning = vi.fn()
    expect(await sealRecord(backend, record, { mode: 'warn-plaintext', onWarning })).toBe(record)
    expect(onWarning.mock.calls).toEqual([[E18]])

    const available = new ElectronSafeStorageBackend(mockBridge())
    const envelope = await sealRecord(available, record)
    await expectSafeError(() => unsealRecord(backend, envelope), E18)
    const malformedPlaintextBackend = {
      kind: available.kind,
      isAvailable: () => available.isAvailable(),
      seal: (value: string) => available.seal(value),
      unseal: async () => SECRET,
    } satisfies OsSealBackend
    await expectSafeError(() => unsealRecord(malformedPlaintextBackend, envelope), E19)
  })
})

describe('Electron safeStorage bridge', () => {
  it('round-trips and rejects tampering even when IPC succeeds', async () => {
    const bridge = mockBridge()
    const backend = new ElectronSafeStorageBackend(bridge, { keyScope: 'profile-a' })
    const envelope = parseSealedEnvelope(await backend.seal(SECRET))
    expect(envelope).toMatchObject({ backend: backend.kind, keyScope: 'profile-a' })
    const bridgeOutput = bridge.encryptString.mock.results[0]?.value as Buffer | undefined
    expect(bridgeOutput?.every(byte => byte === 0)).toBe(true)
    expect(await backend.unseal(JSON.stringify(envelope))).toBe(SECRET)
    expect(bridge.decryptString.mock.calls[0]?.[0].every(byte => byte === 0)).toBe(true)
    await expectSafeError(() => backend.unseal(JSON.stringify({
      ...envelope, payloadBase64: corruptPayload(envelope.payloadBase64),
    })), E19, envelope.payloadBase64)
    await expectSafeError(() => backend.unseal(JSON.stringify({ ...envelope, keyScope: 'other' })), E19)
  })

  it('handles disconnected IPC, errors, and the basic_text backend', async () => {
    const bridge = mockBridge()
    const backend = new ElectronSafeStorageBackend(bridge)
    const json = await backend.seal(SECRET)
    bridge.decryptString.mockImplementationOnce(() => { throw new Error(SECRET, { cause: SECRET }) })
    await expectSafeError(() => backend.unseal(json), E19)
    bridge.encryptString.mockImplementationOnce(() => { throw new Error(SECRET) })
    await expectSafeError(() => backend.seal(SECRET), E18)
    bridge.isEncryptionAvailable.mockImplementation(() => { throw new Error(SECRET) })
    expect(await backend.isAvailable()).toBe(false)
    await expectSafeError(() => backend.unseal(json), E18)
    const basicText = new ElectronSafeStorageBackend({ ...mockBridge(), getSelectedStorageBackend: () => 'basic_text' })
    expect(await basicText.isAvailable()).toBe(false)
  })
})

describe('Windows DPAPI', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('runs DPAPI as the current user, and detects tampering across instances', { timeout: 60_000 }, async ({ skip }) => {
    if (process.platform !== 'win32') skip()
    const backend = new Win32DpapiBackend({ keyScope: '凭据/DPAPI' })
    expect(await backend.isAvailable()).toBe(true)
    const json = await backend.seal(SECRET)
    const reopened = new Win32DpapiBackend({ keyScope: '凭据/DPAPI' })
    expect(await reopened.unseal(json)).toBe(SECRET)
    const envelope = parseSealedEnvelope(json)
    await expectSafeError(() => reopened.unseal(JSON.stringify({
      ...envelope, payloadBase64: corruptPayload(envelope.payloadBase64),
    })), E19, envelope.payloadBase64)
    const otherScope = new Win32DpapiBackend({ keyScope: 'other' })
    await expectSafeError(() => otherScope.unseal(JSON.stringify({ ...envelope, keyScope: 'other' })), E19)
  })


  it('reads and writes PowerShell envelopes through native CurrentUser DPAPI', { timeout: 60_000 }, async ({ skip }) => {
    if (process.platform !== 'win32') skip()
    const runNative = vi.fn(await createNativeDpapiRunner())
    const native = new Win32DpapiBackend({ keyScope: '凭据/DPAPI', runner: runNative })
    // Plain Vitest Node intentionally selects the existing Windows PowerShell path.
    const legacy = new Win32DpapiBackend({ keyScope: '凭据/DPAPI' })
    expect(await native.isAvailable()).toBe(true)
    for (const synthetic of [SECRET, '']) {
      const fromLegacy = await legacy.seal(synthetic)
      expect(await native.unseal(fromLegacy) === synthetic).toBe(true)
      const fromNative = await native.seal(synthetic)
      const { backend, keyScope } = parseSealedEnvelope(fromNative)
      expect({ backend, keyScope }).toEqual({ backend: 'win32-dpapi', keyScope: '凭据/DPAPI' })
      expect(await legacy.unseal(fromNative) === synthetic).toBe(true)
    }
    const envelope = parseSealedEnvelope(await legacy.seal(SECRET))
    const corrupt = JSON.stringify({ ...envelope, payloadBase64: corruptPayload(envelope.payloadBase64) })
    runNative.mockClear()
    await expectSafeError(() => native.unseal(corrupt), E19, envelope.payloadBase64)
    expect(runNative.mock.calls.length).toBe(1)

    const other = new Win32DpapiBackend({ keyScope: 'different-scope', runner: runNative })
    expect(await other.isAvailable()).toBe(true)
    await expectSafeError(() => other.unseal(JSON.stringify({ ...envelope, keyScope: 'different-scope' })), E19)
    const nativeFailure = new Win32DpapiBackend({ runner: async () => { throw new Error('synthetic failure') } })
    expect(await nativeFailure.isAvailable()).toBe(false)
    await expectSafeError(() => sealRecord(nativeFailure, { value: SECRET }), E18)
  })

  it('keeps input in stdin, suppresses stderr, and never invokes PowerShell on Linux', async () => {
    for (const key of Object.keys(process.env)) {
      if (['appdata', 'homepath'].includes(key.toLowerCase())) vi.stubEnv(key, undefined)
    }
    vi.stubEnv('aPpDaTa', 's24-test-appdata')
    vi.stubEnv('OPENAI_API_KEY', 's24-test-openai-key')
    vi.stubEnv('TZS_TEST_BUSINESS_KEY', 's24-test-business-key')
    const keyScope = 's24-local-entropy'
    const outputBuffers: Buffer[] = []
    const runner = vi.fn<DpapiRunner>(async (_exe, _args, _opts, stdin) => {
      const request = JSON.parse(stdin.toString('utf8')) as { operation: string; payloadBase64: string; entropyBase64: string }
      expect(Buffer.from(request.entropyBase64, 'base64').toString('utf8')).toBe(keyScope)
      const result = Buffer.from(request.operation === 'protect' ? Buffer.from('mock-cipher').toString('base64') : request.payloadBase64)
      const stdout = Buffer.from(JSON.stringify(result.toString()))
      outputBuffers.push(stdout)
      return stdout
    })
    const offPlatform = new Win32DpapiBackend({ platform: 'linux', runner, keyScope })
    expect(await offPlatform.isAvailable()).toBe(false)
    await expectSafeError(() => offPlatform.seal(SECRET), E18)
    expect(runner).not.toHaveBeenCalled()

    const backend = new Win32DpapiBackend({ platform: 'win32', runner, keyScope })
    const json = await backend.seal(SECRET)
    expect(runner).toHaveBeenCalledTimes(2)
    const call = runner.mock.calls[1]
    expect(win32.basename(call?.[0] ?? '')).toBe('powershell.exe')
    expect(call?.[1].slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
    expect(call?.[2]).toMatchObject({ shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const allowedEnv = [
      'SystemRoot', 'WINDIR', 'SystemDrive', 'ComSpec', 'USERPROFILE', 'APPDATA',
      'LOCALAPPDATA', 'TEMP', 'TMP', 'HOMEDRIVE', 'HOMEPATH', 'PATHEXT', 'PSModulePath',
    ]
    const definedNames = new Set(Object.keys(process.env).map(key => key.toLowerCase()))
    expect(Object.keys(call?.[2].env ?? {}).sort()).toEqual(allowedEnv.filter(key => definedNames.has(key.toLowerCase())).sort())
    expect(call?.[2].env?.['APPDATA']).toBe('s24-test-appdata')
    expect(call?.[2].env).not.toHaveProperty('HOMEPATH')
    expect(call?.[2].env).not.toHaveProperty('OPENAI_API_KEY')
    expect(call?.[2].env).not.toHaveProperty('TZS_TEST_BUSINESS_KEY')
    for (const sensitive of [SECRET, keyScope, Buffer.from(SECRET).toString('base64'), Buffer.from(keyScope).toString('base64')]) {
      expect(inspect(call?.slice(0, 3), { depth: null })).not.toContain(sensitive)
    }
    expect(call?.[3].every(byte => byte === 0)).toBe(true)
    expect(outputBuffers.every(bytes => bytes.every(byte => byte === 0))).toBe(true)
    runner.mockRejectedValueOnce(new Error(SECRET, { cause: SECRET }))
    await expectSafeError(() => backend.unseal(json), E19)
    runner.mockRejectedValueOnce(new Error(SECRET, { cause: SECRET }))
    await expectSafeError(() => backend.seal(SECRET), E18)
  })

  it('resolves Electron first, then DPAPI, then unavailable', async () => {
    const runner = vi.fn<DpapiRunner>(async () => Buffer.from('"YQ=="'))
    const safeStorage = mockBridge()
    expect((await resolveOsSealBackend({ safeStorage, platform: 'win32', runner })).kind).toBe('electron-safe-storage')
    expect(runner).not.toHaveBeenCalled()
    safeStorage.isEncryptionAvailable.mockReturnValue(false)
    expect((await resolveOsSealBackend({ safeStorage, platform: 'win32', runner })).kind).toBe('win32-dpapi')
    expect((await resolveOsSealBackend({ safeStorage, platform: 'linux', runner })).kind).toBe('unavailable')
    runner.mockRejectedValueOnce(new Error(SECRET))
    expect((await resolveOsSealBackend({ platform: 'win32', runner })).kind).toBe('unavailable')
  })
})
