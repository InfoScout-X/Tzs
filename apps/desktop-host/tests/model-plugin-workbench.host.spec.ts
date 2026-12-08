// reuse-exempt: Exercises the production desktop workbench with synthetic plugin lifecycles.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PluginSummaryView } from '@tzs/api'
import type { LoadedExternalPluginRecord } from '@tzs/compat'
import { AgentRunStore } from '@tzs/worker-runtime'
import { afterEach, expect, it, vi } from 'vitest'
import { createDesktopWorkbench } from '../src/workbench.ts'

// Skill-resource resolution is unrelated to the plugin mutation seam.
vi.mock('../src/skill-resources.ts', () => ({ skillCatalogRoots: () => [] }))

const bundled = 'llm-workbuddy'
const external = 'dsh-connect-workbuddy'
const cleanups: Array<() => void> = []
afterEach(() => {
  vi.useRealTimers()
  while (cleanups.length > 0) cleanups.pop()?.()
})

function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'tzs-model-catalog-'))
  const runStore = new AgentRunStore(join(stateDir, 'agent-runs.sqlite'))
  cleanups.push(() => { runStore.close(); rmSync(stateDir, { recursive: true, force: true }) })
  const calls: string[] = []
  let installed = true
  let enabled = true
  let shadowed = false
  let status: LoadedExternalPluginRecord | undefined
  let failure = false
  let startsClient = false
  let onCatalogChanged: (() => void) | undefined
  const createExternal = (id: string, host = true) => {
    const dir = join(stateDir, 'plugins', id.replaceAll('/', '_'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, version: '1.0.0' }))
    writeFileSync(join(dir, host ? 'index.js' : 'client.js'), 'export function apply() {}')
    return dir
  }
  const summary = (): PluginSummaryView => ({
    id: bundled, name: 'WorkBuddy (Bundled)', description: 'Fixture', version: '1',
    kind: 'bundled', hasClientUi: false, installed, enabled,
    state: shadowed || !enabled ? 'disabled' : 'active',
  })
  function live(rootDir: string, state: LoadedExternalPluginRecord['state'], hostLoaded: boolean): LoadedExternalPluginRecord {
    return { id: external, name: external, rootDir, state, hostLoaded, version: '1', description: 'Fixture', routes: [],
      hostEntryPath: join(rootDir, 'index.js'), clientEntryPath: undefined }
  }
  const workbench = createDesktopWorkbench({
    stateDir, runStore,
    modelPlugins: {
      list: () => [summary()],
      async setEnabled(id, next) {
        calls.push('toggle:' + id + ':' + String(next))
        enabled = next
        if (next) installed = true
        return summary()
      },
      async remove(id) {
        calls.push('remove:' + id)
        installed = false
        enabled = false
        return summary()
      },
      async reconcileExternalProviders() {
        const next = status?.hostLoaded === true
        if (shadowed === next) return
        shadowed = next
        calls.push('shadow:' + String(next))
      },
      onCatalogChanged(fn) {
        onCatalogChanged = fn
        return () => { onCatalogChanged = undefined }
      },
    },
    pluginHost: {
      getStatus: () => status,
      async load(rootDir, options) {
        expect(options?.approved).toBe(true)
        calls.push('external:load')
        if (failure) {
          status = live(rootDir, 'failed', false)
          throw new Error('Synthetic startup failure')
        }
        status = live(rootDir, startsClient ? 'client_mounting' : 'active', true)
        return status
      },
      async unload(id) {
        expect(id).toBe(external)
        calls.push('external:unload')
        if (status !== undefined) status = live(status.rootDir, 'disabled', false)
        return status
      },
      async reportClientMount(id, ok) {
        expect(id).toBe(external)
        calls.push('external:client:' + String(ok))
        if (status === undefined) throw new Error('Missing synthetic state')
        status = live(status.rootDir, ok ? 'active' : 'failed', ok)
        return status
      },
    },
  })
  cleanups.push(() => workbench.closePluginLifecycle())
  return {
    workbench, createExternal, calls, summary,
    fail: () => { failure = true },
    startClient: () => { startsClient = true },
    expireClient: () => {
      if (status !== undefined) status = live(status.rootDir, 'failed', false)
      onCatalogChanged?.()
    },
  }
}

