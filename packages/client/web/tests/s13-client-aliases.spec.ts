import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DSH_CLIENT_MODULE_ALIASES, createClientModuleLoader, resolveClientDshAlias } from '../src/index.ts'

/**
 * S13 / spec §6.4 — the Node-side aliases must also answer in the browser.
 *
 * The browser cannot import `@tzs/compat` (it installs a `node:module` hook), so the
 * table is generated from that package's source by
 * `tools/aliases/gen-client-aliases.mts`. Derivation is asserted by re-running the
 * generator; resolution is asserted against the loader the bundles actually use.
 */

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PACKAGE_ROOT, '../../..')
const GENERATOR = resolve(REPO_ROOT, 'tools/aliases/gen-client-aliases.mts')
const NODE_TABLE = resolve(REPO_ROOT, 'packages/platform/compat/src/module-aliases.ts')

/** The Node-side keys, read as text so this spec stays dependency-free. */
function nodeSideKeys(): string[] {
  const source = readFileSync(NODE_TABLE, 'utf8')
  const block = source.slice(source.indexOf('DSH_TO_TZS_PACKAGE_ALIASES'))
  return [...block.matchAll(/^\s*'(@deepseek-ai\/[^']+)':/gmu)].map((match) => match[1]!)
}

describe('@tzs/client-web browser-side DSH aliases (S13-c)', () => {
  it('carries every alias the Node side declares, with identical targets', () => {
    const nodeKeys = nodeSideKeys()
    expect(nodeKeys.length).toBeGreaterThan(150)
    expect(Object.keys(DSH_CLIENT_MODULE_ALIASES)).toStrictEqual([...nodeKeys].sort())
    expect(Object.isFrozen(DSH_CLIENT_MODULE_ALIASES)).toBe(true)
    expect(DSH_CLIENT_MODULE_ALIASES['@deepseek-ai/dsh-settings']).toBe('@tzs/settings')
    expect(DSH_CLIENT_MODULE_ALIASES['@deepseek-ai/dsh-client-ui-slots']).toBe('@tzs/client-ui-slots')
  })

  it('resolves a bare legacy specifier and preserves a subpath', () => {
    expect(resolveClientDshAlias('@deepseek-ai/dsh-client-ui-slots')).toBe('@tzs/client-ui-slots')
    expect(resolveClientDshAlias('@deepseek-ai/dsh-settings/types')).toBe('@tzs/settings/types')
    expect(resolveClientDshAlias('@deepseek-ai/dsh-typert-protocol/remote-info')).toBe('@tzs/typert-protocol/remote-info')
    expect(resolveClientDshAlias('react')).toBeUndefined()
    expect(resolveClientDshAlias('@deepseek-ai/dsh-not-a-package')).toBeUndefined()
    // The rewrite is table-only: it maps the roster package even before the port
    // lands it in the workspace. Whether the target resolves is the loader's call.
    expect(resolveClientDshAlias('@deepseek-ai/dsh-api-gateway/client')).toBe('@tzs/api-gateway/client')
    expect(resolveClientDshAlias('@deepseek-ai/dsh-client-ui-chat/client')).toBe('@tzs/client-ui-chat/client')
  })

  it('answers a legacy request at load time, not only from the pre-registered set', () => {
    const loader = createClientModuleLoader()
    expect(loader.require('@tzs/client-ui-slots')['SlotCore']).toBeDefined()
    // Not pre-registered under the legacy name by any install step; resolved on demand.
    expect(loader.require('@deepseek-ai/dsh-client-ui-slots')['SlotCore']).toBeDefined()
    // A name with no alias entry still reports the specifier the bundle asked for.
    expect(() => loader.require('@deepseek-ai/dsh-not-a-package')).toThrow(
      /@deepseek-ai\/dsh-not-a-package/u,
    )
    // An aliased-but-unported package fails on the mapped name, naming the target the
    // loader could not satisfy — not the legacy spelling the bundle used.
    expect(() => loader.require('@deepseek-ai/dsh-api-gateway')).toThrow(/@tzs\/api-gateway/u)
  })

  it.skipIf(!existsSync(GENERATOR))('keeps the generated table byte-identical to a fresh run', () => {
    const output = execFileSync(process.execPath, [GENERATOR, '--check'], { cwd: REPO_ROOT, encoding: 'utf8' })
    expect(output).toContain('up to date')
  })
})
