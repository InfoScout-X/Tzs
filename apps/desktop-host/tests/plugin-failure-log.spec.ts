/**
 * A04 / F2: a failed external plugin must leave a durable reason behind.
 *
 * The Shell used to discard the Host's stderr, so a plugin that refused to load
 * looked like a silent `exit 1`. This pins the file the Workbench now writes.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_FAILURE_LOG, installExternalPluginProcessGuard, recordPluginFailure } from '../src/plugin-failure-log.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-plugin-failure-log-'))
  dirs.push(dir)
  return dir
}

describe('plugin failure log', () => {
  it('appends one JSON line per failed activation', () => {
    const stateDir = tempDir()
    recordPluginFailure(stateDir, 'a04-broken', 'External plugin "a04-broken" failed to load: boom')
    recordPluginFailure(stateDir, 'a04-worse', 'integrity mismatch')

    const lines = readFileSync(join(stateDir, PLUGIN_FAILURE_LOG), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      pluginId: 'a04-broken',
      message: expect.stringContaining('failed to load: boom'),
      at: expect.any(String),
    })
    expect(JSON.parse(lines[1]!)).toMatchObject({ pluginId: 'a04-worse', message: 'integrity mismatch' })
  })

  it('never throws when the state directory cannot be written', () => {
    const dir = tempDir()
    const blocked = join(dir, 'blocked')
    writeFileSync(blocked, 'not a directory', 'utf8')
    expect(() => { recordPluginFailure(blocked, 'x', 'y') }).not.toThrow()
  })

  it('files a late plugin rejection and keeps the process listening', () => {
    const stateDir = tempDir()
    const listenersBefore = process.listenerCount('unhandledRejection')
    const dispose = installExternalPluginProcessGuard(stateDir)
    try {
      process.emit('unhandledRejection', new Error('a04 async rejection exploded'), Promise.resolve())
      process.emit('uncaughtException', new Error('a04 async throw exploded'))
    } finally {
      dispose()
    }
    expect(process.listenerCount('unhandledRejection')).toBe(listenersBefore)

    const lines = readFileSync(join(stateDir, PLUGIN_FAILURE_LOG), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      pluginId: 'external-plugin',
      message: expect.stringContaining('unhandled rejection: Error: a04 async rejection exploded'),
    })
    expect(JSON.parse(lines[1]!)).toMatchObject({
      message: expect.stringContaining('uncaught exception: Error: a04 async throw exploded'),
    })
  })
})
