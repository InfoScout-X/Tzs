/**
 * The `UpdateBootGuardPort` state machine: one failure is a retry, two are a
 * rollback, and a promoted or normally-exited build is never rolled back —
 * the `SYS-23` guarantee. Also covers concurrent state writes and the paths
 * that must refuse to leave `<stateDir>/updater`.
 * @module @tzs/updater/tests/boot-guard
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import {
  BOOT_VERIFICATION_WINDOW_MS,
  MAX_BOOT_ATTEMPTS,
  UpdateRollbackError,
  UpdateStateError,
  createUpdateBootGuard,
  evaluateBootHealthTimer,
  readUpdaterState,
  resolveSlotArtifactPath,
  stageAndActivateUpdate,
  updaterPaths,
  type UpdateRollbackEvent,
  type UpdateBootGuard,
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

const BODY = Buffer.from('tzs-updater-boot-payload', 'utf8')
const BODY_SHA = createHash('sha256').update(BODY).digest('hex')

let stateDir: string
let guard: UpdateBootGuard
let keys: TestKeys
let server: LoopbackServer | undefined

beforeEach(async () => {
  stateDir = await makeStateDir()
  keys = makeKeys()
  guard = createUpdateBootGuard({ stateDir })
})

afterEach(async () => {
  await server?.close()
  server = undefined
  await dropStateDir(stateDir)
})

async function seedHealthySlotA(version = '1.0.0'): Promise<void> {
  const { root, statePath, slotsDir } = updaterPaths(stateDir)
  await mkdir(join(slotsDir, 'A'), { recursive: true })
  await writeFile(join(slotsDir, 'A', `${version}.bin`), 'healthy-build')
  await mkdir(root, { recursive: true })
  await writeFile(
    statePath,
    JSON.stringify({
      activeSlot: 'A',
      slots: {
        A: {
          version,
          artifactPath: `slots/A/${version}.bin`,
          sha256: 'c'.repeat(64),
          installedAt: '2026-11-30T00:00:00.000Z',
        },
      },
      pendingVerification: false,
      bootAttempts: 0,
      blacklistedVersions: [],
    }),
  )
}

async function installUpdate(version = '1.2.0'): Promise<void> {
  const started = await startLoopbackServer(serveBody(BODY))
  server = started
  await stageAndActivateUpdate({
    stateDir,
    manifest: signManifest(
      manifestFields({
        version,
        artifactUrl: `${started.origin}/artifact.bin`,
        sha256: BODY_SHA,
        sizeBytes: BODY.byteLength,
      }),
      keys,
    ),
    publicKeyPem: keys.publicKeyPem,
    host: { currentVersion: '1.0.0', hostSchemaVersion: 1 },
    allowLoopbackHttp: true,
  })
  await started.close()
  server = undefined
}

describe('activation', () => {
  it('puts a verified update on probation in the idle slot', async () => {
    await seedHealthySlotA()
    await installUpdate()

    const state = await guard.readActiveSlotState()
    expect(state).toStrictEqual({
      activeSlot: 'B',
      pendingVerification: true,
      bootAttempts: 0,
      version: '1.2.0',
    })
  })

  it('reports the untouched A slot before any update', async () => {
    await seedHealthySlotA()
    await expect(guard.readActiveSlotState()).resolves.toStrictEqual({
      activeSlot: 'A',
      pendingVerification: false,
      bootAttempts: 0,
      version: '1.0.0',
    })
  })
})

describe('rollback state machine', () => {
  it('counts the first abnormal boot as a retry and does not roll back', async () => {
    await seedHealthySlotA()
    await installUpdate()

    await expect(guard.recordBootFailureAndMaybeRollback()).resolves.toStrictEqual({})

    const state = await guard.readActiveSlotState()
    expect(state.activeSlot).toBe('B')
    expect(state.pendingVerification).toBe(true)
    expect(state.bootAttempts).toBe(1)
    expect(existsSync(join(updaterPaths(stateDir).slotsDir, 'B', '1.2.0.bin'))).toBe(true)
  })

  it('rolls back to the healthy slot on the second abnormal boot', async () => {
    const events: UpdateRollbackEvent[] = []
    guard = createUpdateBootGuard({ stateDir, onRollback: (event) => events.push(event) })
    await seedHealthySlotA()
    await installUpdate()

    await guard.recordBootFailureAndMaybeRollback()
    const outcome = await guard.recordBootFailureAndMaybeRollback()

    expect(outcome).toStrictEqual({ rolledBackTo: 'A', disabledVersion: '1.2.0' })
    const state = await guard.readActiveSlotState()
    expect(state).toStrictEqual({ activeSlot: 'A', pendingVerification: false, bootAttempts: 0, version: '1.0.0' })

    const persisted = await readUpdaterState(stateDir)
    expect(persisted.blacklistedVersions).toStrictEqual(['1.2.0'])
    expect(persisted.slots.B).toBeUndefined()
    expect(persisted.lastRollback).toMatchObject({
      fromVersion: '1.2.0',
      toVersion: '1.0.0',
      rolledBackTo: 'A',
    })
    expect(existsSync(join(updaterPaths(stateDir).slotsDir, 'B', '1.2.0.bin'))).toBe(false)

    expect(events).toHaveLength(1)
    expect(events[0]?.code).toBe(V03_ERROR_CODES.E23)
    expect(events[0]?.disabledVersion).toBe('1.2.0')
    expect(events[0]?.restoredVersion).toBe('1.0.0')
    expect(events[0]?.abandonedSlot).toBe('B')
    expect(events[0]?.activeSlot).toBe('A')
  })

  it('offers `UpdateRollbackError` with E23 for callers that prefer to throw', async () => {
    const guardWithThrow = createUpdateBootGuard({
      stateDir,
      onRollback: (event) => {
        throw new UpdateRollbackError(event)
      },
    })
    await seedHealthySlotA()
    await installUpdate()

    await guardWithThrow.recordBootFailureAndMaybeRollback()
    // The reporter throws, but the rollback already committed and must stand.
    await guardWithThrow.recordBootFailureAndMaybeRollback()

    const state = await readUpdaterState(stateDir)
    expect(state.activeSlot).toBe('A')
    expect(state.blacklistedVersions).toStrictEqual(['1.2.0'])
    const error = new UpdateRollbackError({
      code: V03_ERROR_CODES.E23,
      disabledVersion: '1.2.0',
      activeSlot: 'A',
      abandonedSlot: 'B',
      at: '2026-12-03T00:00:00.000Z',
    })
    expect(error.code).toBe(V03_ERROR_CODES.E23)
    expect(error).toBeInstanceOf(UpdateRollbackError)
  })

  it('refuses to reinstall the version it just disabled', async () => {
    await seedHealthySlotA()
    await installUpdate()
    await guard.recordBootFailureAndMaybeRollback()
    await guard.recordBootFailureAndMaybeRollback()

    const started = await startLoopbackServer(serveBody(BODY))
    server = started
    const retry = stageAndActivateUpdate({
      stateDir,
      manifest: signManifest(
        manifestFields({
          version: '1.2.0',
          artifactUrl: `${started.origin}/artifact.bin`,
          sha256: BODY_SHA,
          sizeBytes: BODY.byteLength,
        }),
        keys,
      ),
      publicKeyPem: keys.publicKeyPem,
      host: { currentVersion: '1.0.0', hostSchemaVersion: 1 },
      allowLoopbackHttp: true,
    })

    await expect(retry).rejects.toMatchObject({ code: 'UPDATE_POLICY_REJECTED', reason: 'blacklisted' })
    expect(started.requests).toEqual([])
    expect((await readUpdaterState(stateDir)).activeSlot).toBe('A')
  })
})

describe('SYS-23: no rollback after promotion or a clean exit', () => {
  it('never rolls back once `recordBootSuccess` promoted the build', async () => {
    await seedHealthySlotA()
    await installUpdate()
    await guard.recordBootSuccess()

    expect(await guard.readActiveSlotState()).toStrictEqual({
      activeSlot: 'B',
      pendingVerification: false,
      bootAttempts: 0,
      version: '1.2.0',
    })

    for (let round = 0; round < MAX_BOOT_ATTEMPTS + 3; round += 1) {
      await expect(guard.recordBootFailureAndMaybeRollback()).resolves.toStrictEqual({})
    }

    const state = await readUpdaterState(stateDir)
    expect(state.activeSlot).toBe('B')
    expect(state.pendingVerification).toBe(false)
    expect(state.blacklistedVersions).toStrictEqual([])
    expect(state.lastRollback).toBeUndefined()
    expect(existsSync(join(updaterPaths(stateDir).slotsDir, 'B', '1.2.0.bin'))).toBe(true)
  })

  it('does nothing on a clean start with no pending verification', async () => {
    await seedHealthySlotA()

    await expect(guard.recordBootFailureAndMaybeRollback()).resolves.toStrictEqual({})
    expect(await readUpdaterState(stateDir)).toMatchObject({ activeSlot: 'A', bootAttempts: 0, blacklistedVersions: [] })
  })

  it('promotes through the health timer and then ignores later failures', async () => {
    await seedHealthySlotA()
    await installUpdate()

    await expect(evaluateBootHealthTimer(guard, { windowMs: 20 })).resolves.toBe('promoted')
    expect((await guard.readActiveSlotState()).pendingVerification).toBe(false)

    await expect(guard.recordBootFailureAndMaybeRollback()).resolves.toStrictEqual({})
    expect((await readUpdaterState(stateDir)).activeSlot).toBe('B')
  })

  it('leaves the build on probation when the window is aborted by a crash', async () => {
    await seedHealthySlotA()
    await installUpdate()
    const controller = new AbortController()
    const pending = evaluateBootHealthTimer(guard, { windowMs: 5_000, signal: controller.signal })
    controller.abort(new Error('host crashed inside the window'))

    await expect(pending).resolves.toBe('aborted')
    expect(await guard.readActiveSlotState()).toMatchObject({ activeSlot: 'B', pendingVerification: true })

    await guard.recordBootFailureAndMaybeRollback()
    expect((await guard.readActiveSlotState()).bootAttempts).toBe(1)
  })

  it('reports `aborted` for a signal that already fired without starting the window', async () => {
    await seedHealthySlotA()
    await installUpdate()
    const controller = new AbortController()
    controller.abort(new Error('host died before the window opened'))

    await expect(evaluateBootHealthTimer(guard, { windowMs: 5_000, signal: controller.signal })).resolves.toBe(
      'aborted',
    )
    expect(await guard.readActiveSlotState()).toMatchObject({ activeSlot: 'B', pendingVerification: true })
    expect((await readUpdaterState(stateDir)).blacklistedVersions).toStrictEqual([])
  })

  it('publishes a 15 s verification window for Wave 2B', () => {
    expect(BOOT_VERIFICATION_WINDOW_MS).toBe(15_000)
  })
})

describe('state durability', () => {
  it('serialises concurrent failures: exactly one rollback, no corruption', async () => {
    await seedHealthySlotA()
    await installUpdate()

    const outcomes = await Promise.all([
      guard.recordBootFailureAndMaybeRollback(),
      guard.recordBootFailureAndMaybeRollback(),
      guard.recordBootFailureAndMaybeRollback(),
    ])

    const rolledBack = outcomes.filter((outcome) => outcome.disabledVersion !== undefined)
    expect(rolledBack).toHaveLength(1)
    expect(rolledBack[0]).toStrictEqual({ rolledBackTo: 'A', disabledVersion: '1.2.0' })

    const text = await readFile(updaterPaths(stateDir).statePath, 'utf8')
    const parsed = JSON.parse(text) as { activeSlot: string; blacklistedVersions: string[] }
    expect(parsed.activeSlot).toBe('A')
    expect(parsed.blacklistedVersions).toStrictEqual(['1.2.0'])
  })

  it('keeps state.json parsable while writers and readers overlap', async () => {
    await seedHealthySlotA()
    await installUpdate()

    const writers = Array.from({ length: 6 }, () => guard.recordBootSuccess())
    const readers = Array.from({ length: 6 }, () => guard.readActiveSlotState())
    await Promise.all([...writers, ...readers])

    const state = await readUpdaterState(stateDir)
    expect(state).toMatchObject({ activeSlot: 'B', pendingVerification: false, bootAttempts: 0 })
  })

  it('refuses a slot path that would escape the updater root', () => {
    expect(() => resolveSlotArtifactPath(stateDir, 'A', '../../etc/passwd')).toThrow(UpdateStateError)
    expect(() => resolveSlotArtifactPath(stateDir, 'A', 'ok-1.0.0')).not.toThrow()
  })

  it('refuses a state tree reached through a link', async () => {
    const { root } = updaterPaths(stateDir)
    const outside = join(stateDir, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(
      join(outside, 'state.json'),
      JSON.stringify({ activeSlot: 'A', slots: {}, pendingVerification: false, bootAttempts: 0, blacklistedVersions: [] }),
    )
    // A directory junction needs no elevation on Windows and is still a link.
    await symlink(outside, root, 'junction')

    await expect(guard.readActiveSlotState()).rejects.toBeInstanceOf(UpdateStateError)
    await expect(guard.recordBootSuccess()).rejects.toBeInstanceOf(UpdateStateError)
  })
})
