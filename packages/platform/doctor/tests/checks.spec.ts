import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DOCTOR_CATEGORIES,
  buildDoctorBundle,
  readZip,
  runDoctorChecks,
  type DoctorCheckResult,
} from '../src/index.ts'

/** Fake home so the identity generalizations have something deterministic to rewrite. */
const FAKE_HOME = process.platform === 'win32' ? 'C:\\Users\\Alice' : '/home/alice'

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tzs-doctor-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function stateDir(): string {
  return join(root, 'state')
}

async function run(overrides: Parameters<typeof runDoctorChecks>[0] = {}): Promise<readonly DoctorCheckResult[]> {
  return runDoctorChecks({ stateDir: stateDir(), homeDir: FAKE_HOME, userName: 'Alice', ...overrides })
}

function find(checks: readonly DoctorCheckResult[], id: string): DoctorCheckResult {
  const found = checks.find((check) => check.id === id)
  if (found === undefined) throw new Error(`missing check ${id}; got ${checks.map((c) => c.id).join(', ')}`)
  return found
}

function categories(checks: readonly DoctorCheckResult[]): string[] {
  return [...new Set(checks.map((check) => check.category))]
}

describe('probe cluster', () => {
  it('reports all eight categories in declaration order', async () => {
    const checks = await run()
    expect(categories(checks)).toEqual([...DOCTOR_CATEGORIES])
    for (const check of checks) {
      expect(check.id.length).toBeGreaterThan(0)
      expect(check.summary.length).toBeGreaterThan(0)
      expect(['pass', 'warn', 'fail']).toContain(check.status)
    }
  })

  it('fails a corrupt store instead of throwing', async () => {
    await mkdir(stateDir(), { recursive: true })
    await writeFile(join(stateDir(), 'orchestrator.sqlite'), 'this is not a database')

    const checks = await run()
    const result = find(checks, 'sqlite.orchestrator.sqlite')
    expect(result.status).toBe('fail')
    expect(result.summary).toContain('unreadable store')
    expect(result.remediation).toBeDefined()
  })

  it('passes a healthy store and reports its user_version', async () => {
    await mkdir(join(stateDir(), 'memory'), { recursive: true })
    const path = join(stateDir(), 'memory', 'ame.sqlite')
    const database = new DatabaseSync(path)
    database.exec('PRAGMA user_version = 7')
    database.close()

    const result = find(await run(), 'sqlite.memory-ame.sqlite')
    expect(result.status).toBe('pass')
    expect(result.summary).toContain('user_version 7')
  })

  it('isolates a probe that overruns its deadline', async () => {
    const checks = await run({
      timeoutMs: 20,
      probes: { env: () => new Promise<never>(() => undefined) },
    })

    expect(categories(checks)).toEqual([...DOCTOR_CATEGORIES])
    const env = find(checks, 'env.probe')
    expect(env.status).toBe('warn')
    expect(env.summary).toContain('probe did not complete')
    expect(env.remediation).toBeDefined()
    // The other seven probes still produced a real verdict.
    expect(find(checks, 'sqlite.stores').status).toBe('pass')
  })

  it('isolates a probe that throws', async () => {
    const checks = await run({
      probes: {
        crashpad: () => {
          throw new Error('boom')
        },
      },
    })

    const result = find(checks, 'crashpad.probe')
    expect(result.status).toBe('warn')
    expect(result.summary).toContain('boom')
    expect(categories(checks)).toEqual([...DOCTOR_CATEGORIES])
  })

  it('warns about unsealed credential records without reading them', async () => {
    const directory = join(stateDir(), 'credentials')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'llm.credentials.json'), '{"api_key":"sentinel-value-must-not-surface"}')
    await writeFile(join(directory, 'search.sealed.json'), 'opaque')

    const checks = await run()
    const plaintext = find(checks, 'credentials.plaintext')
    expect(plaintext.status).toBe('warn')
    expect(plaintext.summary).toContain('llm.credentials.json')
    expect(plaintext.remediation).toBeDefined()

    const coverage = find(checks, 'credentials.seal-coverage')
    expect(coverage.status).toBe('warn')
    expect(coverage.summary).toContain('1/2')

    for (const check of checks) {
      expect(check.summary).not.toContain('sentinel-value-must-not-surface')
    }
  })

  it('passes when every credential record is sealed', async () => {
    const directory = join(stateDir(), 'credentials')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'llm.sealed'), 'opaque')

    const checks = await run()
    expect(find(checks, 'credentials.seal-coverage').status).toBe('pass')
    expect(checks.some((check) => check.id === 'credentials.plaintext')).toBe(false)
  })

  it('fails a profile stuck in recovery_required and warns on a newer schema', async () => {
    const stuck = join(stateDir(), 'profiles', 'alpha')
    await mkdir(stuck, { recursive: true })
    await writeFile(join(stuck, 'package.json'), '{"name":"alpha","version":"1.0.0"}')
    await writeFile(join(stuck, 'operations.json'), '{"schemaVersion":1,"state":"recovery_required"}')

    const future = join(stateDir(), 'profiles', 'beta')
    await mkdir(future, { recursive: true })
    await writeFile(join(future, 'package.json'), '{"name":"beta","version":"2.0.0"}')
    await writeFile(join(future, 'operations.json'), '{"schemaVersion":9,"state":"idle"}')

    const checks = await run()
    expect(find(checks, 'plugins.alpha.package').status).toBe('pass')
    expect(find(checks, 'plugins.alpha.operations').status).toBe('fail')
    expect(find(checks, 'plugins.beta.operations').status).toBe('warn')
  })

  it('summarizes crash dumps without reading their bytes', async () => {
    const directory = join(root, 'crashes')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'renderer.dmp'), 'DUMP-MARKER-7f3a1c-do-not-ship')

    const checks = await run({ crashDir: directory })
    const reports = find(checks, 'crashpad.reports')
    expect(reports.status).toBe('pass')
    expect(reports.summary).toContain('renderer.dmp')
    expect(reports.summary).toContain('contents are not read')

    for (const check of checks) {
      expect(check.summary).not.toContain('DUMP-MARKER-7f3a1c-do-not-ship')
    }
  })

  it('keeps dump bytes out of the bundle', async () => {
    const directory = join(root, 'crashes')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'renderer.dmp'), 'DUMP-MARKER-7f3a1c-do-not-ship')
    const outputPath = join(root, 'bundle.zip')

    await buildDoctorBundle({ stateDir: stateDir(), homeDir: FAKE_HOME, userName: 'Alice', crashDir: directory, outputPath })

    const archive = await readFile(outputPath)
    expect(archive.toString('latin1')).not.toContain('DUMP-MARKER-7f3a1c-do-not-ship')
    for (const entry of readZip(archive)) {
      expect(entry.path.endsWith('.dmp')).toBe(false)
    }
  })

  it('reports provider health from the injected port', async () => {
    const healthy = await run({
      ports: {
        providers: () => [
          { providerId: 'p1', modelId: 'm1', status: 'healthy', consecutiveFailures: 0 },
          { providerId: 'p2', modelId: 'm2', status: 'cooldown', cooldownUntil: '2026-01-01T00:00:00.000Z', consecutiveFailures: 3 },
        ],
      },
    })
    expect(find(healthy, 'providers.configured').status).toBe('warn')
    expect(find(healthy, 'providers.p2.m2').status).toBe('warn')

    const dead = await run({
      ports: { providers: () => [{ providerId: 'p1', modelId: 'm1', status: 'disabled', consecutiveFailures: 9 }] },
    })
    expect(find(dead, 'providers.configured').status).toBe('fail')
    expect(find(dead, 'providers.p1.m1').status).toBe('fail')
  })

  it('reports channels, counts shortcut deferrals, and skips unwired ports', async () => {
    const workspace = join(root, 'ws')
    await mkdir(join(workspace, 'src'), { recursive: true })
    await writeFile(join(workspace, 'src', 'a.ts'), '// shortcut: temporary fallback, replace before release\n')

    const checks = await run({
      workspaceRoot: workspace,
      ports: { channels: () => [{ channelId: 'lark-cli', installed: false }] },
    })
    expect(find(checks, 'channels.lark-cli').status).toBe('warn')
    expect(find(checks, 'debt.shortcuts').summary).toContain('1 shortcut')
    // Ledger entries need distinct ids; two `debt.shortcut-entry` rows would
    // collapse in any consumer that keys results by id.
    expect(find(checks, 'debt.shortcut-entry.1').status).toBe('pass')

    const unwired = await run()
    expect(find(unwired, 'channels.detected').status).toBe('pass')
    expect(find(unwired, 'debt.shortcuts').status).toBe('pass')
    expect(find(unwired, 'providers.configured').status).toBe('pass')
  })
})
