/**
 * Streaming download and the A/B install transaction, driven by a real loopback
 * HTTP origin: the happy path, every byte-level forgery, and the policy guards
 * that stop a downgrade or a disabled version from ever reaching a slot.
 * @module @tzs/updater/tests/install
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import {
  UpdatePolicyError,
  UpdateSignatureError,
  UpdateStateError,
  activateStagedUpdate,
  readUpdaterState,
  stageAndActivateUpdate,
  updaterPaths,
} from '../src/index.ts'
import {
  dropStateDir,
  makeKeys,
  makeStateDir,
  manifestFields,
  serveBody,
  signManifest,
  startLoopbackServer,
  type LoopbackServer,
  type TestKeys,
} from './helpers.ts'

const BODY = Buffer.from('tzs-updater-payload-0123456789', 'utf8')
const BODY_SHA = createHash('sha256').update(BODY).digest('hex')
const HOST = { currentVersion: '1.0.0', hostSchemaVersion: 1 } as const

let stateDir: string
let server: LoopbackServer | undefined
let keys: TestKeys

beforeEach(async () => {
  stateDir = await makeStateDir()
  keys = makeKeys()
})

afterEach(async () => {
  await server?.close()
  server = undefined
  await dropStateDir(stateDir)
})

async function serve(body: Uint8Array = BODY): Promise<LoopbackServer> {
  const started = await startLoopbackServer(serveBody(body))
  server = started
  return started
}

function intactManifest(origin: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return signManifest(
    manifestFields({
      artifactUrl: `${origin}/artifact.bin`,
      sha256: BODY_SHA,
      sizeBytes: BODY.byteLength,
      ...overrides,
    }),
    keys,
  )
}

async function run(manifest: Record<string, unknown>): Promise<Awaited<ReturnType<typeof stageAndActivateUpdate>>> {
  return stageAndActivateUpdate({
    stateDir,
    manifest,
    publicKeyPem: keys.publicKeyPem,
    host: HOST,
    allowLoopbackHttp: true,
    timeoutMs: 5_000,
  })
}

async function stagingEntries(): Promise<string[]> {
  const { stagingDir } = updaterPaths(stateDir)
  if (!existsSync(stagingDir)) return []
  return readdir(stagingDir)
}

describe('streaming install', () => {
  it('lands a proved artifact in the idle slot and flips the active one', async () => {
    const origin = (await serve()).origin
    const result = await run(intactManifest(origin))

    expect(result.activeSlot).toBe('B')
    expect(result.version).toBe('1.2.0')

    const { slotsDir, statePath } = updaterPaths(stateDir)
    expect(await readFile(join(slotsDir, 'B', '1.2.0.bin'))).toEqual(BODY)
    expect(await stagingEntries()).toEqual([])

    const state = await readUpdaterState(stateDir)
    expect(state.activeSlot).toBe('B')
    expect(state.pendingVerification).toBe(true)
    expect(state.bootAttempts).toBe(0)
    expect(state.slots.A).toBeUndefined()
    expect(state.slots.B?.sha256).toBe(BODY_SHA)
    expect(JSON.parse(await readFile(statePath, 'utf8'))).toMatchObject({ activeSlot: 'B', pendingVerification: true })
  })

  it('leaves the healthy A slot byte-identical across an upgrade', async () => {
    const { slotsDir } = updaterPaths(stateDir)
    await mkdir(join(slotsDir, 'A'), { recursive: true })
    await writeFile(join(slotsDir, 'A', '1.0.0.bin'), 'healthy-build')
    await mkdir(updaterPaths(stateDir).root, { recursive: true })
    await writeFile(
      updaterPaths(stateDir).statePath,
      JSON.stringify({
        activeSlot: 'A',
        slots: { A: { version: '1.0.0', artifactPath: 'slots/A/1.0.0.bin', sha256: 'c'.repeat(64), installedAt: '2026-11-30T00:00:00.000Z' } },
        pendingVerification: false,
        bootAttempts: 0,
        blacklistedVersions: [],
      }),
    )

    const origin = (await serve()).origin
    await run(intactManifest(origin))

    expect(await readFile(join(slotsDir, 'A', '1.0.0.bin'), 'utf8')).toBe('healthy-build')
    const state = await readUpdaterState(stateDir)
    expect(state.slots.A?.version).toBe('1.0.0')
    expect(state.slots.B?.version).toBe('1.2.0')
  })
})

describe('byte-level forgery', () => {
  it('aborts on a single flipped artifact byte, removes the temp file and leaves state.json absent', async () => {
    const tampered = Buffer.from(BODY)
    tampered[0] = (tampered[0] ?? 0) ^ 0xff
    const origin = (await serve(tampered)).origin

    let caught: unknown
    try {
      await run(intactManifest(origin))
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(UpdateSignatureError)
    expect((caught as UpdateSignatureError).code).toBe(V03_ERROR_CODES.E22)
    expect(await stagingEntries()).toEqual([])
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
    expect(existsSync(join(updaterPaths(stateDir).slotsDir, 'B'))).toBe(false)
  })

  it('aborts a body longer than sizeBytes mid-transfer and cleans up', async () => {
    const flood = Buffer.alloc(64 * 1024, 0x61)
    const started = await startLoopbackServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      // Chunked so only the running byte count can catch the oversize body.
      for (let index = 0; index < 4; index += 1) response.write(flood)
      response.end()
    })
    server = started

    let caught: unknown
    try {
      await run(intactManifest(started.origin, { sha256: 'd'.repeat(64), sizeBytes: 1_024 }))
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(UpdateSignatureError)
    expect((caught as UpdateSignatureError).code).toBe(V03_ERROR_CODES.E22)
    expect((caught as UpdateSignatureError).message).toContain('exceeded the promised')
    expect(await stagingEntries()).toEqual([])
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
  })

  it('aborts a truncated body whose length disagrees with sizeBytes', async () => {
    const origin = (await serve(BODY.subarray(0, 8))).origin

    await expect(run(intactManifest(origin))).rejects.toBeInstanceOf(UpdateSignatureError)
    expect(await stagingEntries()).toEqual([])
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
  })

  it('rejects an artifact URL that redirects away', async () => {
    const started = await startLoopbackServer((_request, response) => {
      response.writeHead(302, { location: 'https://evil.example.com/a.zip' })
      response.end()
    })
    server = started

    await expect(run(intactManifest(started.origin))).rejects.toThrow()
    expect(await stagingEntries()).toEqual([])
  })
})

describe('policy guards', () => {
  it('refuses a downgrade before touching the network', async () => {
    const origin = (await serve()).origin
    const older = signManifest(
      manifestFields({ artifactUrl: `${origin}/artifact.bin`, sha256: BODY_SHA, sizeBytes: BODY.byteLength, version: '0.9.0' }),
      keys,
    )

    const error = await run(older).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UpdatePolicyError)
    expect((error as UpdatePolicyError).reason).toBe('downgrade')
    expect(server?.requests).toEqual([])
  })

  it('refuses a version that needs a newer host schema', async () => {
    const origin = (await serve()).origin
    const ahead = signManifest(
      manifestFields({
        artifactUrl: `${origin}/artifact.bin`,
        sha256: BODY_SHA,
        sizeBytes: BODY.byteLength,
        minHostSchemaVersion: 7,
      }),
      keys,
    )

    const error = await run(ahead).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UpdatePolicyError)
    expect((error as UpdatePolicyError).reason).toBe('host-schema')
  })

  it('refuses a blacklisted version without downloading it again', async () => {
    await mkdir(updaterPaths(stateDir).root, { recursive: true })
    await writeFile(
      updaterPaths(stateDir).statePath,
      JSON.stringify({
        activeSlot: 'A',
        slots: {},
        pendingVerification: false,
        bootAttempts: 0,
        blacklistedVersions: ['1.2.0'],
      }),
    )
    const origin = (await serve()).origin

    const error = await run(intactManifest(origin)).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UpdatePolicyError)
    expect((error as UpdatePolicyError).reason).toBe('blacklisted')
    expect(server?.requests).toEqual([])
    expect(await readUpdaterState(stateDir)).toMatchObject({ blacklistedVersions: ['1.2.0'], pendingVerification: false })
  })

  it('refuses file:// and path-traversal manifests', async () => {
    const origin = (await serve()).origin
    // Patched after signing: the field guards must fire on their own.
    const fileUrl = { ...intactManifest(origin), artifactUrl: 'file:///etc/passwd' }
    const traversal = { ...intactManifest(origin), version: '../evil' }

    await expect(run(fileUrl)).rejects.toBeInstanceOf(UpdateSignatureError)
    await expect(run(traversal)).rejects.toBeInstanceOf(UpdateSignatureError)
    expect(server?.requests).toEqual([])
  })

  it('refuses a manifest signed by a key the Host does not trust', async () => {
    const origin = (await serve()).origin
    const forged = signManifest(
      manifestFields({ artifactUrl: `${origin}/artifact.bin`, sha256: BODY_SHA, sizeBytes: BODY.byteLength }),
      makeKeys(),
    )

    await expect(run(forged)).rejects.toBeInstanceOf(UpdateSignatureError)
    expect(server?.requests).toEqual([])
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
  })
})

describe('healthy fallback protection', () => {
  it('refuses a second install while the first is still pending verification', async () => {
    const { slotsDir } = updaterPaths(stateDir)
    await mkdir(join(slotsDir, 'A'), { recursive: true })
    await writeFile(join(slotsDir, 'A', '1.0.0.bin'), 'healthy-build')

    const origin = (await serve()).origin
    await run(intactManifest(origin))

    const second = await run(intactManifest(origin, { version: '1.3.0' })).catch((caught: unknown) => caught)
    expect(second).toBeInstanceOf(UpdatePolicyError)
    expect((second as UpdatePolicyError).reason).toBe('pending-verification')
    // The retry never reached the network, and the fallback slot is untouched.
    expect(server?.requests).toHaveLength(1)
    expect(await readFile(join(slotsDir, 'A', '1.0.0.bin'), 'utf8')).toBe('healthy-build')
    expect((await readUpdaterState(stateDir)).activeSlot).toBe('B')
  })

  it('refuses a staged version that bypassed the manifest guard', async () => {
    const { stagingDir } = updaterPaths(stateDir)
    await mkdir(stagingDir, { recursive: true })
    const tmpPath = join(stagingDir, 'handmade.tmp')
    await writeFile(tmpPath, BODY)

    const error = await activateStagedUpdate({
      stateDir,
      staged: { version: '../evil', sha256: BODY_SHA, path: tmpPath },
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(UpdateSignatureError)
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
  })
})

describe('link escapes', () => {
  it('refuses a staging directory reached through a link', async () => {
    const { root } = updaterPaths(stateDir)
    const outside = join(stateDir, 'outside')
    await mkdir(root, { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, updaterPaths(stateDir).stagingDir, 'junction')
    const origin = (await serve()).origin

    await expect(run(intactManifest(origin))).rejects.toBeInstanceOf(UpdateStateError)
    expect(await readdir(outside)).toEqual([])
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
  })

  it('refuses a slot directory reached through a link', async () => {
    const { root, stagingDir, slotsDir } = updaterPaths(stateDir)
    const outside = join(stateDir, 'outside')
    await mkdir(root, { recursive: true })
    await mkdir(stagingDir, { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, slotsDir, 'junction')
    const origin = (await serve()).origin

    await expect(run(intactManifest(origin))).rejects.toBeInstanceOf(UpdateStateError)
    expect(await readdir(outside)).toEqual([])
    expect(await readdir(stagingDir)).toEqual([])
    expect(existsSync(updaterPaths(stateDir).statePath)).toBe(false)
  })
})
