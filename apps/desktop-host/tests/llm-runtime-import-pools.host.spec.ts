/**
 * R12 / R15 (S20.3): `importExistingPools` must never reach into an operator's
 * home directory or a fixed drive on its own.
 *
 * The scan is a read-only import from explicitly configured sources: nothing is
 * scanned unless an operator names the directories through `TZS_IMPORT_POOLS_DIRS`
 * or the runtime options. Both behaviours are pinned here — the zero-scan default
 * and the untouched source tree — because a re-added `homedir()` fallback would
 * silently read a real machine's credentials inside a test run.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  IMPORT_POOLS_DIRS_ENV,
  resolveImportPoolDirs,
  startDesktopLlmRuntime,
  type DesktopLlmRuntime,
} from '../src/llm-runtime.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Booted runtime with its own state dir, disposed when the test ends. */
async function boot(options: { importPoolDirs?: readonly string[] } = {}): Promise<DesktopLlmRuntime> {
  const stateDir = mkdtempSync(join(tmpdir(), 'tzs-import-state-'))
  cleanups.push(() => {
    rmSync(stateDir, { recursive: true, force: true })
  })
  const runtime = await startDesktopLlmRuntime({
    stateDir,
    ...(options.importPoolDirs === undefined ? {} : { importPoolDirs: options.importPoolDirs }),
  })
  cleanups.push(() => runtime.dispose())
  return runtime
}

/** Run the optional port member `startDesktopLlmRuntime` always wires. */
async function importPools(runtime: DesktopLlmRuntime) {
  const run = runtime.port.importExistingPools
  if (run === undefined) throw new Error('startDesktopLlmRuntime did not wire importExistingPools')
  return await run()
}

/** Isolated source tree holding one WorkBuddy credential JSON. */
function sourceTree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-import-source-'))
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(join(dir, 'backup'))
  writeFileSync(join(dir, 'backup', 'account.json'), JSON.stringify({
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    uid: 'uid-1',
    domain: 'codebuddy.cn',
    expiresAtMs: 0,
  }))
  writeFileSync(join(dir, 'notes.txt'), 'not an account')
  return dir
}

/** Every path under `dir` with its mtime, so a write anywhere would show up. */
function snapshot(dir: string): Record<string, number> {
  const entries: Record<string, number> = {}
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      entries[full] = statSync(full).mtimeMs
      if (entry.isDirectory()) walk(full)
    }
  }
  walk(dir)
  return entries
}

describe('resolveImportPoolDirs', () => {
  it('scans nothing when neither options nor the environment name a source', () => {
    expect(resolveImportPoolDirs(undefined, {})).toEqual([])
    expect(resolveImportPoolDirs([], {})).toEqual([])
  })

  it('splits the environment variable on the platform delimiter and drops empty entries', () => {
    const dirs = resolveImportPoolDirs(undefined, {
      [IMPORT_POOLS_DIRS_ENV]: ['/a', ' /b ', ''].join(delimiter),
    })
    expect(dirs).toEqual(['/a', '/b'])
  })

  it('prefers explicit options over the environment', () => {
    expect(resolveImportPoolDirs(['/explicit'], { [IMPORT_POOLS_DIRS_ENV]: '/from-env' })).toEqual(['/explicit'])
  })
})

describe('importExistingPools', () => {
  it('imports nothing and touches no directory when no source is configured', async () => {
    const runtime = await boot()
    const result = await importPools(runtime)
    expect(result).toMatchObject({ importedWorkBuddy: 0, importedChannelPack: 0 })
    expect((await runtime.workbuddyCnPool.listAccounts())).toEqual([])
    expect((await runtime.workbuddyGlobalPool.listAccounts())).toEqual([])
  })

  it('reads an explicitly configured source without modifying it', async () => {
    const source = sourceTree()
    const past = new Date('2020-01-02T03:04:05Z')
    for (const path of Object.keys(snapshot(source))) utimesSync(path, past, past)
    const before = snapshot(source)

    const runtime = await boot({ importPoolDirs: [source] })
    const result = await importPools(runtime)

    expect(result).toMatchObject({ importedWorkBuddy: 1, importedChannelPack: 0 })
    expect((await runtime.workbuddyCnPool.listAccounts()).map(account => account.id)).toHaveLength(1)
    // Source tree is input only: same entries, same mtimes, no new files.
    expect(snapshot(source)).toEqual(before)
  })
})
