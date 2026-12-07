// reuse-exempt: Exercises the Desktop Host settings/credentials controllers in an isolated temporary profile.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SettingsController from '@tzs/api-settings-controller'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@tzs/app-boot'
import ConfigEditor from '@tzs/config-editor'
import { Context } from '@tzs/cordis'
import SettingsForms from '@tzs/settings'
import LocalCredentialProvider from '@tzs/credentials-local'
import { parseProviderSettings as parseByok } from '@tzs/llm-provider-byok'
import { parseProviderSettings as parseOllama } from '@tzs/llm-provider-ollama'
import { onTestFinished, expect, it, vi } from 'vitest'
import { createModelPluginSettings } from '../src/model-plugin-settings.ts'

const OLLAMA = 'llm-provider-ollama'
const BYOK = 'llm-provider-byok'
const entries = [
  { settingsNs: OLLAMA, parseProviderSettings: parseOllama },
  { settingsNs: BYOK, parseProviderSettings: parseByok },
]

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-model-plugin-settings-'))
  const credentialRoot = new Context()
  await credentialRoot.plugin(LocalCredentialProvider, { path: join(dir, 'test-credentials.yaml') })
  const bridge = createModelPluginSettings(dir)
  const refresh = vi.fn<(ns: string, config?: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined)
  bridge.watchCredentials(credentialRoot, refresh)

  const profileDir = join(dir, 'profiles', 'desktop')
  initProfile(profileDir, [])
  const installAnchor = join(dir, 'package.json')
  const configPath = join(profileDir, 'cordis.yml')
  writeFileSync(installAnchor, '{"name":"model-settings-test"}')
  writeFileSync(configPath, '[]')
  const profile: ProfileContext = {
    name: 'desktop', startedBundles: [], dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml'),
    installAnchor, cwd: dir, home: dir, overlayPaths: [], telemetryDisabledEnv: undefined,
  }

  async function start() {
    const ctx = await boot('tzs', configPath, readProfilePatches('tzs', profile), (config) => {
      config.provide('profileContext', profile)
      config.reflect.provide('credentials', credentialRoot.credentials)
    })
    await ctx.plugin(ConfigEditor)
    await ctx.plugin(SettingsForms)
    await ctx.plugin(SettingsController)
    await bridge.mount(ctx, entries, refresh)
    return { stop: () => ctx.fiber.dispose(), settings: ctx.settingsController, credentials: ctx.credentialsController }
  }

  const running = await start()
  onTestFinished(async () => {
    try {
      await running.stop()
      await credentialRoot.fiber.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  return { ...running, start, dir, refresh, bridge }
}

it('applies and persists model settings through the desktop controller, including stale revision and restart checks', async () => {
  const f = await fixture()
  const initial = f.settings.describe().namespaces.find(row => row.ns === OLLAMA)
  expect(initial).toMatchObject({ autoGenerate: false, value: { baseUrl: 'http://127.0.0.1:11434' } })
  const baseUrl = 'http://127.0.0.1:11777'
  const next = await f.settings.mutate(OLLAMA, [{ op: 'set', path: ['baseUrl'], value: baseUrl }], initial?.revision)
  expect(next).toMatchObject({ value: { baseUrl }, user: { baseUrl } })
  expect(f.refresh).toHaveBeenCalledExactlyOnceWith(OLLAMA, { baseUrl })
  await expect(f.settings.update(OLLAMA, { baseUrl: 'http://127.0.0.1:11999' }, initial?.revision)).rejects.toMatchObject({ code: 'settings/conflict' })
  expect(await f.bridge.read(OLLAMA)).toEqual({ baseUrl })
  await f.stop()
  const restarted = await f.start()
  onTestFinished(() => restarted.stop())
  expect(restarted.settings.describe().namespaces.find(row => row.ns === OLLAMA)?.value).toEqual({ baseUrl })
})

it('does not persist rejected raw secrets, and restores settings when adapter activation rejects', async () => {
  const f = await fixture()
  const before = 'http://127.0.0.1:11777'
  await f.settings.update(OLLAMA, { baseUrl: before }, undefined)
  const inline = 'fixture-key-never-persist'
  const path = join(f.dir, 'profiles', 'desktop', 'external-plugin-settings.json')
  expect(existsSync(path)).toBe(true)
  await expect(f.settings.update(BYOK, {
    endpoints: [{
      id: 'fixture', protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1',
      models: [{ id: 'fixture-model' }], apiKey: inline,
    }],
  }, undefined)).rejects.toMatchObject({ code: 'settings/rejected', message: 'Invalid model plugin settings' })
  expect(readFileSync(path, 'utf8')).not.toContain(inline)
  expect(f.refresh).toHaveBeenCalledTimes(1)
  f.refresh.mockRejectedValueOnce(new Error(inline))
  await expect(f.settings.update(OLLAMA, { baseUrl: 'http://127.0.0.1:11999' }, undefined))
    .rejects.toMatchObject({ code: 'settings/rejected', message: 'Could not reload model plugin settings' })
  expect(await f.bridge.read(OLLAMA)).toEqual({ baseUrl: before })
  expect(f.settings.describe().namespaces.find(row => row.ns === OLLAMA)?.value).toEqual({ baseUrl: before })
})

it('observes BYOK credential writes in the owning root without copying values into plugin settings', async () => {
  const f = await fixture()
  const reference = 'TZS_BYOK_FIXTURE_API_KEY'
  const inline = 'fixture-managed-key'
  await f.credentials.set('UNRELATED_FIXTURE', 'irrelevant')
  expect(f.refresh).not.toHaveBeenCalled()
  await f.credentials.set(reference, inline)
  await vi.waitFor(() => { expect(f.refresh).toHaveBeenCalledExactlyOnceWith(BYOK) })
  expect(await f.bridge.read(BYOK)).toBeUndefined()
  expect(JSON.stringify(await f.credentials.describe([reference]))).not.toContain(inline)
  await f.credentials.unset(reference)
  await vi.waitFor(() => { expect(f.refresh).toHaveBeenCalledTimes(2) })
  expect(await f.credentials.describe([reference])).toMatchObject({ [reference]: { configured: false } })
})
