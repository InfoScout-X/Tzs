import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DirectoryLockedError, SCHEMA_VERSION, lockHeldBySomeone } from '@tzs/orchestration-store'
import { runConfig } from '../src/profile-boot.ts'

const CONFIG = fileURLToPath(new URL('../../../profiles/cordis.yml', import.meta.url))
const scratch: string[] = []

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'tzs-launch-state-'))
  scratch.push(directory)
  return directory
}

/** Every wait here is zero: these tests assert the refusal, not the restart grace period. */
const NO_WAIT = 0

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('launcher state ownership', () => {
  it('publishes the opened state directory to plugins', async () => {
    const directory = stateDirectory()
    const app = await runConfig({ configPath: CONFIG, stateDirectory: directory, stateWaitMs: NO_WAIT })
    try {
      const state = app.ctx.get('orchestratorState')
      if (state === undefined) throw new Error('the launcher did not provide orchestratorState')
      expect(state.directory).toBe(directory)
      expect(state.store.get('store.schema')).toBe(SCHEMA_VERSION)
      expect(state.previousVersion).toBeUndefined()
    } finally {
      await app.dispose()
    }
  })

  it('refuses a second Host on the same state directory', async () => {
    const directory = stateDirectory()
    const first = await runConfig({ configPath: CONFIG, stateDirectory: directory, stateWaitMs: NO_WAIT })
    try {
      await expect(runConfig({ configPath: CONFIG, stateDirectory: directory, stateWaitMs: NO_WAIT }))
        .rejects.toBeInstanceOf(DirectoryLockedError)
    } finally {
      await first.dispose()
    }
    // The refused launch released its own resources, so the directory opens once the holder leaves.
    const second = await runConfig({ configPath: CONFIG, stateDirectory: directory, stateWaitMs: NO_WAIT })
    try {
      expect(second.ctx.get('orchestratorState')?.previousVersion).toBe(SCHEMA_VERSION)
    } finally {
      await second.dispose()
    }
  })

  it('boots without a state directory when none is configured', async () => {
    const app = await runConfig({ configPath: CONFIG })
    try {
      expect(app.ctx.get('orchestratorState')).toBeUndefined()
      expect(app.ctx.get('echo')).toBeDefined()
    } finally {
      await app.dispose()
    }
  })

  it('releases the state directory when boot fails', async () => {
    const directory = stateDirectory()
    await expect(runConfig({
      configPath: join(directory, 'absent.yml'),
      stateDirectory: directory,
      stateWaitMs: NO_WAIT,
    })).rejects.toThrow()
    // A failed boot must not leave the directory locked against the next launch.
    expect(await lockHeldBySomeone(directory)).toBe(false)
    const app = await runConfig({ configPath: CONFIG, stateDirectory: directory, stateWaitMs: NO_WAIT })
    try {
      expect(app.ctx.get('orchestratorState')?.directory).toBe(directory)
    } finally {
      await app.dispose()
    }
  })

  it('removes the process listeners this launch installed', async () => {
    const before = { term: process.listenerCount('SIGTERM'), int: process.listenerCount('SIGINT') }
    const app = await runConfig({ configPath: CONFIG })
    expect(process.listenerCount('SIGTERM')).toBe(before.term + 1)
    await app.dispose()
    // A host that boots and stops repeatedly must not accumulate handlers until it leaks a warning.
    expect(process.listenerCount('SIGTERM')).toBe(before.term)
    expect(process.listenerCount('SIGINT')).toBe(before.int)
  })
})
