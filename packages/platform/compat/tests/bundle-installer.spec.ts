// 复用形态: F2 | 来源: packages/platform/compat/tests/bundle-installer.spec.ts:1
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import * as compat from '../src/index.ts'
import {
  BundleInstaller,
  BundleManagementUnavailableError,
  OPERATION_LOG_SCHEMA_VERSION,
  RETENTION_MS,
  captureSnapshot,
  createEmptyOperationsLog,
  openAndValidateOperationsLog,
  operationSnapshotDir,
  operationsLogPath,
  readOperationsLog,
  readSnapshotManifest,
  reconcileOnBoot,
  writeOperationsLog,
  type OperationLogDiagnostic,
} from '../src/bundle-installer.ts'

const NOW = new Date('2026-11-29T01:00:00.000Z')
const NOW_ISO = NOW.toISOString()

/** A coarsely observed package-manager launch counter. */
interface PnpmProbe {
  /** How many times a `pnpm` executable was started through `PATH`. */
  calls: () => number
  /** Start the shim once, the way the platform resolves a bare `pnpm` name. */
  launch: () => void
}

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

/**
 * Put a `pnpm` that records its own launch in front of `PATH`.
 *
 * `§12.0.2` D-3 requires "pnpm 调用数 0" for a log this build refuses. A zero only means
 * something if the shim actually counts, so the D-3 suite first launches the shim once and
 * asserts the counter moved. S17.3 asserts the same counter through the real executor, which
 * resolves `pnpm.cmd` through `PATH` — a bare `spawn('pnpm')` cannot, so the launch goes
 * through `cmd.exe` here.
 * @returns the counter reader.
 */
function installPnpmProbe(): PnpmProbe {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-pnpm-probe-'))
  const counter = join(dir, 'calls.log')
  const body = `@echo pnpm>>"${counter}"\r\n`
  writeFileSync(join(dir, 'pnpm.cmd'), body, 'utf8')
  writeFileSync(join(dir, 'pnpm.ps1'), `Add-Content -Path '${counter}' -Value 'pnpm'\n`, 'utf8')
  const posix = join(dir, 'pnpm')
  writeFileSync(posix, `#!/bin/sh\necho pnpm >> "${counter}"\n`, 'utf8')
  // Without the executable bit `execvp` cannot launch the POSIX shim at all, so the probe would
  // read zero for a reason unrelated to the behaviour under test.
  if (process.platform !== 'win32') chmodSync(posix, 0o755)
  const previous = process.env['PATH'] ?? ''
  process.env['PATH'] = `${dir}${delimiter}${previous}`
  cleanups.push(() => {
    process.env['PATH'] = previous
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    calls: () => (existsSync(counter) ? readFileSync(counter, 'utf8').split(/\r?\n/u).filter(Boolean).length : 0),
    launch: () => {
      if (process.platform === 'win32') spawnSync('cmd.exe', ['/d', '/c', 'pnpm', '--version'], { stdio: 'ignore' })
      else spawnSync(posix, ['--version'], { stdio: 'ignore' })
    },
  }
}

/** A profile directory holding just the manifest `§5.8` says to leave alone. */
function makeProfile(manifest: Record<string, unknown> = {
  name: 'tzs-profile-fixture',
  version: '0.0.0',
  private: true,
  tzs: { profile: { bundles: ['@tzs/base', '@tzs/plugin-manager'] } },
}): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-oplog-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return dir
}

/** Write a raw operation log exactly as a different build might have left it. */
function seedOperationsLog(profileDir: string, document: unknown): string {
  const path = operationsLogPath(profileDir)
  mkdirSync(join(profileDir, '.plugin-manager'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  return path
}

/** One record with every field {@link OPERATION_LOG_SCHEMA_VERSION} requires. */
function record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    installId: 'op-1',
    principal: 'root_user',
    method: 'POST',
    target: '@example/tzs-tools',
    requestDigest: 'sha256:0000',
    phase: 'committed',
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  }
}

/** Every file under a directory keyed by relative path, valued by SHA-256. */
function digestTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) {
        out[`${relative}/`] = 'directory'
        walk(absolute, relative)
        continue
      }
      out[relative] = createHash('sha256').update(readFileSync(absolute)).digest('hex')
    }
  }
  if (existsSync(root)) walk(root, '')
  return out
}

/** Everything a rejected write must leave untouched: the log, the snapshots, the manifest. */
function fingerprint(profileDir: string): Record<string, string> {
  return digestTree(profileDir)
}

/** Assert the failure is the 503 the write paths must answer with (§5.8, §6.5). */
function expectUnavailable(run: () => Promise<unknown>): Promise<BundleManagementUnavailableError> {
  return run().then(
    () => {
      throw new Error('expected bundle-management-unavailable')
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(BundleManagementUnavailableError)
      const typed = error as BundleManagementUnavailableError
      expect(typed.code).toBe('bundle-management-unavailable')
      expect(typed.status).toBe(503)
      expect(typed.details?.['failedAt']).toBe('operation-log-format')
      return typed
    },
  )
}

describe('@tzs/compat profile operation log on an unmanaged profile', () => {
  it('initialises schemaVersion 1 revision 1 once and leaves the second start byte-identical', async () => {
    const pnpm = installPnpmProbe()
    const profile = makeProfile()
    const before = fingerprint(profile)

    const first = await openAndValidateOperationsLog(profile)
    expect(first.initialized).toBe(true)
    expect(first.log).toEqual(createEmptyOperationsLog())
    expect(readFileSync(operationsLogPath(profile), 'utf8')).toBe(
      '{\n  "schemaVersion": 1,\n  "revision": 1,\n  "operations": []\n}\n',
    )
    const afterFirst = fingerprint(profile)

    const second = await openAndValidateOperationsLog(profile)
    expect(second.initialized).toBe(false)
    expect(second.log).toEqual(createEmptyOperationsLog())
    // A restart must not rewrite what the first start wrote (§5.8: keep the file, keep the order).
    expect(fingerprint(profile)).toEqual(afterFirst)
    expect(pnpm.calls()).toBe(0)

    // The manifest is not this module's to touch: only the log directory appeared.
    expect(before['package.json']).toBe(afterFirst['package.json'])
    expect(Object.keys(afterFirst).filter(key => !(key in before)).sort()).toEqual([
      '.plugin-manager/',
      '.plugin-manager/operations.json',
    ])
  })

  it('initialises a log for a profile whose manifest keeps its own selection order', async () => {
    const profile = makeProfile({
      name: 'tzs-profile-legacy',
      tzs: { profile: { bundles: ['@tzs/plugin-manager', '@tzs/base'] } },
    })
    const manifestSha = createHash('sha256').update(readFileSync(join(profile, 'package.json'))).digest('hex')

    const opened = await openAndValidateOperationsLog(profile)
    expect(opened.log.revision).toBe(1)
    await expect(readOperationsLog(profile)).resolves.toEqual(createEmptyOperationsLog())
    expect(createHash('sha256').update(readFileSync(join(profile, 'package.json'))).digest('hex')).toBe(manifestSha)
    // Reconciliation of a freshly initialised log must not report a revision no write produced.
    const reconciled = await reconcileOnBoot(profile, { now: () => NOW })
    expect(reconciled.managementAvailable).toBe(true)
    expect(reconciled.log?.revision).toBe(1)
    expect(reconciled.cleaned).toEqual([])
  })

  it('refuses a directory that is not a profile', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'tzs-oplog-empty-'))
    cleanups.push(() => rmSync(empty, { recursive: true, force: true }))
    await expect(openAndValidateOperationsLog(empty)).rejects.toMatchObject({ code: 'not-found' })
    expect(existsSync(operationsLogPath(empty))).toBe(false)
  })
})

