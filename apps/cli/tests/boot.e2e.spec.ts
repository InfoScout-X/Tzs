/**
 * Launcher smoke tests, driven entirely through the built binary.
 *
 * Each case spawns `apps/cli/lib/bin.js` as a child process and reads only what
 * an operator can read: argv in, stdout/stderr/exit code/timing out. That is
 * deliberately weaker than the in-process lanes — it cannot see a service
 * object — and that weakness is the assertion: a composition that boots in the
 * test harness but cannot be launched is broken in exactly this way.
 *
 * The third case pins exit-without-hanging. The launcher returns while the
 * mounted tree is still alive, so a leaked timer or an effect that never
 * cleared would keep the event loop open; the timeout is the assertion that
 * disposal actually released everything.
 *
 * The desktop shell and its UI join this lane at M2, where they become the
 * subject instead of the CLI entry point.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../../..')
const BIN = join(ROOT, 'apps', 'cli', 'lib', 'bin.js')
const REPO_CONFIG = join(ROOT, 'profiles', 'cordis.yml')

interface RunResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
  readonly elapsedMs: number
}

const scratch: string[] = []

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Run the launcher once and collect everything the outside world can observe.
 * @param args - launcher arguments, excluding the executable.
 * @param timeoutMs - how long the process may run before the test calls it a hang.
 * @returns exit code, both streams, and wall-clock duration.
 */
function runLauncher(args: readonly string[], timeoutMs = 30_000): Promise<RunResult> {
  const started = Date.now()
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(process.execPath, [BIN, ...args], { cwd: ROOT, timeout: timeoutMs }, (error, stdout, stderr) => {
      const elapsedMs = Date.now() - started
      if (error !== null && error.killed === true) {
        rejectPromise(new Error(`the launcher did not exit within ${String(timeoutMs)} ms; something it started is still holding the event loop\n${stderr}`))
        return
      }
      const code = typeof error?.code === 'number' ? error.code : error === null ? 0 : null
      resolvePromise({ code, stdout, stderr, elapsedMs })
    })
  })
}

/**
 * A copy of the checked-in composition, mutated by the caller.
 * @returns the absolute path of the scratch composition.
 */
function isolatedConfig(): string {
  const dir = mkdtempSync(join(ROOT, '.tmp-e2e-'))
  scratch.push(dir)
  const target = join(dir, 'cordis.yml')
  writeFileSync(target, `- id: echo\n  name: '@tzs/echo'\n  config:\n    label: e2e\n    capacity: 4\n`)
  return target
}

describe('tzs launcher', () => {
  it('boots the checked-in composition and reports the echo service', async () => {
    if (!existsSync(BIN)) throw new Error(`${BIN} is missing; run pnpm build before the e2e lane`)
    const result = await runLauncher(['--config', REPO_CONFIG])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('booted')
    expect(result.stdout).toContain('echo service present')
    expect(result.stderr).toBe('')
  })

  it('exits cleanly instead of hanging on a mounted tree', async () => {
    const result = await runLauncher(['--config', REPO_CONFIG])
    expect(result.code).toBe(0)
    // A leaked timer or a disposer that never ran keeps the loop alive; the
    // child would then be killed by the timeout and rejected, not resolved.
    expect(result.elapsedMs).toBeLessThan(20_000)
  })

  it('rejects an unknown flag with the usage line', async () => {
    const result = await runLauncher(['--bogus'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('usage: tzs')
  })

  it('reports a missing config instead of booting an empty tree', async () => {
    const result = await runLauncher(['--config', join(ROOT, 'profiles', 'absent.yml')])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('config not found')
  })

  it('boots a scratch composition and applies its config', async () => {
    const result = await runLauncher(['--config', isolatedConfig()])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('echo service present')
    expect(result.stderr).toBe('')
  })

  it('warns on stderr when a plugin cannot activate', async () => {
    const dir = mkdtempSync(join(ROOT, '.tmp-e2e-'))
    scratch.push(dir)
    const configPath = join(dir, 'cordis.yml')
    writeFileSync(configPath, `- id: missing\n  name: '@tzs/absent'\n`)
    const result = await runLauncher(['--config', configPath])
    // A degraded tree still mounts, but it never reports success silently.
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('did not activate')
    expect(result.stderr).toContain('@tzs/absent')
  })
})
