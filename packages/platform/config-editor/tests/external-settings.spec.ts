/**
 * 复用形态: F4 | 来源: packages/platform/settings/tests/*.spec.ts 的临时 profile 写法
 *
 * External plugin settings store: a profile-scoped document for plugins that own
 * no Loader entry. Values written by two saves of the same plugin must not
 * interleave, and the document must stay a valid JSON object.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExternalPluginSettings } from '../src/external-settings.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function profile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-a04-external-settings-'))
  dirs.push(dir)
  return dir
}

describe('ExternalPluginSettings', () => {
  it('round-trips a saved config and keeps the document private', async () => {
    const dir = profile()
    const store = new ExternalPluginSettings(dir)
    await store.write('synthetic-plugin', { regions: { cn: { enabled: true } } })

    const reopened = new ExternalPluginSettings(dir)
    expect(await reopened.read('synthetic-plugin')).toEqual({ regions: { cn: { enabled: true } } })
    expect(await reopened.read('never-saved')).toBeUndefined()

    const document = JSON.parse(readFileSync(join(dir, 'external-plugin-settings.json'), 'utf8')) as { version: number }
    expect(document.version).toBe(1)
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'external-plugin-settings.json')).mode & 0o777).toBe(0o600)
    }
  })

  it('serializes concurrent read-modify-write of the same plugin', async () => {
    const dir = profile()
    const store = new ExternalPluginSettings(dir)
    await store.write('synthetic-plugin', { count: 0 })

    await Promise.all(Array.from({ length: 8 }, () => store.update('synthetic-plugin', (current) => ({
      ...current,
      count: Number(current.count ?? 0) + 1,
    }))))

    expect(await store.read('synthetic-plugin')).toEqual({ count: 8 })
  })
})
