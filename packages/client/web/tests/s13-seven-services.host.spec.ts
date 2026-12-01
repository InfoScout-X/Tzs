/**
 * S16-1 / M10 (host half): what a real `boot()` profile publishes, and where
 * the seven-service boundary actually sits.
 *
 * Only `clientModules` (the node half of `@tzs/client-modules`), `typert` and
 * `remoteAccess` have Host providers; `configForms`, `layout`,
 * `pluginNavigation` and `remote` exist only under the client entry points of
 * their packages. M10 is therefore proven on the Client context — see
 * `s13-seven-services.client.spec.ts` — and this file pins the Host-side
 * boundary so a future Host provider of one of those four keys is noticed
 * rather than silently absorbed.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@tzs/app-boot'
import type { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const dirs: string[] = []
const contexts: Context[] = []

/** The three Host providers the seven-service set relies on, as built entry points. */
const HOST_ROWS = [
  join(ROOT, 'packages', 'client', 'modules', 'lib', 'index.js'),
  join(ROOT, 'packages', 'typert', 'registry', 'lib', 'index.js'),
  join(ROOT, 'packages', 'api', 'remote-access', 'lib', 'index.js'),
]

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Write a throwaway profile. Rows must be absolute file URLs of built entries:
 * the Loader resolves through Node ESM and does not read tsconfig paths.
 */
function writeProfile(rows: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-s16-host-'))
  dirs.push(dir)
  const path = join(dir, 'cordis.yml')
  writeFileSync(path, rows.map((name, index) => `- id: row${String(index)}\n  name: '${name}'\n`).join(''))
  return path
}

describe('S16-1 M10: the Host publishes three of the seven services', () => {
  it('provides clientModules, typert and remoteAccess, and none of the Client-only four', async () => {
    const ctx = await boot('tzs', writeProfile(HOST_ROWS))
    contexts.push(ctx)

    expect(ctx.get('clientModules')).toBeDefined()
    expect(ctx.get('typert')).toBeDefined()
    expect(ctx.get('remoteAccess')).toBeDefined()

    // Client-only providers: absent here by construction, present after the Client boots.
    expect(ctx.get('configForms')).toBeUndefined()
    expect(ctx.get('layout')).toBeUndefined()
    expect(ctx.get('pluginNavigation')).toBeUndefined()
    expect(ctx.get('remote')).toBeUndefined()
  }, 120_000)
})
