/**
 * Conformance lane: a real composition must survive load, unload, reload, and
 * restart through the actual Loader, not through a test double.
 *
 * The distinction matters because the interesting failures live in the
 * lifecycle, not in the call: a service that leaks its registration, an effect
 * that outlives its owner, a config value that only updates after a restart.
 * Every assertion here therefore goes through `boot`, `mountRootInclude`, or an
 * `Entry` mutation, and reads the composition back through `ctx.get`.
 *
 * Every mutation is followed by `loader.await()`: a loader edit only queues the
 * mount or unmount, and the service tree converges afterwards. Asserting before
 * that convergence tests the queue, not the composition.
 * @module @tzs/cli/tests/composition
 */

import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { boot, mountRootInclude } from '@tzs/app-boot'
import type { EchoService } from '@tzs/echo'
import type Loader from '@tzs/cordis-plugin-loader'
import { Context, FiberState } from '@tzs/cordis'

const ROOT = resolve(import.meta.dirname, '../../..')
const REPO_CONFIG = join(ROOT, 'profiles', 'cordis.yml')

const scratch: string[] = []
const booted: Context[] = []

afterEach(async () => {
  for (const ctx of booted.splice(0)) await ctx.fiber.dispose()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Copy the repository composition into a private directory so a test can
 * rewrite it. The directory stays inside the repository on purpose: bare
 * plugin names resolve from the config file's package scope, so a composition
 * outside the workspace could not reach the same packages the real one does.
 */
function isolatedConfig(): string {
  const dir = mkdtempSync(join(ROOT, '.tmp-conformance-'))
  scratch.push(dir)
  const target = join(dir, 'cordis.yml')
  copyFileSync(REPO_CONFIG, target)
  return target
}

async function bootConfig(configPath: string): Promise<Context> {
  const ctx = await boot('tzs', configPath)
  booted.push(ctx)
  return ctx
}

function loaderOf(ctx: Context): Loader {
  const loader = ctx.get('loader')
  if (loader === undefined) throw new Error('the loader service is not registered')
  return loader
}

function echoOf(ctx: Context): EchoService {
  const echo = ctx.get('echo')
  if (echo === undefined) throw new Error('the echo service is not registered')
  return echo
}

function includeEntryOf(ctx: Context) {
  const entry = [...loaderOf(ctx).entries()].find(row => row.options.id === 'include')
  if (entry === undefined) throw new Error('the root include entry is not mounted')
  return entry
}

describe('composition conformance', () => {
  it('unloads a composition without leaving its service behind', async () => {
    const ctx = await bootConfig(isolatedConfig())
    echoOf(ctx)

    await includeEntryOf(ctx).update({ disabled: true })
    await loaderOf(ctx).await()

    expect(ctx.get('echo')).toBeUndefined()
    // The tree is still healthy: the plugin is gone, not the runtime.
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)
  })

  it('restores the service when the composition is re-enabled', async () => {
    const ctx = await bootConfig(isolatedConfig())
    const entry = includeEntryOf(ctx)
    await entry.update({ disabled: true })
    await loaderOf(ctx).await()
    expect(ctx.get('echo')).toBeUndefined()

    await entry.update({ disabled: false })
    await loaderOf(ctx).await()

    const echo = echoOf(ctx)
    expect(echo.label).toBe('boot')
    // A fresh instance: the previous one was disposed with its fiber.
    expect(echo.received).toEqual([])
  })

  it('mounts the composition again after the root include is removed', async () => {
    const configPath = isolatedConfig()
    const ctx = await bootConfig(configPath)
    expect(echoOf(ctx).label).toBe('boot')

    loaderOf(ctx).remove('include')
    await loaderOf(ctx).await()
    expect(ctx.get('echo')).toBeUndefined()

    await mountRootInclude(ctx, configPath)
    await loaderOf(ctx).await()

    expect(echoOf(ctx).label).toBe('boot')
  })

  it('boots a rewritten composition into the new values', async () => {
    const configPath = isolatedConfig()
    writeFileSync(configPath, readFileSync(configPath, 'utf8').replace('label: boot', 'label: rewritten'))

    const ctx = await bootConfig(configPath)

    expect(echoOf(ctx).label).toBe('rewritten')
  })

  it('reports a missing plugin as an inactive entry instead of a silent tree', async () => {
    const configPath = isolatedConfig()
    writeFileSync(configPath, readFileSync(configPath, 'utf8').replace("name: '@tzs/echo'", "name: '@tzs/absent'"))

    const ctx = await bootConfig(configPath)

    expect(ctx.get('echo')).toBeUndefined()
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)
    // A failed import never reaches `registry.plugin`, so the row has no fiber
    // at all; that absence is what `auditStartupEntries` turns into a warning.
    const echoRow = [...loaderOf(ctx).entries()].find(row => row.options.id === 'echo')
    expect(echoRow?.options.name).toBe('@tzs/absent')
    expect(echoRow?.fiber).toBeUndefined()
  })
})