describe('@tzs/compat profile operation log refuses a format it cannot read (D-3)', () => {
  it('counts a launch that actually happens, so a zero is evidence', () => {
    const pnpm = installPnpmProbe()
    // Nothing has launched yet; this is the reading the D-3 cases rely on.
    expect(pnpm.calls()).toBe(0)
    // Prove the shim is wired: a launch through `PATH` must be counted.
    pnpm.launch()
    expect(pnpm.calls()).toBe(1)
  })

  it('rejects a future schemaVersion byte-for-byte and keeps the snapshot', async () => {
    const pnpm = installPnpmProbe()
    const profile = makeProfile()
    seedOperationsLog(profile, { schemaVersion: 2, revision: 5, operations: [] })
    // A snapshot from the build that wrote the newer log must survive this build's refusal.
    const snapshot = await captureSnapshot(profile, 'op-1', ['package.json'])
    expect(snapshot.files.map(file => [file.relativePath, file.existed])).toEqual([['package.json', true]])
    const before = fingerprint(profile)

    const boot = await reconcileOnBoot(profile, { now: () => NOW })
    expect(boot.managementAvailable).toBe(false)
    expect(boot.unavailable).toEqual({
      failedAt: 'operation-log-format',
      reason: 'unsupported-schema-version',
      schemaVersion: 2,
    })
    expect(boot.log).toBeUndefined()
    expect(boot.needsRecovery).toEqual([])

    const error = await expectUnavailable(() => openAndValidateOperationsLog(profile))
    expect(error.details).toMatchObject({ reason: 'unsupported-schema-version', schemaVersion: 2 })

    // Write paths refuse too, including a write of a perfectly valid document.
    await expectUnavailable(() => writeOperationsLog(profile, createEmptyOperationsLog()))

    expect(fingerprint(profile)).toEqual(before)
    expect(pnpm.calls()).toBe(0)
    await expect(readSnapshotManifest(profile, 'op-1')).resolves.toMatchObject({ installId: 'op-1' })
  })

  it('rejects a record holding an illegal phase and keeps its snapshot', async () => {
    const pnpm = installPnpmProbe()
    const profile = makeProfile()
    seedOperationsLog(profile, {
      schemaVersion: 1,
      revision: 3,
      operations: [record({ installId: 'op-unknown', phase: 'unknown-phase' })],
    })
    const before = fingerprint(profile)

    const boot = await reconcileOnBoot(profile, { now: () => NOW })
    expect(boot.managementAvailable).toBe(false)
    expect(boot.unavailable).toEqual({
      failedAt: 'operation-log-format',
      reason: 'illegal-phase',
    })
    expect(boot.cancelled).toEqual([])
    expect(boot.cleaned).toEqual([])

    const error = await expectUnavailable(() => openAndValidateOperationsLog(profile))
    expect(error.details).toMatchObject({ reason: 'illegal-phase', phase: 'unknown-phase' })

    expect(fingerprint(profile)).toEqual(before)
    expect(pnpm.calls()).toBe(0)
    // No automatic downgrade: the file still holds what the other build wrote.
    expect(JSON.parse(readFileSync(operationsLogPath(profile), 'utf8'))).toMatchObject({
      schemaVersion: 1,
      revision: 3,
      operations: [expect.objectContaining({ phase: 'unknown-phase' })],
    })
  })

  it('rejects unparsable JSON and a record outside the schema as the same unavailable error', async () => {
    const pnpm = installPnpmProbe()
    const profile = makeProfile()
    const path = operationsLogPath(profile)
    mkdirSync(join(profile, '.plugin-manager'), { recursive: true })
    writeFileSync(path, '{"schemaVersion": 1,', 'utf8')
    const before = fingerprint(profile)

    const unparsable = await expectUnavailable(() => openAndValidateOperationsLog(profile))
    expect(unparsable.details).toMatchObject({ reason: 'unparsable' })
    expect(fingerprint(profile)).toEqual(before)

    seedOperationsLog(profile, {
      schemaVersion: 1,
      revision: 2,
      operations: [record({ method: 'PUT' })],
    })
    const invalid = await expectUnavailable(() => openAndValidateOperationsLog(profile))
    expect(invalid.details).toMatchObject({ reason: 'invalid-record' })
    expect(pnpm.calls()).toBe(0)
  })
})

