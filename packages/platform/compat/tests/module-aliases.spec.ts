import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DSH_TO_TZS_PACKAGE_ALIASES, resolveDshPackageAlias } from '../src/module-aliases.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../../../..')
const COMPAT_LIB = resolve(REPO_ROOT, 'packages/platform/compat/lib/index.js')
const CORDIS_LIB = resolve(REPO_ROOT, 'vendor/cordis/lib/index.js')

describe('@tzs/compat Host DSH module alias bridge', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  it('rewrites exact and subpath @deepseek-ai/* package specifiers into canonical @tzs/* names', () => {
    expect(DSH_TO_TZS_PACKAGE_ALIASES['@deepseek-ai/cordis']).toBe('@tzs/cordis')
    expect(resolveDshPackageAlias('@deepseek-ai/cordis')).toBe('@tzs/cordis')
    expect(resolveDshPackageAlias('@deepseek-ai/dsh-client-ui-theme/styles/base.css')).toBe(
      '@tzs/client-ui-theme/styles/base.css',
    )
    expect(resolveDshPackageAlias('@tzs/cordis')).toBeUndefined()
    expect(resolveDshPackageAlias('react')).toBeUndefined()
  })

  it('resolves legacy @deepseek-ai/cordis inside an external plugin directory to the identical @tzs/cordis singleton', () => {
    expect(existsSync(COMPAT_LIB)).toBe(true)
    expect(existsSync(CORDIS_LIB)).toBe(true)

    const extDir = mkdtempSync(join(tmpdir(), 'tzs-s1-alias-'))
    cleanups.push(() => rmSync(extDir, { recursive: true, force: true }))
    const pluginFile = join(extDir, 'external-dsh-plugin.mjs')
    writeFileSync(
      pluginFile,
      [
        "import { Context } from '@deepseek-ai/cordis'",
        'export const LegacyContext = Context',
      ].join('\n'),
      'utf8',
    )

    const runnerScript = `
      import assert from 'node:assert/strict'
      import { installDshModuleAliasHook } from ${JSON.stringify(pathToFileURL(COMPAT_LIB).href)}
      import { Context as TzsContext } from ${JSON.stringify(pathToFileURL(CORDIS_LIB).href)}

      const dispose = installDshModuleAliasHook()
      const mod = await import(${JSON.stringify(pathToFileURL(pluginFile).href)})
      assert.equal(mod.LegacyContext, TzsContext, 'Legacy @deepseek-ai/cordis must share Tzs Context identity')
      dispose()
      dispose() // idempotent

      let unhookedFailed = false
      try {
        await import(${JSON.stringify(`${pathToFileURL(pluginFile).href}?afterDispose=1`)})
      } catch {
        unhookedFailed = true
      }
      assert.equal(unhookedFailed, true, 'Deregistering alias hook should restore normal resolution')
      console.log('ALIAS_SINGLETON_OK')
    `

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', runnerScript], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    expect(stdout).toContain('ALIAS_SINGLETON_OK')
  })
})
