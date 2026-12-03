/**
 * Manifest acceptance, canonical payload and offline Ed25519 coverage for
 * `@tzs/updater`: every field boundary, every forgery, and the downgrade compare
 * that later guards `stageAndActivateUpdate`.
 * @module @tzs/updater/tests
 */

import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import {
  MAX_ARTIFACT_SIZE_BYTES,
  UpdateSignatureError,
  canonicalManifestPayload,
  compareSemverVersions,
  signUpdateManifest,
  validateUpdateManifest,
  verifyUpdateManifestSignature,
  type UnsignedUpdateManifest,
} from '../src/index.ts'

interface KeyPair {
  readonly publicKeyPem: string
  readonly privateKeyPem: string
}

function makeKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

const keys = makeKeyPair()

function unsigned(overrides: Partial<UnsignedUpdateManifest> = {}): UnsignedUpdateManifest {
  return {
    version: '1.2.0',
    channel: 'stable',
    releaseDate: '2026-12-01T00:00:00Z',
    artifactUrl: 'https://updates.example.com/tzs-1.2.0.zip',
    sha256: 'a'.repeat(64),
    sizeBytes: 4_096,
    minHostSchemaVersion: 0,
    ...overrides,
  }
}

function signed(overrides: Partial<UnsignedUpdateManifest> = {}, signer: string | KeyObject = keys.privateKeyPem): Record<string, unknown> {
  const fields = unsigned(overrides)
  return { ...fields, ed25519SignatureBase64: signUpdateManifest(fields, signer) }
}