it('lists, toggles, uninstalls and restores the activation of optional bundled plugins', async () => {
  const { workbench, calls } = fixture()
  expect(workbench.listPlugins()).toContainEqual(expect.objectContaining({ id: bundled, kind: 'bundled', enabled: true }))
  await expect(workbench.togglePlugin(bundled, false)).resolves.toMatchObject({ enabled: false, installed: true })
  await expect(workbench.removeBundledPlugin?.(bundled)).resolves.toMatchObject({ enabled: false, installed: false })
  await expect(workbench.togglePlugin(bundled, true)).resolves.toMatchObject({ enabled: true, installed: true })
  await expect(workbench.removeBundledPlugin?.('tzs-subagents')).rejects.toMatchObject({ code: 'not-found' })
  expect(calls).toEqual(['toggle:llm-workbuddy:false', 'remove:llm-workbuddy', 'toggle:llm-workbuddy:true'])
})

it('excludes external entries with reserved plugin IDs before loading or registration', async () => {
  const { workbench, createExternal, calls } = fixture()
  for (const id of [bundled, '@tzs/' + bundled, 'tzs-subagents']) {
    await expect(workbench.registerLocalPlugin(createExternal(id))).rejects.toMatchObject({ code: 'conflict' })
  }
  await workbench.bootstrapEnabledExternalPlugins()
  expect(calls).toEqual([])
  expect(workbench.listPlugins().filter(item => item.id === bundled)).toHaveLength(1)
})

it('hands off WorkBuddy only after external load, serializes bundled toggles, and restores only after unload', async () => {
  const { workbench, createExternal, calls, summary } = fixture()
  createExternal(external)
  await Promise.all([workbench.bootstrapEnabledExternalPlugins(), workbench.togglePlugin(bundled, false)])
  expect(calls).toEqual(['external:load', 'shadow:true', 'toggle:llm-workbuddy:false'])
  expect(summary().state).toBe('disabled')
  await expect(workbench.togglePlugin(external, false)).resolves.toMatchObject({ enabled: false, hostLoaded: false })
  expect(calls.slice(-2)).toEqual(['external:unload', 'shadow:false'])
  expect(summary()).toMatchObject({ enabled: false, state: 'disabled' })
})

it('does not replace bundled WorkBuddy because a client-only entry exists or an external Host failed', async () => {
  const { workbench, createExternal, calls, fail, summary } = fixture()
  createExternal(external, false)
  await workbench.bootstrapEnabledExternalPlugins()
  expect(calls).toEqual([])
  const root = createExternal(external)
  fail()
  await expect(workbench.registerLocalPlugin(root)).rejects.toThrow('Synthetic startup failure')
  expect(calls).toEqual(['external:load'])
  expect(summary().state).toBe('active')
})

it('restores the bundled route on explicit client mount rollback or Compat client deadline', async () => {
  vi.useFakeTimers()
  const { workbench, createExternal, calls, startClient, expireClient, summary } = fixture()
  createExternal(external)
  startClient()
  await workbench.bootstrapEnabledExternalPlugins()
  expect(summary().state).toBe('disabled')
  await workbench.reportClientPluginStatus(external, false, 'Synthetic mount failure')
  expect(calls.slice(-2)).toEqual(['external:client:false', 'shadow:false'])
  expect(summary().state).toBe('active')
  await workbench.togglePlugin(external, true)
  expireClient()
  await vi.advanceTimersByTimeAsync(0)
  expect(calls.slice(-2)).toEqual(['shadow:true', 'shadow:false'])
  expect(summary().state).toBe('active')
})