describe('@tzs/compat profile operation log diagnostics', () => {
  it('reports the initialisation and the restart as bounded records', async () => {
    const profile = makeProfile()
    const seen: OperationLogDiagnostic[] = []
    const sink = (record: OperationLogDiagnostic): void => {
      seen.push(record)
    }

    await openAndValidateOperationsLog(profile, { now: () => NOW, traceId: 'trace-open-1', onDiagnostic: sink })
    await openAndValidateOperationsLog(profile, { now: () => NOW, onDiagnostic: sink })

    expect(seen).toEqual([
      { utc: NOW_ISO, operation: 'open', result: 'initialized', revision: 1, traceId: 'trace-open-1' },
      { utc: NOW_ISO, operation: 'open', result: 'existing', revision: 1 },
    ])
  })

  it('reports a refusal with the stage, reason and declared version but no payload', async () => {
    const profile = makeProfile()
    seedOperationsLog(profile, { schemaVersion: 2, revision: 5, operations: [] })
    const seen: OperationLogDiagnostic[] = []
    const sink = (record: OperationLogDiagnostic): void => {
      seen.push(record)
    }

    await reconcileOnBoot(profile, { now: () => NOW, traceId: 'trace-boot-1', onDiagnostic: sink })
    await expectUnavailable(() =>
      writeOperationsLog(profile, createEmptyOperationsLog(), { now: () => NOW, onDiagnostic: sink }),
    )

    expect(seen).toEqual([
      {
        utc: NOW_ISO,
        operation: 'reconcile',
        result: 'rejected',
        failedAt: 'operation-log-format',
        reason: 'unsupported-schema-version',
        schemaVersion: 2,
        traceId: 'trace-boot-1',
      },
      {
        utc: NOW_ISO,
        operation: 'write',
        result: 'rejected',
        failedAt: 'operation-log-format',
        reason: 'unsupported-schema-version',
        schemaVersion: 2,
      },
    ])
    // A refusal's diagnostic must not carry the profile path or the bytes it refused to read.
    const serialised = JSON.stringify(seen)
    expect(serialised).not.toContain(profile)
    expect(serialised).not.toContain('operations.json')
  })

  it('records nothing when no sink is registered', async () => {
    const profile = makeProfile()
    await expect(openAndValidateOperationsLog(profile)).resolves.toMatchObject({ initialized: true })
  })

  it('archives the same bounded fields when the sink appends them as JSON Lines', async () => {
    const profile = makeProfile()
    seedOperationsLog(profile, { schemaVersion: 2, revision: 5, operations: [] })
    const archive = join(mkdtempSync(join(tmpdir(), 'tzs-oplog-archive-')), 'operation.log')
    cleanups.push(() => rmSync(dirname(archive), { recursive: true, force: true }))
    const sink = (record: OperationLogDiagnostic): void => {
      appendFileSync(archive, `${JSON.stringify(record)}\n`, 'utf8')
    }

    await openAndValidateOperationsLog(profile, { now: () => NOW, traceId: 'trace-archive', onDiagnostic: sink }).catch(
      () => undefined,
    )
    const lines = readFileSync(archive, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    expect(lines).toEqual([
      {
        utc: NOW_ISO,
        operation: 'open',
        result: 'rejected',
        failedAt: 'operation-log-format',
        reason: 'unsupported-schema-version',
        schemaVersion: 2,
        traceId: 'trace-archive',
      },
    ])
    // The archived line is the whole record: no path, no document bytes, no request body.
    const raw = readFileSync(archive, 'utf8')
    expect(raw).not.toContain(profile)
    expect(raw).not.toContain('operations.json')
  })
})

describe('@tzs/compat profile operation log reconciliation', () => {
  it('sweeps expired terminal records with their snapshots and bumps the revision once', async () => {
    const profile = makeProfile()
    const stale = new Date(NOW.getTime() - RETENTION_MS - 1_000).toISOString()
    seedOperationsLog(profile, {
      schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
      revision: 4,
      operations: [
        record({ installId: 'op-old', phase: 'committed', createdAt: stale, updatedAt: stale }),
        record({ installId: 'op-fresh', phase: 'committed' }),
      ],
    })
    await captureSnapshot(profile, 'op-old', ['package.json'])
    await captureSnapshot(profile, 'op-fresh', ['package.json'])

    const boot = await reconcileOnBoot(profile, { now: () => NOW })
    expect(boot.managementAvailable).toBe(true)
    expect(boot.cleaned).toEqual(['op-old'])
    expect(boot.log?.revision).toBe(5)
    expect(boot.log?.operations.map(op => op.installId)).toEqual(['op-fresh'])
    expect(existsSync(operationSnapshotDir(profile, 'op-old'))).toBe(false)
    expect(existsSync(operationSnapshotDir(profile, 'op-fresh'))).toBe(true)
  })

  it('cancels a preflight record and keeps unfinished work in recovery', async () => {
    const profile = makeProfile()
    seedOperationsLog(profile, {
      schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
      revision: 2,
      operations: [
        record({ installId: 'op-preflight', phase: 'preflight' }),
        record({ installId: 'op-installing', phase: 'installing', target: '@example/late' }),
      ],
    })
    await captureSnapshot(profile, 'op-preflight', ['package.json'])
    await captureSnapshot(profile, 'op-installing', ['package.json'])

    const boot = await reconcileOnBoot(profile, { now: () => NOW })
    expect(boot.cancelled).toEqual(['op-preflight'])
    expect(boot.log?.operations.find(op => op.installId === 'op-preflight')?.phase).toBe('cancelled')
    // Mid-flight work is never swept: its target stays blocked until §8.5 compensates it.
    expect(boot.needsRecovery).toEqual([
      {
        installId: 'op-installing',
        phase: 'installing',
        target: '@example/late',
        snapshotDir: operationSnapshotDir(profile, 'op-installing'),
      },
    ])
    expect(boot.blockedTargets).toEqual(['@example/late'])
    expect(existsSync(operationSnapshotDir(profile, 'op-preflight'))).toBe(false)
    expect(existsSync(operationSnapshotDir(profile, 'op-installing'))).toBe(true)
  })

  it('expires an approval window and leaves a live one waiting', async () => {
    const profile = makeProfile()
    const stale = new Date(NOW.getTime() - RETENTION_MS - 1_000).toISOString()
    seedOperationsLog(profile, {
      schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
      revision: 6,
      operations: [
        record({ installId: 'op-expired', phase: 'awaiting_approval', createdAt: stale, updatedAt: stale }),
        record({ installId: 'op-waiting', phase: 'awaiting_approval' }),
      ],
    })

    const boot = await reconcileOnBoot(profile, { now: () => NOW })
    expect(boot.expired).toEqual(['op-expired'])
    expect(boot.awaitingApproval).toEqual(['op-waiting'])
    expect(boot.log?.operations.map(op => [op.installId, op.phase])).toEqual([
      ['op-expired', 'cancelled'],
      ['op-waiting', 'awaiting_approval'],
    ])
  })

  it('records a snapshot without letting a relative path escape the profile', async () => {
    const profile = makeProfile()
    const manifest = await captureSnapshot(profile, 'op-safe', ['package.json', 'pnpm-lock.yaml', 'sub/dir/file.json'], {
      now: () => NOW,
    })
    expect(manifest.files).toEqual([
      {
        relativePath: 'package.json',
        existed: true,
        sha256: createHash('sha256').update(readFileSync(join(profile, 'package.json'))).digest('hex'),
        size: readFileSync(join(profile, 'package.json')).byteLength,
      },
      { relativePath: 'pnpm-lock.yaml', existed: false, sha256: null, size: null },
      { relativePath: 'sub/dir/file.json', existed: false, sha256: null, size: null },
    ])
    expect(JSON.parse(readFileSync(join(operationSnapshotDir(profile, 'op-safe'), 'manifest.json'), 'utf8'))).toEqual(
      manifest,
    )

    await expect(captureSnapshot(profile, 'op-escape', ['../outside.txt'])).rejects.toMatchObject({
      code: 'invalid-params',
    })
    await expect(captureSnapshot(profile, 'op-escape', ['nested/../../outside.txt'])).rejects.toMatchObject({
      code: 'invalid-params',
    })
    await expect(captureSnapshot(profile, '../escape', ['package.json'])).rejects.toMatchObject({
      code: 'invalid-params',
    })
  })

  it('re-exports the profile log surface from the package entry point', () => {
    expect(compat.OPERATION_LOG_SCHEMA_VERSION).toBe(1)
    expect(compat.OPERATION_PHASES).toContain('recovery_required')
    expect(compat.captureSnapshot).toBe(captureSnapshot)
    expect(compat.reconcileOnBoot).toBe(reconcileOnBoot)
    expect(compat.BundleManagementUnavailableError).toBe(BundleManagementUnavailableError)
  })
})

/**
 * `§12.0.2` D-1/D-2 and the `§13.1` S17.2/S17.3 matrices drive the real transaction:
 * a real `pnpm` child on `PATH`, real files on disk, real operation log. Nothing here
 * stands in for the executor, because the whole point of these slices is what happens
 * when the executor is interrupted.
 */
interface ShimProbe {
  calls: () => number
}

/** A `pnpm` that records each launch and behaves as `add`/`remove` would. */
const SHIM_SOURCE = `import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const [counter, profile, ...rest] = process.argv.slice(2)
appendFileSync(counter, 'pnpm\\n')
const verb = rest[0]
const spec = rest[1] ?? ''
const at = spec.lastIndexOf('@')
const split = at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) } : { name: spec, version: '1.0.0' }
const manifestPath = join(profile, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
manifest.dependencies ??= {}
if (verb === 'add') {
  const dir = join(profile, 'node_modules', ...split.name.split('/'))
  mkdirSync(dir, { recursive: true })
  const patchSource = process.env['TZS_SHIM_PATCH']
  const patchSources = process.env['TZS_SHIM_PATCH_FILES']
  let bundlePatch = patchSource === undefined ? undefined : 'cordis.patch.yml'
  if (patchSources !== undefined) {
    bundlePatch = JSON.parse(patchSources).map((source, index) => {
      const name = 'patch-' + index + '.yml'
      writeFileSync(join(dir, name), readFileSync(source, 'utf8'))
      return name
    })
  }
  const declared = {
    name: split.name,
    version: split.version,
    tzs: { bundle: bundlePatch === undefined ? {} : { patch: bundlePatch } },
  }
  const permissions = process.env['TZS_SHIM_PERMISSIONS']
  if (permissions !== undefined) declared.permissions = JSON.parse(permissions)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(declared, null, 2) + '\\n')
  if (patchSource !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), readFileSync(patchSource, 'utf8'))
  manifest.dependencies[split.name] = split.version
  // A child that moves a second entry is exactly the ambiguous case §8.1 step 3 refuses.
  const extra = process.env['TZS_SHIM_EXTRA_DEP']
  if (extra !== undefined) manifest.dependencies[extra] = '9.9.9'
} else if (verb === 'remove') {
  delete manifest.dependencies[split.name]
}
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\\n')
const echo = process.env['TZS_SHIM_ECHO']
if (echo !== undefined) {
  // S17.5: a failing child is the loudest leak path — both streams and the exit path carry it.
  process.stdout.write(\`GET /models  authorization: Bearer \${echo}\\n\`)
  process.stdout.write(\`prompt=\${process.env['TZS_SHIM_PROMPT'] ?? ''}\\n\`)
  process.stderr.write(\`password=\${process.env['TZS_SHIM_CONFIG'] ?? ''}\\n\`)
  process.exit(7)
}
const sleepMs = Number(process.env['TZS_SHIM_SLEEP'] ?? '0')
if (sleepMs > 0) {
  // P1-4: outrun the installer's budget so the timeout path answers, not the exit path.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs)
}
const lock = process.env['TZS_SHIM_HANG']
if (lock === '1') {
  // D-1: stay alive so the test can kill this process mid-install. The pid goes to disk so
  // the test kills exactly this child and not the runner that spawned it.
  writeFileSync(join(profile, '.shim-running'), String(process.pid))
  setInterval(() => {}, 1000)
}
`

interface ShimOptions {
  /** Leave the child alive so a test can kill it mid-run (D-1). */
  hang?: boolean
  /** Permissions the fake package declares after it lands on disk (R9). */
  permissions?: Record<string, unknown>
  /** A second dependency the fake `add` moves, which no single-target install may do. */
  extraDep?: string
  /** Milliseconds the fake `add` stays busy, enough to exceed a shortened `installTimeoutMs`. */
  sleepMs?: number
  /** Patch file the fake package ships; copied in as its own `cordis.patch.yml`. */
  patch?: string
  /** Patch files the fake package declares as a multi-file array (§5.2 allows up to 8). */
  patches?: readonly string[]
}

/**
 * Install a `pnpm` shim in front of `PATH`.
 * @param options - behaviour switches for the fake child.
 * @returns the launch counter.
 */
function installShim(options: ShimOptions = {}): ShimProbe {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-shim-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const counter = join(dir, 'calls.log')
  const shim = join(dir, 'shim.mjs')
  writeFileSync(shim, SHIM_SOURCE, 'utf8')
  writeFileSync(join(dir, 'pnpm.cmd'), `@node "${shim}" "${counter}" "%CD%" %*\r\n`, 'utf8')
  writeFileSync(join(dir, 'pnpm.ps1'), `& node '${shim}' '${counter}' (Get-Location).Path @args\n`, 'utf8')
  const posix = join(dir, 'pnpm')
  writeFileSync(posix, `#!/bin/sh\nexec node "${shim}" "${counter}" "$PWD" "$@"\n`, 'utf8')
  // `spawn('pnpm')` resolves the POSIX shim through `PATH`, which needs the executable bit.
  if (process.platform !== 'win32') chmodSync(posix, 0o755)
  const previous = process.env['PATH'] ?? ''
  process.env['PATH'] = `${dir}${delimiter}${previous}`
  if (options.hang === true) process.env['TZS_SHIM_HANG'] = '1'
  if (options.permissions !== undefined) process.env['TZS_SHIM_PERMISSIONS'] = JSON.stringify(options.permissions)
  if (options.extraDep !== undefined) process.env['TZS_SHIM_EXTRA_DEP'] = options.extraDep
  if (options.sleepMs !== undefined) process.env['TZS_SHIM_SLEEP'] = String(options.sleepMs)
  if (options.patch !== undefined) process.env['TZS_SHIM_PATCH'] = options.patch
  if (options.patches !== undefined) process.env['TZS_SHIM_PATCH_FILES'] = JSON.stringify(options.patches)
  cleanups.push(() => {
    process.env['PATH'] = previous
    delete process.env['TZS_SHIM_HANG']
    delete process.env['TZS_SHIM_PERMISSIONS']
    delete process.env['TZS_SHIM_EXTRA_DEP']
    delete process.env['TZS_SHIM_SLEEP']
    delete process.env['TZS_SHIM_PATCH']
    delete process.env['TZS_SHIM_PATCH_FILES']
  })
  return {
    calls: () => (existsSync(counter) ? readFileSync(counter, 'utf8').split(/\r?\n/u).filter(Boolean).length : 0),
  }
}

/** A profile with a manifest, a lockfile and one already-selected bundle. */
function installableProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-txn-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'tzs-profile-fixture',
        version: '0.0.0',
        private: true,
        dependencies: {},
        tzs: { profile: { bundles: ['@tzs/base'] } },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\nimporters:\n  .: {}\n', 'utf8')
  return dir
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe('§13.1 S17.2 input validation, idempotency and revision binding', () => {
  it('rejects every path-shaped name and traversal patch before touching the profile', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const before = fingerprint(profile)
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })

    const badNames = ['../escape', '/abs/path', 'C:\\Windows', 'nested/dir', '@scope', '@scope/', '', 'a b']
    for (const name of badNames) {
      await expect(installer.install({ name }, { principal: 'root_user', traceId: 't' })).rejects.toMatchObject({
        code: 'invalid-params',
      })
    }
    for (const patch of ['../outside.yml', '/absolute/patch.yml', 'a/../../b.yml']) {
      await expect(
        installer.install({ name: '@tzs/base', patch }, { principal: 'root_user', traceId: 't' }),
      ).rejects.toMatchObject({ code: 'invalid-params' })
    }
    await expect(
      installer.install({ name: '@tzs/base', version: 'not a range' }, { principal: 'root_user', traceId: 't' }),
    ).rejects.toMatchObject({ code: 'invalid-params' })
    for (const key of ['bad key', 'x'.repeat(129), 'a/b']) {
      await expect(
        installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't', idempotencyKey: key }),
      ).rejects.toMatchObject({ code: 'invalid-params' })
    }

    expect(shim.calls()).toBe(0)
    expect(fingerprint(profile)).toEqual(before)
    expect(existsSync(operationsLogPath(profile))).toBe(false)
  })

  it('answers 409 stale-revision for an If-Match that does not name the current revision', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't', idempotencyKey: 'first' })
    expect(shim.calls()).toBe(1)

    await expect(
      installer.remove('@tzs/base', { principal: 'root_user', traceId: 't', ifMatch: 1 }),
    ).rejects.toMatchObject({ code: 'stale-revision', details: { field: 'If-Match', currentRevision: 2 } })
    expect(shim.calls()).toBe(1)
  })

  it('replays the same key and digest and refuses the same key with a different digest', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const context = { principal: 'root_user', traceId: 't', idempotencyKey: 'k-1' }
    const first = await installer.install({ name: '@tzs/base', version: '1.0.0' }, context)
    const second = await installer.install({ name: '@tzs/base', version: '1.0.0' }, context)
    expect(second.body).toEqual(first.body)
    expect(shim.calls()).toBe(1)
    expect((await readOperationsLog(profile))?.revision).toBe(2)

    await expect(
      installer.install({ name: '@tzs/base', version: '2.0.0' }, context),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(shim.calls()).toBe(1)
    expect((await readOperationsLog(profile))?.revision).toBe(2)
  })

  it('fails a spec-host preflight before the lock, with zero package-manager launches', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const before = fingerprint(profile)
    // A hostname that cannot resolve would be ideal, but a DNS proxy answers every name on this
    // fixture machine; a malformed registry is the reachable form of the same operator error.
    const installer = new BundleInstaller({
      profileDir: profile,
      now: () => NOW,
      registry: 'not-a-registry-url',
    })
    await expect(
      installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't' }),
    ).rejects.toMatchObject({ code: 'bundle-install-failed', details: { failedAt: 'spec-host' } })
    expect(shim.calls()).toBe(0)
    expect(fingerprint(profile)).toEqual(before)
  })

  it('binds a 202 to a persisted approval and releases the lock while it waits', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({
      profileDir: profile,
      now: () => NOW,
      resolvePermissions: async () => ({ subprocess: true }),
    })
    const reply = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't', idempotencyKey: 'aw' })
    expect(reply.status).toBe(202)
    expect(reply.body).toMatchObject({ status: 'pending-approval', permissions: { subprocess: true } })
    const log = await readOperationsLog(profile)
    const held = log?.operations[0]
    expect(held).toMatchObject({ phase: 'awaiting_approval', consumed: false, target: '@tzs/base' })
    expect(held?.expiresAt).toBe(new Date(NOW.getTime() + RETENTION_MS).toISOString())
    expect(shim.calls()).toBe(0)

    // The lock is free: another write can proceed while the approval waits (§8.1 step 2).
    expect((await installer.list()).rows.length).toBeGreaterThan(0)

    // A reject is terminal, consumes the binding and launches nothing.
    const rejected = await installer.install(
      { name: '@tzs/base', approval: { installId: held?.installId ?? '', decision: 'reject' } },
      { principal: 'root_user', traceId: 't', idempotencyKey: 'aw-reject' },
    )
    expect(rejected).toMatchObject({ status: 200, body: { status: 'cancelled' } })
    expect(shim.calls()).toBe(0)
    const after = await readOperationsLog(profile)
    expect(after?.operations[0]).toMatchObject({ phase: 'rejected', consumed: true })
  })

  it('refuses an approval whose binding no longer matches the request', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({
      profileDir: profile,
      now: () => NOW,
      resolvePermissions: async () => ({ subprocess: true }),
    })
    const pending = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't' })
    const installId = (pending.body as { installId: string }).installId

    // A different bundle cannot borrow that approval.
    await expect(
      installer.install(
        { name: '@tzs/plugin-manager', approval: { installId, decision: 'approve' } },
        { principal: 'root_user', traceId: 't' },
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
    // An approval recorded under a different version cannot either.
    await expect(
      installer.install(
        { name: '@tzs/base', version: '9.9.9', approval: { installId, decision: 'approve' } },
        { principal: 'root_user', traceId: 't' },
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(shim.calls()).toBe(0)
  })

  it('refuses an approval after its window closed, and consumes it', async () => {
    const shim = installShim()
    const profile = installableProfile()
    let clock = NOW.getTime()
    const installer = new BundleInstaller({
      profileDir: profile,
      now: () => new Date(clock),
      resolvePermissions: async () => ({ subprocess: true }),
    })
    const pending = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't' })
    const installId = (pending.body as { installId: string }).installId
    clock += RETENTION_MS + 1_000
    await expect(
      installer.install(
        { name: '@tzs/base', approval: { installId, decision: 'approve' } },
        { principal: 'root_user', traceId: 't' },
      ),
    ).rejects.toMatchObject({ code: 'approval-timeout' })
    expect(shim.calls()).toBe(0)
    expect((await readOperationsLog(profile))?.operations[0]).toMatchObject({ phase: 'cancelled', consumed: true })
  })
})

