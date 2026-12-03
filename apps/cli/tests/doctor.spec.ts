/**
 * `tzs doctor`: eight probes over a scratch state directory, the JSON shape scripts
 * consume, the strict exit code, and the fail-closed bundle that must never leave a
 * file behind when the redaction gate refuses.
 * @module @tzs/cli/tests/doctor
 */

import { existsSync } from 'node:fs'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOCTOR_CATEGORIES } from '@tzs/doctor'
import { V03_ERROR_CODES } from '@tzs/contracts'
import { jsonOf, runMain, scratchDirs } from './helpers/run.ts'

/** A token with no vendor prefix but enough entropy for the stage-2 gate to refuse. */
const KEY_MATERIAL = 'Zq7RtYb3Xk9LmN4pQ2sV8wD6aH1jE5u'

let scratch: ReturnType<typeof scratchDirs>
let stateDir: string

beforeEach(async () => {
  scratch = scratchDirs()
  stateDir = await scratch.create('doctor')
})

afterEach(async () => {
  await scratch.cleanup()
})

describe('tzs doctor', () => {
  it('reports every probe in one JSON document', async () => {
    const result = await runMain(['doctor', '--state-dir', stateDir, '--json'])

    expect(result.code).toBe(0)
    const payload = jsonOf(result)
    expect(payload['ok']).toBe(true)
    expect(payload['stateDir']).toBe(stateDir)
    const checks = payload['checks'] as { id: string; category: string; status: string; summary: string }[]
    expect(checks.length).toBeGreaterThanOrEqual(DOCTOR_CATEGORIES.length)
    for (const category of DOCTOR_CATEGORIES) {
      expect(checks.some((check) => check.category === category)).toBe(true)
    }
    for (const check of checks) {
      expect(['pass', 'warn', 'fail']).toContain(check.status)
      expect(check.summary.length).toBeGreaterThan(0)
    }
  })

  it('prints one line per check in text mode', async () => {
    const result = await runMain(['doctor', '--state-dir', stateDir])

    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/pass\s+env\.node-version/u)
    expect(result.stdout).toContain('checks (')
  })

  it('exits 0 under --strict when nothing fails', async () => {
    const result = await runMain(['doctor', '--state-dir', stateDir, '--strict'])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('fail 0')
  })

  it('exits non-zero under --strict when a probe fails', async () => {
    await mkdir(join(stateDir, 'profiles', 'broken'), { recursive: true })
    await writeFile(join(stateDir, 'profiles', 'broken', 'package.json'), '{"name":"broken","version":"0.0.0"}')
    await writeFile(join(stateDir, 'profiles', 'broken', 'operations.json'), '{"schemaVersion":1,"state":"recovery_required"}')

    const result = await runMain(['doctor', '--state-dir', stateDir, '--json', '--strict'])

    expect(result.code).toBe(1)
    const checks = jsonOf(result)['checks'] as { id: string; status: string }[]
    expect(checks.some((check) => check.status === 'fail')).toBe(true)
  })

  it('writes a redacted bundle that carries the report and the summary', async () => {
    const bundle = join(stateDir, 'out', 'doctor.zip')

    const result = await runMain(['doctor', '--state-dir', stateDir, '--bundle', bundle, '--json'])

    expect(result.code).toBe(0)
    expect(existsSync(bundle)).toBe(true)
    expect(jsonOf(result)['bundlePath']).toBe(bundle)
  })

  it('refuses to write a bundle that would leak key material', async () => {
    // The profile name reaches a check id, and the report is what the gate scans.
    const profileDir = join(stateDir, 'profiles', KEY_MATERIAL)
    await mkdir(profileDir, { recursive: true })
    const bundle = join(stateDir, 'leaky.zip')

    const result = await runMain(['doctor', '--state-dir', stateDir, '--bundle', bundle, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)['code']).toBe(V03_ERROR_CODES.E28)
    expect(existsSync(bundle)).toBe(false)
    const leftovers = await readdir(stateDir).catch(() => [] as string[])
    expect(leftovers.filter((name) => name.includes('leaky.zip'))).toEqual([])
  })

  it('rejects a positional and a broken bundle destination', async () => {
    const positional = await runMain(['doctor', 'extra', '--state-dir', stateDir])
    expect(positional.code).toBe(2)
    expect(positional.stderr).toContain('unexpected argument')

    const badDestination = await runMain(['doctor', '--state-dir', stateDir, '--bundle', ''])
    expect(badDestination.code).toBe(2)
  })
})
