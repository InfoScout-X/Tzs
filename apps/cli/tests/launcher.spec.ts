/**
 * The launcher contract: `tzs [--config] [--patch] [--profile] [--snapshot]` must keep
 * parsing exactly as before, and a subcommand word must never be mistaken for a flag.
 * @module @tzs/cli/tests/launcher
 */

import { describe, expect, it } from 'vitest'
import { parseLauncherArguments } from '../src/bin.ts'
import { runMain } from './helpers/run.ts'

describe('parseLauncherArguments', () => {
  it('keeps the bare launcher defaults', () => {
    const args = parseLauncherArguments([])
    expect(args.config.endsWith('cordis.yml')).toBe(true)
    expect(args.patches).toEqual([])
    expect(args.snapshotMode).toBe('off')
    expect(args.profile).toBeUndefined()
  })

  it('keeps accepting every historical flag', () => {
    const args = parseLauncherArguments([
      '--config',
      'profiles/custom.yml',
      '--patch',
      'a.json',
      '--patch',
      'b.json',
      '--snapshot',
      'replay',
      '--profile',
      'minimal',
    ])
    expect(args.config.endsWith('custom.yml')).toBe(true)
    expect(args.patches).toHaveLength(2)
    expect(args.snapshotMode).toBe('replay')
    expect(args.profile).toBe('minimal')
  })

  it('still rejects an unknown flag and a stray positional', () => {
    expect(() => parseLauncherArguments(['--nope'])).toThrow(/unknown|Unknown|option/u)
    expect(() => parseLauncherArguments(['stray'])).toThrow()
  })
})

describe('main dispatch', () => {
  it('keeps the launcher usage line on a bad flag', async () => {
    const result = await runMain(['--nope'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('usage: tzs')
    expect(result.stderr).toContain('--config')
  })

  it('sends a known subcommand to its own handler', async () => {
    const result = await runMain(['rollback'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('usage: tzs rollback')
  })

  it('leaves an unknown word to the launcher, which refuses it as a positional', async () => {
    const result = await runMain(['frobnicate'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('usage: tzs')
    expect(result.stderr).not.toContain('usage: tzs rollback')
  })

  it('names the five families in the usage line', async () => {
    const result = await runMain(['doctor', '--nope'])
    expect(result.code).toBe(2)
    const usage = await runMain(['--nope'])
    for (const word of ['rollback', 'doctor', 'backup', 'restore', 'eval', 'autoloop']) {
      expect(usage.stderr).toContain(word)
    }
  })

  it('still routes a flag-led invocation to the launcher, not to a handler', async () => {
    const result = await runMain(['--config', 'profiles/does-not-exist.yml'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('config not found')
    expect(result.stderr).not.toContain('usage: tzs rollback')
  })
})