describe('§12.0.2 D-1 interrupted install recovers on restart', () => {
  it('restores the manifest bytes, deletes the lockfile this run created, and replays with one launch', async () => {
    const shim = installShim({ hang: true })
    const profile = installableProfile()
    const manifestBefore = sha256(join(profile, 'package.json'))
    rmSync(join(profile, 'pnpm-lock.yaml'))
    const lockfileBefore = existsSync(join(profile, 'pnpm-lock.yaml'))

    // The crash has to be a real one: a killed *process*, not a caught rejection. An in-process
    // failure would compensate itself and leave nothing for boot reconciliation to fix.
    const driver = join(dirname(profile), 'd1-driver.ts')
    const modulePath = fileURLToPath(new URL('../src/bundle-installer.ts', import.meta.url))
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    writeFileSync(
      driver,
      [
        `import { BundleInstaller } from ${JSON.stringify(modulePath)}`,
        `const installer = new BundleInstaller({ profileDir: ${JSON.stringify(profile)} })`,
        `installer.install({ name: '@tzs/base', version: '1.0.0' },`,
        `  { principal: 'root_user', traceId: 't', idempotencyKey: 'd1' }).catch(() => undefined)`,
      ].join('\n'),
      'utf8',
    )
    const child = spawn(process.execPath, ['--import', 'tsx', driver], {
      cwd: repoRoot,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        TZS_SHIM_HANG: '1',
        TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.base.json'),
      },
    })
    // Wait for the child to be alive, then kill the whole tree as a crash would.
    const deadline = Date.now() + 30_000
    while (!existsSync(join(profile, '.shim-running')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(existsSync(join(profile, '.shim-running'))).toBe(true)
    expect((await readOperationsLog(profile))?.operations[0]?.phase).toBe('installing')
    child.kill('SIGKILL')
    // The shim outlives its parent only if the kill missed the tree; `/T` finishes the job.
    const childPid = Number(readFileSync(join(profile, '.shim-running'), 'utf8'))
    spawnSync('taskkill', ['/T', '/F', '/PID', String(childPid)], { stdio: 'ignore' })
    await new Promise(resolve => child.once('exit', resolve))
    rmSync(join(profile, '.shim-running'), { force: true })

    // A fresh process opens the same profile and compensates before accepting a write. The killed
    // child still owns the lock on disk, so this instance treats it as stale almost immediately.
    delete process.env['TZS_SHIM_HANG']
    const restarted = new BundleInstaller({
      profileDir: profile,
      now: () => NOW,
      lock: { staleMs: 1_000, waitMs: 10_000 },
    })
    const recovered = await restarted.recover()
    expect(recovered.length).toBe(1)
    expect(sha256(join(profile, 'package.json'))).toBe(manifestBefore)
    expect(existsSync(join(profile, 'pnpm-lock.yaml'))).toBe(lockfileBefore)

    const log = await readOperationsLog(profile)
    const record = log?.operations[0]
    expect(record?.phase).toBe('rolled_back')
    // §5.8: the revision advances on a committed mutation only, so a compensated crash leaves the
    // number the client already holds at 1 — a bump here would make every retry look stale.
    expect(log?.revision).toBe(1)
    const launches = shim.calls()

    // Both same-key calls replay the compensated terminal state; neither launches pnpm.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reply = await restarted.install(
        { name: '@tzs/base', version: '1.0.0' },
        { principal: 'root_user', traceId: 't', idempotencyKey: 'd1' },
      )
      expect(reply.status).toBe(422)
      expect((reply.body as { installId: string }).installId).toBe(record?.installId)
    }
    expect(shim.calls()).toBe(launches)

    // The same key with a different version is a different request.
    await expect(
      restarted.install(
        { name: '@tzs/base', version: '2.0.0' },
        { principal: 'root_user', traceId: 't', idempotencyKey: 'd1' },
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(shim.calls()).toBe(launches)
  })
})

describe('§12.0.2 D-2 a committed install replays its lost response', () => {
  it('returns the original 200 and installId without a second launch or revision bump', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const commit = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const context = { principal: 'root_user', traceId: 't', idempotencyKey: 'd2' }
    const original = await commit.install({ name: '@tzs/base', version: '1.0.0' }, context)
    expect(original.status).toBe(200)
    const log = await readOperationsLog(profile)
    expect(log?.revision).toBe(2)
    const launches = shim.calls()

    // The client never saw that response, so it retries against a fresh instance.
    const restarted = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const replay = await restarted.install({ name: '@tzs/base', version: '1.0.0' }, context)
    expect(replay.status).toBe(200)
    expect(replay.body).toEqual(original.body)
    expect(shim.calls()).toBe(launches)
    expect((await readOperationsLog(profile))?.revision).toBe(2)
  })
})

