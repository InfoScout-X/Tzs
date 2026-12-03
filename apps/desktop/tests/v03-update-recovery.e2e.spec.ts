// reuse-exempt: Combines the signed update transaction with the desktop boot probe and real child exits.
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { BOOT_VERIFICATION_WINDOW_MS, createBootProbe } from '../src/boot-guard-probe.ts'
import { buildCrashEventRecord, createHostChannel } from '../src/crash-recovery.ts'

it('N: rejects a changed artifact and rolls back B after two pre-handshake exits', async () => {
  // Exercise the same built updater that the product ships without importing its Host TS graph.
  const updaterEntry = new URL('../../../packages/platform/updater/lib/index.js', import.meta.url)
  const updater = await import(updaterEntry.href) as typeof import('../../../packages/platform/updater/lib/types/index.d.ts')
  const { createUpdateBootGuard, readUpdaterState, signUpdateManifest, stageAndActivateUpdate, updaterPaths } = updater
  expect(BOOT_VERIFICATION_WINDOW_MS).toBe(updater.BOOT_VERIFICATION_WINDOW_MS)
  const stateDir = await mkdtemp(join(tmpdir(), 'tzs-updater-'))
  onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  const paths = updaterPaths(stateDir)
  const healthy = 'healthy installation fixture'
  const healthyPath = join(paths.slotsDir, 'A', '1.0.0.bin')
  await mkdir(join(paths.slotsDir, 'A'), { recursive: true })
  await writeFile(healthyPath, healthy)
  const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
  await writeFile(paths.statePath, JSON.stringify({
    activeSlot: 'A',
    slots: { A: { version: '1.0.0', artifactPath: 'slots/A/1.0.0.bin', sha256: sha(healthy), installedAt: new Date().toISOString() } },
    pendingVerification: false,
    bootAttempts: 0,
    blacklistedVersions: [],
  }))

  const payload = 'process.exitCode = 73\n'
  // The slot stores an opaque executable artifact. A Node fixture supplies a deterministic pre-handshake exit.
  let served = payload.replace('73', '72')
  const server = createServer((_req, res) => { res.end(served) })
  onTestFinished(() => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())))
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('No loopback port')
  const keys = generateKeyPairSync('ed25519')
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const fields = {
    version: '1.2.0', channel: 'stable', releaseDate: '2026-12-01T00:00:00Z', minHostSchemaVersion: 0,
    artifactUrl: 'http://127.0.0.1:' + String(address.port) + '/artifact.bin',
    sizeBytes: Buffer.byteLength(payload), sha256: sha(payload),
  } as const
  const manifest = {
    ...fields,
    ed25519SignatureBase64: signUpdateManifest(fields, keys.privateKey, { allowLoopbackHttp: true }),
  }
  const install = () => stageAndActivateUpdate({
    stateDir, manifest, publicKeyPem, host: { currentVersion: '1.0.0', hostSchemaVersion: 1 },
    allowLoopbackHttp: true, timeoutMs: 5_000,
  })
  await expect(install()).rejects.toMatchObject({ code: V03_ERROR_CODES.E22 })
  expect(await readUpdaterState(stateDir)).toMatchObject({ activeSlot: 'A', pendingVerification: false })
  expect(existsSync(join(paths.slotsDir, 'B'))).toBe(false)
  served = payload
  await expect(install()).resolves.toMatchObject({ activeSlot: 'B', version: '1.2.0' })

  const rollbacks: unknown[] = []
  const guard = createUpdateBootGuard({ stateDir, onRollback: event => { rollbacks.push(event) } })
  const marker = join(paths.root, 'boot-in-flight')
  const mark = {
    read: () => existsSync(marker),
    write: () => writeFileSync(marker, 'pending'),
    clear: () => rmSync(marker, { force: true }),
  }
  const quit = createBootProbe({ guard, mark })
  expect(await quit.arm()).toMatchObject({ kind: 'probation' })
  quit.noteReady()
  quit.dispose()
  const next = createBootProbe({ guard, mark })
  expect(await next.arm()).toMatchObject({ kind: 'probation' })
  expect(await guard.readActiveSlotState()).toMatchObject({ activeSlot: 'B', bootAttempts: 0 })

  const broken = await readFile(join(paths.slotsDir, 'B', '1.2.0.bin'), 'utf8')
  const crash = async () => {
    const child = spawn(process.execPath, ['--eval', broken], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    const channel = createHostChannel(child, 2_000)
    const messages: unknown[] = []
    const off = channel.onMessage(message => { messages.push(message) })
    try {
      const exit = await new Promise<number | null>(done => channel.onExit(done))
      expect(messages).toEqual([])
      expect(exit).toBe(73)
      const event = buildCrashEventRecord({ kind: 'host', processType: 'Host', reason: 'exit', exitCode: exit })
      expect(event.reason).toBe('exit')
      return await next.noteFailure()
    } finally {
      off()
      if (child.exitCode === null) child.kill()
    }
  }

  expect(await crash()).toEqual({})
  expect(await guard.readActiveSlotState()).toMatchObject({ activeSlot: 'B', bootAttempts: 1 })
  expect(await crash()).toEqual({ rolledBackTo: 'A', disabledVersion: '1.2.0' })
  expect(rollbacks).toMatchObject([{ code: V03_ERROR_CODES.E23, activeSlot: 'A', disabledVersion: '1.2.0', restoredVersion: '1.0.0' }])
  expect(await guard.readActiveSlotState()).toEqual({ activeSlot: 'A', bootAttempts: 0, pendingVerification: false, version: '1.0.0' })
  expect(await readFile(healthyPath, 'utf8')).toBe(healthy)
  expect(await readUpdaterState(stateDir)).toMatchObject({ blacklistedVersions: ['1.2.0'] })
  await expect(install()).rejects.toMatchObject({ reason: 'blacklisted' })
  expect(await createBootProbe({ guard, mark }).arm()).toMatchObject({ kind: 'not-pending', state: { activeSlot: 'A' } })
})
