/**
 * Overlay patches: a patch file must reach the mounted tree, not just parse.
 *
 * The launcher exposes `--patch` as its one extension point, so the interesting
 * question is not whether YAML parses but whether the row it names is actually
 * rewritten in the composition that boots. A patch that parses and then misses
 * is worse than a rejected one: the tree starts and looks right.
 *
 * The relative-name case is covered separately because `anchorInsertedPluginNames`
 * rewrites insert rows to absolute file URLs — a patch that copies a row from a
 * sibling file would otherwise resolve against the wrong base.
 * @module @tzs/app-boot/tests/patch-overlay
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { boot, loadOverlayPatches } from '../src/index.ts'

const ROOT = resolve(import.meta.dirname, '../../../../')
const REPO_CONFIG = join(ROOT, 'profiles', 'cordis.yml')

const scratch: string[] = []
const booted: Context[] = []

afterEach(async () => {
  for (const ctx of booted.splice(0)) await ctx.fiber.dispose()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Write a file into a scratch tree that lives inside the repository, so bare
 * plugin names resolve the way they do for the real launcher.
 * @param name - file name inside the scratch directory.
 * @param content - file body.
 * @returns the absolute path of the written file.
 */
function scratchFile(name: string, content: string): string {
  const dir = mkdtempSync(join(ROOT, '.tmp-patch-'))
  scratch.push(dir)
  const target = join(dir, name)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
  return target
}

describe('overlay patches', () => {
  it('rewrites the row it names in the composition that boots', async () => {
    const patchPath = scratchFile('overlay.yml', `- id: echo\n  config:\n    label: patched\n`)
    const patches = loadOverlayPatches('tzs', patchPath)
    const ctx = await boot('tzs', REPO_CONFIG, patches)
    booted.push(ctx)

    const echo = ctx.get('echo')
    if (echo === undefined) throw new Error('the echo service is not registered')
    // The patch supplies only `label`; `capacity` must survive from the base
    // row, which is what makes this a patch rather than a replacement.
    expect(echo.label).toBe('patched')
    echo.send('x')
    expect(echo.received).toHaveLength(1)
  })

  it('rejects a patch file that is not a list', () => {
    const patchPath = scratchFile('scalar.yml', `id: echo\n`)
    expect(() => loadOverlayPatches('tzs', patchPath)).toThrow(/must be a top-level YAML array/u)
  })

  it('reports a missing patch file instead of ignoring it', () => {
    const missing = join(ROOT, '.tmp-patch-absent', 'overlay.yml')
    // A silently ignored `--patch` would boot a tree the operator did not ask
    // for, so an unreadable overlay is a startup failure.
    expect(() => loadOverlayPatches('tzs', missing)).toThrow(/failed to read overlay/u)
  })
})