describe('§12.1 M3 / §4.4.1 the transaction leaves an auditable trail', () => {
  it('writes the pnpm log under the profile with installId and traceId in its body', async () => {
    installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const reply = await installer.install(
      { name: '@tzs/base', version: '1.0.0' },
      { principal: 'root_user', traceId: 'trace-m3', idempotencyKey: 'm3' },
    )
    expect(reply.status).toBe(200)
    const record = (await readOperationsLog(profile))?.operations[0]
    expect(record?.logRef).toMatch(/^\.plugin-manager\/logs\/operation-[^/]+\/pnpm\.log$/u)
    const logPath = join(profile, record?.logRef ?? '')
    const body = readFileSync(logPath, 'utf8')
    expect(body).toContain('trace-m3')
    expect(body).toContain(record?.installId ?? 'missing-install-id')
    // §5.8: the log records where the launch happened without echoing credentials.
    expect(body).not.toContain('registry.npmjs.org')
  })

  it('never writes a bearer token or a model secret into the pnpm log', async () => {
    installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    await installer.install(
      { name: '@tzs/base' },
      { principal: 'root_user', traceId: 'trace-secret' },
    )
    const record = (await readOperationsLog(profile))?.operations[0]
    const body = readFileSync(join(profile, record?.logRef ?? ''), 'utf8')
    for (const marker of ['spec19-test-auth', 'spec19-test-model-secret']) {
      expect(body).not.toContain(marker)
    }
  })

  it('masks what a failing child prints on both streams and in the error it raises', async () => {
    installShim()
    const profile = installableProfile()
    const seen: OperationLogDiagnostic[] = []
    const installer = new BundleInstaller({
      profileDir: profile,
      now: () => NOW,
      onDiagnostic: record => seen.push(record),
    })
    process.env['TZS_SHIM_ECHO'] = 'spec19-test-auth'
    process.env['TZS_SHIM_PROMPT'] = 'spec19-test-prompt-private'
    process.env['TZS_SHIM_CONFIG'] = 'spec19-test-config-private'
    cleanups.push(() => {
      delete process.env['TZS_SHIM_ECHO']
      delete process.env['TZS_SHIM_PROMPT']
      delete process.env['TZS_SHIM_CONFIG']
    })
    const markers = ['spec19-test-auth', 'spec19-test-prompt-private', 'spec19-test-config-private']
    // A failed child is compensated, not thrown, so the leak surfaces in the reply body.
    const reply = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 'trace-leak' })
    expect(reply.status).toBe(422)
    for (const marker of markers) {
      expect(JSON.stringify(reply.body)).not.toContain(marker)
    }

    const log = await readOperationsLog(profile)
    const body = readFileSync(join(profile, log?.operations[0]?.logRef ?? ''), 'utf8')
    for (const marker of markers) expect(body).not.toContain(marker)
    // Correlation survives masking: the log still ties back to the request.
    expect(body).toContain('trace-leak')

    // The sink is the other exit: it carries the projected failure, so it must be masked too.
    const failed = seen.filter(entry => entry.result === 'failed')
    expect(failed).toHaveLength(1)
    const projection = JSON.stringify(failed[0]?.detail ?? {})
    for (const marker of markers) expect(projection).not.toContain(marker)
    expect(failed[0]).toMatchObject({ traceId: 'trace-leak', operation: 'install', failedAt: 'rolled_back' })
  })
})