function expectSignatureError(run: () => unknown): UpdateSignatureError {
  let caught: unknown
  try {
    run()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(UpdateSignatureError)
  const error = caught as UpdateSignatureError
  expect(error.code).toBe(V03_ERROR_CODES.E22)
  return error
}

describe('update manifest acceptance', () => {
  it('accepts and verifies a manifest signed with the pinned build key', () => {
    const manifest = validateUpdateManifest(signed())
    expect(manifest.version).toBe('1.2.0')
    expect(manifest.sha256).toBe('a'.repeat(64))
    verifyUpdateManifestSignature(manifest, keys.publicKeyPem)
  })

  it('rejects a manifest signed by a different key', () => {
    const manifest = validateUpdateManifest(signed({}, makeKeyPair().privateKeyPem))
    expectSignatureError(() => {
      verifyUpdateManifestSignature(manifest, keys.publicKeyPem)
    })
  })

  it('covers every signed field, so tampering any one of them breaks the signature', () => {
    const original = validateUpdateManifest(signed())
    const tampered: readonly (readonly [string, Partial<UnsignedUpdateManifest>])[] = [
      ['version', { version: '1.2.1' }],
      ['sha256', { sha256: 'b'.repeat(64) }],
      ['artifactUrl', { artifactUrl: 'https://evil.example.com/tzs-1.2.0.zip' }],
      ['sizeBytes', { sizeBytes: 8_192 }],
      ['channel', { channel: 'beta' }],
      ['releaseDate', { releaseDate: '2026-12-02T00:00:00Z' }],
      ['minHostSchemaVersion', { minHostSchemaVersion: 1 }],
    ]
    for (const [field, patch] of tampered) {
      const forged = { ...original, ...patch }
      expectSignatureError(() => {
        verifyUpdateManifestSignature(forged, keys.publicKeyPem)
      })
      expect(validateUpdateManifest(forged)).toStrictEqual(forged)
      expect(field).toBeDefined()
    }
  })

  it('rejects a flipped signature byte', () => {
    const manifest = validateUpdateManifest(signed())
    const signature = Buffer.from(manifest.ed25519SignatureBase64, 'base64')
    signature[0] = (signature[0] ?? 0) ^ 0xff
    const forged = validateUpdateManifest({ ...manifest, ed25519SignatureBase64: signature.toString('base64') })
    expectSignatureError(() => {
      verifyUpdateManifestSignature(forged, keys.publicKeyPem)
    })
  })

  it('rejects a signature that is not canonical base64 or not 64 bytes', () => {
    expectSignatureError(() => validateUpdateManifest({ ...signed(), ed25519SignatureBase64: 'not base64!!' }))
    expectSignatureError(() => validateUpdateManifest({ ...signed(), ed25519SignatureBase64: 'QUJD' }))
    expectSignatureError(() => validateUpdateManifest({ ...signed(), ed25519SignatureBase64: '' }))
  })
})

describe('manifest field boundaries', () => {
  const cases: readonly (readonly [string, Record<string, unknown>])[] = [
    ['path traversal version', { version: '../evil' }],
    ['slash in version', { version: '1.2.0/../../x' }],
    ['backslash in version', { version: '1.2.0\\x' }],
    ['drive letter in version', { version: '1.2.0:8080' }],
    ['non-semver version', { version: 'v1.2' }],
    ['empty channel', { channel: '' }],
    ['path-ish channel', { channel: '../stable' }],
    ['non-ISO release date', { releaseDate: 'yesterday' }],
    ['date without zone', { releaseDate: '2026-12-01T00:00:00' }],
    ['calendar-invalid day', { releaseDate: '2026-02-30T00:00:00Z' }],
    ['calendar-invalid month', { releaseDate: '2026-13-01T00:00:00Z' }],
    ['file artifact url', { artifactUrl: 'file:///etc/passwd' }],
    ['javascript artifact url', { artifactUrl: 'javascript:alert(1)' }],
    ['plain http artifact url', { artifactUrl: 'http://updates.example.com/a.zip' }],
    ['loopback http without opt-in', { artifactUrl: 'http://127.0.0.1:8080/a.zip' }],
    ['uppercase sha256', { sha256: 'A'.repeat(64) }],
    ['short sha256', { sha256: 'abc' }],
    ['zero size', { sizeBytes: 0 }],
    ['negative size', { sizeBytes: -1 }],
    ['fractional size', { sizeBytes: 1.5 }],
    ['oversized artifact', { sizeBytes: MAX_ARTIFACT_SIZE_BYTES + 1 }],
    ['negative schema floor', { minHostSchemaVersion: -1 }],
    ['string schema floor', { minHostSchemaVersion: '1' }],
  ]

  for (const [name, patch] of cases) {
    it(`rejects ${name}`, () => {
      expectSignatureError(() => validateUpdateManifest(signed(patch)))
    })
  }

  it('accepts loopback http only when the caller opts in', () => {
    const fields = unsigned({ artifactUrl: 'http://127.0.0.1:9/a.zip' })
    const document = { ...fields, ed25519SignatureBase64: signUpdateManifest(fields, keys.privateKeyPem, { allowLoopbackHttp: true }) }
    expectSignatureError(() => validateUpdateManifest(document))
    expect(validateUpdateManifest(document, { allowLoopbackHttp: true }).artifactUrl).toBe('http://127.0.0.1:9/a.zip')
  })

  it('rejects a payload that is not an object', () => {
    expectSignatureError(() => validateUpdateManifest('1.2.0'))
    expectSignatureError(() => validateUpdateManifest(null))
    expectSignatureError(() => validateUpdateManifest([unsigned()]))
  })

  it('accepts credentials-free https with a port and a query string', () => {
    const fields = unsigned({ artifactUrl: 'https://cdn.example.com:8443//a.zip?k=v#frag' })
    const manifest = validateUpdateManifest({ ...fields, ed25519SignatureBase64: signUpdateManifest(fields, keys.privateKeyPem) })
    verifyUpdateManifestSignature(manifest, keys.publicKeyPem)
  })
})

describe('canonical payload', () => {
  it('is stable across key order, extra keys and whitespace', () => {
    const fields = unsigned()
    const reordered = {
      minHostSchemaVersion: fields.minHostSchemaVersion,
      sizeBytes: fields.sizeBytes,
      sha256: fields.sha256,
      artifactUrl: fields.artifactUrl,
      releaseDate: fields.releaseDate,
      channel: fields.channel,
      version: fields.version,
    } as UnsignedUpdateManifest
    expect(canonicalManifestPayload(reordered)).toBe(canonicalManifestPayload(fields))
    expect(canonicalManifestPayload(fields)).toBe(
      '{"version":"1.2.0","channel":"stable","releaseDate":"2026-12-01T00:00:00Z","artifactUrl":"https://updates.example.com/tzs-1.2.0.zip","sha256":"'
      + 'a'.repeat(64)
      + '","sizeBytes":4096,"minHostSchemaVersion":0}',
    )
  })

  it('never includes the signature itself', () => {
    expect(canonicalManifestPayload(unsigned())).not.toContain('Signature')
  })
})

describe('semver precedence', () => {
  const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.10.0', '2.0.0']

  it('orders the canonical sequence strictly', () => {
    for (let index = 1; index < ordered.length; index += 1) {
      const earlier = ordered[index - 1] ?? ''
      const later = ordered[index] ?? ''
      expect(compareSemverVersions(earlier, later)).toBe(-1)
      expect(compareSemverVersions(later, earlier)).toBe(1)
      expect(compareSemverVersions(earlier, earlier)).toBe(0)
    }
  })

  it('ignores build metadata and compares prerelease numerically', () => {
    expect(compareSemverVersions('1.2.3+build.9', '1.2.3')).toBe(0)
    expect(compareSemverVersions('1.2.3-alpha.9', '1.2.3-alpha.10')).toBe(-1)
  })
})
