// @vitest-environment jsdom
/**
 * S16-1 / M10: the seven Client services the compat baseline does not carry
 * (`configForms`, `layout`, `pluginNavigation`, `modules`, `remote`, `typert`,
 * `remoteAccess`) must all be live on the Client Context after boot.
 *
 * jsdom, because `@tzs/client-shortcuts` reads `document`/`navigator` at module
 * scope and `layout` injects it. The roster is built inline because `webApp`
 * derives the checkout root from `import.meta.url`, which jsdom serves over
 * http (`fileURLToPath` then throws "The URL must be of scheme file").
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseDshClient } from '@tzs/client-modules/client'
import { readPackageTzsManifest, type TzsPackageManifest } from '@tzs/package-manifest'
import { ClientRoster, type ClientRosterRow } from '@tzs/client-test-runtime/src/assembly/roster.ts'
import { createClientTest } from '@tzs/client-test-runtime/src/assembly/vitest.ts'
import { describe, expect } from 'vitest'

const ROOT = process.cwd()

/** The shipped web client roster, read from the same list the page bundles. */
function buildRoster(): ClientRoster {
  const paths: string[] = JSON.parse(readFileSync(resolve(ROOT, 'apps/web/client-packages.json'), 'utf8'))
  const rows = paths.flatMap(path => {
    const manifest = JSON.parse(
      readFileSync(resolve(ROOT, 'packages', path, 'package.json'), 'utf8'),
    ) as TzsPackageManifest
    const declaration = parseDshClient(manifest.name, readPackageTzsManifest(manifest)?.client)
    if (declaration?.platform !== 'web') return []
    return [{
      name: manifest.name,
      inject: declaration.inject ?? [],
      immediately: declaration.immediately === true,
    } satisfies ClientRosterRow]
  })
  return ClientRoster.of(rows)
}

/** Seeds covering every one of the seven services plus their providers. */
const SEEDS = [
  '@tzs/client-ui-settings',
  '@tzs/client-ui-layout',
  '@tzs/client-ui-plugin-manager',
  '@tzs/api-gateway',
  '@tzs/typert-registry',
]

const ROSTER = buildRoster().closure(SEEDS)
const it = createClientTest({ roster: ROSTER })

const SEVEN = ['configForms', 'layout', 'pluginNavigation', 'clientModules', 'remote', 'typert', 'remoteAccess'] as const

describe('S16-1 M10: the seven Client services are live after boot', () => {
  it('exposes every service key and its contract members', async ({ start }) => {
    const client = await start()
    const ctx = client.ctx

    // M10: seven keys, none undefined.
    for (const key of SEVEN) expect(ctx.get(key), key).toBeDefined()

    // R14: configForms needs get/describe/whileServed and developerTools.
    const configForms = ctx.get('configForms') as {
      get: unknown
      describe: unknown
      whileServed: unknown
      developerTools: unknown
    }
    expect(typeof configForms.get).toBe('function')
    expect(typeof configForms.describe).toBe('function')
    expect(typeof configForms.whileServed).toBe('function')
    expect(configForms.developerTools).toBeDefined()

    // layout drives the main panel; pluginNavigation is its settings-side entry.
    const layout = ctx.get('layout') as Record<string, unknown>
    for (const member of ['selectPanel', 'beginNavigation', 'toggleSidebar', 'openRightbar', 'closeRightbar']) {
      expect(typeof layout[member], `layout.${member}`).toBe('function')
    }
    const pluginNavigation = ctx.get('pluginNavigation') as Record<string, unknown>
    expect(typeof pluginNavigation.openList).toBe('function')
    expect(typeof pluginNavigation.openBundle).toBe('function')

    // typert carries the Host contributions registered by the plugin host.
    const typert = ctx.get('typert') as unknown as Record<string, unknown>
    expect(typeof typert.register).toBe('function')
    expect(typeof typert.get).toBe('function')
    expect(typeof typert.list).toBe('function')

    // remote.$host is the fixed Host facts read (no generation counter).
    const remote = ctx.get('remote') as unknown as { $host: Record<string, unknown> }
    expect(Object.keys(remote.$host).sort()).toEqual(['home', 'isLoopback'])

    // remoteAccess asks per action; the test tier answers allow-all.
    const remoteAccess = ctx.get('remoteAccess') as unknown as Record<string, unknown>
    for (const member of ['source', 'whenAccess', 'whenResourceAccess']) {
      expect(typeof remoteAccess[member], `remoteAccess.${member}`).toBe('function')
    }

    // `modules` is the pre-M10 spelling of the same client module system; both must
    // resolve to one instance so a bundle injecting either name sees one table.
    expect(ctx.get('modules')).toBeDefined()
    expect(ctx.get('modules')).toBe(ctx.get('clientModules'))
  }, 120_000)
})