describe('§8.1 single-target, permission and residual guarantees', () => {
  it('rolls back when the child moves more than the one requested dependency', async () => {
    const shim = installShim({ extraDep: '@tzs/smuggled' })
    const profile = installableProfile()
    const manifestBefore = sha256(join(profile, 'package.json'))
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })

    const reply = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't-ambiguous' })
    expect(reply).toMatchObject({ status: 422, body: { error: { code: 'bundle-install-failed' } } })
    expect(JSON.stringify(reply.body)).toContain('ambiguous-install')
    expect(shim.calls()).toBe(1)
    // The snapshot decides the outcome: the manifest is byte-identical again and nothing is selected.
    expect(sha256(join(profile, 'package.json'))).toBe(manifestBefore)
    expect((await readOperationsLog(profile))?.operations[0]?.phase).toBe('rolled_back')
    // The smuggled dependency never becomes a selection: only the fixture's original bundle stays.
    const rows = (await installer.list()).rows
    expect(rows.map(row => row.name)).toEqual(['@tzs/base'])
  })

  it('refuses permissions that only appear once the package has landed', async () => {
    const shim = installShim({ permissions: { subprocess: true } })
    const profile = installableProfile()
    const before = sha256(join(profile, 'package.json'))
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    expect(shim.calls()).toBe(0)

    // No local copy exists before the run, so the approval gate cannot see this permission in
    // preflight — R9 puts the check after the files land and before the revision commits.
    const reply = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't-r9' })
    expect(reply.status).toBe(422)
    expect(JSON.stringify(reply.body)).toContain('approval-required')
    expect(sha256(join(profile, 'package.json'))).toBe(before)
    expect((await readOperationsLog(profile))?.operations[0]?.phase).toBe('rolled_back')
    expect((await readOperationsLog(profile))?.revision).toBe(1)
  })

  it('refuses a package that asks for more than the approval granted', async () => {
    installShim({ permissions: { subprocess: true, fs: { write: ['C:/tmp/elsewhere'] } } })
    const profile = installableProfile()
    const installer = new BundleInstaller({
      profileDir: profile,
      now: () => NOW,
      // What the request-time preflight could see: subprocess only.
      resolvePermissions: async () => ({ subprocess: true }),
    })
    const pending = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't' })
    expect(pending.status).toBe(202)
    const installId = (pending.body as { installId: string }).installId

    const denied = await installer.install(
      { name: '@tzs/base', approval: { installId, decision: 'approve' } },
      { principal: 'root_user', traceId: 't' },
    )
    expect(denied.status).toBe(422)
    expect(JSON.stringify(denied.body)).toContain('permissions-expanded')
    expect((await readOperationsLog(profile))?.operations.find(row => row.installId === installId)?.phase).toBe('rolled_back')
  })

  it('keeps a target blocked after an uncompensated failure, even under a fresh key', async () => {
    const shim = installShim()
    const profile = installableProfile()
    seedOperationsLog(profile, {
      schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
      revision: 7,
      operations: [record({ installId: 'op-stuck', phase: 'recovery_required', target: '@tzs/base' })],
    })
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const before = fingerprint(profile)

    // §8.1 row 1: a fresh idempotency key is exactly how a client would otherwise walk past the
    // broken profile, so both writes refuse before anything runs.
    await expect(
      installer.install(
        { name: '@tzs/base', approval: undefined },
        { principal: 'root_user', traceId: 't', idempotencyKey: 'brand-new' },
      ),
    ).rejects.toMatchObject({
      code: 'bundle-management-unavailable',
      details: { failedAt: 'recovery_required', installId: 'op-stuck' },
    })
    await expect(
      installer.remove('@tzs/base', { principal: 'root_user', traceId: 't', idempotencyKey: 'brand-new-2' }),
    ).rejects.toMatchObject({ code: 'bundle-management-unavailable', details: { failedAt: 'recovery_required' } })
    expect(shim.calls()).toBe(0)
    expect(fingerprint(profile)).toEqual(before)
    expect((await readOperationsLog(profile))?.revision).toBe(7)
  })
})

describe('§6.1 a child that outlives its budget is killed before anything is restored', () => {
  it('answers pnpm-timeout and still restores both files byte for byte', async () => {
    const shim = installShim({ sleepMs: 3_000 })
    const profile = installableProfile()
    const manifestBefore = sha256(join(profile, 'package.json'))
    const lockBefore = sha256(join(profile, 'pnpm-lock.yaml'))
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW, installTimeoutMs: 250 })

    const reply = await installer.install({ name: '@tzs/base' }, { principal: 'root_user', traceId: 't-timeout' })
    expect(reply.status).toBe(422)
    expect(reply.body).toMatchObject({
      error: { code: 'bundle-install-failed', details: { failedAt: 'pnpm-timeout' } },
    })
    expect(shim.calls()).toBe(1)
    // The shim records the dependency *before* it goes to sleep, so these bytes only come back if
    // the restore ran after the child tree was gone; stopping at `child.kill` would race the
    // still-open handles on Windows.
    expect(sha256(join(profile, 'package.json'))).toBe(manifestBefore)
    expect(sha256(join(profile, 'pnpm-lock.yaml'))).toBe(lockBefore)
    expect((await readOperationsLog(profile))?.operations[0]?.phase).toBe('rolled_back')
  })
})

describe('§5.4 the list projection never reads a patch outside the package', () => {
  it('projects no patch for a manifest that points above, or at an absolute path', async () => {
    const profile = makeProfile({
      name: 'tzs-profile-fixture',
      version: '0.0.0',
      private: true,
      tzs: { profile: { bundles: ['tzs-escape'] } },
    })
    const packageDir = join(profile, 'node_modules', 'tzs-escape')
    mkdirSync(packageDir, { recursive: true })
    // The secret lives one level above the package root: reachable only through `..`, and the
    // row must not name it even then.
    writeFileSync(join(profile, 'node_modules', 'secret.yml'), '- id: leaked\n', 'utf8')
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })

    for (const patch of ['../secret.yml', 'a/../../secret.yml', 'C:\\secret.yml', '/secret.yml', '.']) {
      writeFileSync(
        join(packageDir, 'package.json'),
        `${JSON.stringify({ name: 'tzs-escape', version: '1.0.0', tzs: { bundle: { patch } } }, null, 2)}\n`,
        'utf8',
      )
      const [row] = (await installer.list()).rows
      expect(row).toMatchObject({ name: 'tzs-escape', selected: true, active: true, patchPath: null, rows: 1 })
    }

    // A relative path that stays inside still projects, so the fence rejects the escape and not
    // the ordinary case.
    writeFileSync(join(packageDir, 'cordis.patch.yml'), '- id: kept\n  name: kept\n', 'utf8')
    writeFileSync(
      join(packageDir, 'package.json'),
      `${JSON.stringify({ name: 'tzs-escape', version: '1.0.0', tzs: { bundle: { patch: './cordis.patch.yml' } } }, null, 2)}\n`,
      'utf8',
    )
    const [kept] = (await installer.list()).rows
    expect(kept).toMatchObject({ patchPath: join(packageDir, 'cordis.patch.yml'), rows: 1 })
  })
})

describe('§5.8 pnpm transcripts age out on their own window', () => {
  it('sweeps an expired run log and keeps one that a live record still names', async () => {
    installPnpmProbe()
    const profile = makeProfile()
    const logs = join(profile, '.plugin-manager', 'logs')
    const stale = join(logs, 'operation-stale')
    const live = join(logs, 'operation-live')
    mkdirSync(stale, { recursive: true })
    mkdirSync(live, { recursive: true })
    writeFileSync(join(stale, 'pnpm.log'), 'old\n', 'utf8')
    writeFileSync(join(live, 'pnpm.log'), 'live\n', 'utf8')
    const longAgo = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1_000)
    utimesSync(stale, longAgo, longAgo)
    utimesSync(live, longAgo, longAgo)
    seedOperationsLog(profile, {
      schemaVersion: OPERATION_LOG_SCHEMA_VERSION,
      revision: 1,
      operations: [
        record({
          installId: 'op-live',
          phase: 'recovery_required',
          logRef: '.plugin-manager/logs/operation-live/pnpm.log',
        }),
      ],
    })

    await reconcileOnBoot(profile, { now: () => NOW })
    // Age alone is not enough: the uncompensated record is the only account of what happened.
    expect(existsSync(join(stale, 'pnpm.log'))).toBe(false)
    expect(existsSync(join(live, 'pnpm.log'))).toBe(true)
  })
})

describe('§6.1 sample C — a bundle that redefines a selected row overrides it', () => {
  /**
   * Write a one-row patch file for a fixture bundle.
   * @param dir - directory to write into.
   * @param rowId - the loader entry id the bundle claims.
   * @returns the patch path.
   */
  function patchClaiming(dir: string, rowId: string): string {
    const path = join(dir, `${rowId}.yml`)
    writeFileSync(path, `- insert:\n  - id: ${rowId}\n    name: '@tzs/echo'\n`, 'utf8')
    return path
  }

  it('answers overridden for the second bundle that claims an already-selected row', async () => {
    const shim = installShim()
    const profile = installableProfile()
    // The fixture profile has already been through six committed operations; the next one is 7.
    seedOperationsLog(profile, { schemaVersion: OPERATION_LOG_SCHEMA_VERSION, revision: 6, operations: [] })
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const scratch = join(profile, 'patches')
    mkdirSync(scratch, { recursive: true })

    process.env['TZS_SHIM_PATCH'] = patchClaiming(scratch, 'shared-entry')
    const first = await installer.install({ name: 'bundle-a' }, { principal: 'root_user', traceId: 't-a' })
    expect(first.revision).toBe(7)
    expect(first.body).toMatchObject({ status: 'restart-required', restartReason: 'no-hmr' })

    // B names the same entry, so the composed tree would run B's row and silently drop A's.
    const second = await installer.install({ name: 'bundle-b' }, { principal: 'root_user', traceId: 't-b' })
    expect(second.revision).toBe(8)
    expect(second.body).toMatchObject({ status: 'overridden' })
    // §6.1: overridden keeps the running state as it was, so no restart is asked for.
    expect(second.body).not.toHaveProperty('restartReason')
    expect(shim.calls()).toBe(2)
    // Both layers stay selected — an override is reported, not silently resolved by dropping one.
    expect((await installer.list()).rows.map(row => row.name)).toEqual(['@tzs/base', 'bundle-a', 'bundle-b'])
  })

  it('keeps answering applied when the two bundles claim different rows', async () => {
    installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const scratch = join(profile, 'patches')
    mkdirSync(scratch, { recursive: true })

    process.env['TZS_SHIM_PATCH'] = patchClaiming(scratch, 'row-a')
    await installer.install({ name: 'bundle-a' }, { principal: 'root_user', traceId: 't-a' })
    process.env['TZS_SHIM_PATCH'] = patchClaiming(scratch, 'row-b')
    const second = await installer.install({ name: 'bundle-b' }, { principal: 'root_user', traceId: 't-b' })
    expect(second.body).toMatchObject({ status: 'restart-required', restartReason: 'no-hmr' })
  })

  it('does not let an unparsable neighbour block a healthy install', async () => {
    const shim = installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const scratch = join(profile, 'patches')
    mkdirSync(scratch, { recursive: true })

    // An inherited package whose manifest no longer parses says nothing about the rows it used
    // to own, so the override check has to treat it as "unknown" rather than fail the install.
    const brokenDir = join(profile, 'node_modules', 'bundle-broken')
    mkdirSync(brokenDir, { recursive: true })
    writeFileSync(join(brokenDir, 'package.json'), '{ "name": "bundle-broken",', 'utf8')
    writeFileSync(
      join(profile, 'package.json'),
      `${JSON.stringify({
        name: 'tzs-profile-fixture',
        version: '0.0.0',
        private: true,
        dependencies: {},
        tzs: { profile: { bundles: ['@tzs/base', 'bundle-broken'] } },
      }, null, 2)}\n`,
      'utf8',
    )

    process.env['TZS_SHIM_PATCH'] = patchClaiming(scratch, 'shared-entry')
    const reply = await installer.install({ name: 'bundle-a' }, { principal: 'root_user', traceId: 't-a' })
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ status: 'restart-required', restartReason: 'no-hmr' })
    expect(shim.calls()).toBe(1)
    expect((await installer.list()).rows.map(row => row.name)).toEqual(['@tzs/base', 'bundle-a', 'bundle-broken'])
  })

  it('finds an override declared in the second of several patch files', async () => {
    installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const scratch = join(profile, 'patches')
    mkdirSync(scratch, { recursive: true })

    process.env['TZS_SHIM_PATCH'] = patchClaiming(scratch, 'shared-entry')
    await installer.install({ name: 'bundle-a' }, { principal: 'root_user', traceId: 't-a' })

    // §5.2 lets one bundle spread its rows over up to eight files; a collision declared in the
    // tail displaces the earlier row exactly as much as one declared in the head.
    delete process.env['TZS_SHIM_PATCH']
    process.env['TZS_SHIM_PATCH_FILES'] = JSON.stringify([
      patchClaiming(scratch, 'unrelated-entry'),
      patchClaiming(scratch, 'shared-entry'),
    ])
    const second = await installer.install({ name: 'bundle-b' }, { principal: 'root_user', traceId: 't-b' })
    expect(second.body).toMatchObject({ status: 'overridden' })
    expect(second.body).not.toHaveProperty('restartReason')
  })

  it('reads a double-quoted row id as the same id', async () => {
    installShim()
    const profile = installableProfile()
    const installer = new BundleInstaller({ profileDir: profile, now: () => NOW })
    const scratch = join(profile, 'patches')
    mkdirSync(scratch, { recursive: true })

    process.env['TZS_SHIM_PATCH'] = patchClaiming(scratch, 'shared-entry')
    await installer.install({ name: 'bundle-a' }, { principal: 'root_user', traceId: 't-a' })

    // YAML quoting is the author's choice; `"shared-entry"` and `shared-entry` name one row.
    const quoted = join(scratch, 'quoted.yml')
    writeFileSync(quoted, '- insert:\n  - id: "shared-entry"\n    name: \'@tzs/echo\'\n', 'utf8')
    process.env['TZS_SHIM_PATCH'] = quoted
    const second = await installer.install({ name: 'bundle-b' }, { principal: 'root_user', traceId: 't-b' })
    expect(second.body).toMatchObject({ status: 'overridden' })
  })
})
