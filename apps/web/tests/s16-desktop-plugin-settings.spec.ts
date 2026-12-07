// reuse-exempt: exercises the production Desktop catalog-to-native Plugins page seam with synthetic Host data
// @vitest-environment jsdom
import { Context } from '@tzs/cordis'
import { expect, it, vi } from 'vitest'
import { installDesktopPluginCatalog } from '../src/plugins/kernel-plugins.ts'
import { PluginManagerController } from '../../../packages/client/ui-plugin-manager/src/client/manager-store.ts'

it('resolves an external plugin badge settings target from Desktop Host and routes local registration and toggles through the desktop owner', async () => {
  const ctx = new Context()
  const target = 'qa-external-settings'
  const origin = 'http://127.0.0.1:39202'
  const token = 'synthetic-desktop-owner'
  const fetchHost = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ items: [
      { id: 'built-in', name: 'Built-in fixture', version: '1.0.0', description: 'Runtime feature',
        kind: 'builtin', enabled: true, state: 'active' },
      { id: target, name: 'External Fixture Settings', version: '1.0.0', description: 'Settings control fixture',
        kind: 'external', enabled: true, hasClientUi: true, state: 'active', sourcePath: 'unused fixture' },
    ] }))
  vi.stubGlobal('fetch', fetchHost)
  installDesktopPluginCatalog(ctx, { origin, token })
  // Do not mock native plugin Inventory/Manager RPCs: Desktop must not touch them.
  const controller = new PluginManagerController(ctx)
  try {
    await controller.load()
    expect(controller.getSnapshot()).toMatchObject({ status: 'error', packages: [] })
    await controller.load()
    expect(controller.getSnapshot()).toMatchObject({
      status: 'ready',
      packages: [
        { name: 'built-in', installed: true, enabled: true, removable: false, availability: 'installation',
          desktop: { kind: 'builtin', state: 'active' }, meta: { title: 'Built-in fixture' } },
        { name: target, installed: true, enabled: true, removable: false, rows: [],
          desktop: { kind: 'external', state: 'active' }, meta: { title: 'External Fixture Settings' } },
      ],
    })
    const targetBundle = controller.getSnapshot().packages.find(pkg => pkg.name === target)
    expect(targetBundle).not.toHaveProperty('source')
    expect(fetchHost).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchHost.mock.calls) {
      expect(url).toBe(origin + '/api/v1/plugins')
      expect(init?.method).toBe('GET')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
    }
    fetchHost.mockResolvedValueOnce(Response.json({ id: target, enabled: true }))
    fetchHost.mockResolvedValueOnce(Response.json({ id: target, enabled: false }))
    await expect(ctx.desktopExternalPluginCatalog?.registerLocal('C:/qa/plugin')).resolves.toMatchObject({ id: target })
    await expect(ctx.desktopExternalPluginCatalog?.setEnabled(target, false)).resolves.toMatchObject({ enabled: false })
    for (const [index, endpoint, body] of [
      [2, 'register-local', { path: 'C:/qa/plugin' }],
      [3, 'toggle', { id: target, enabled: false }],
    ] as const) {
      const [url, init] = fetchHost.mock.calls[index]!
      expect(url).toBe(origin + '/api/v1/plugins/' + endpoint)
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual(body)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
    }
  } finally {
    controller.dispose()
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('selects a folder without installing, retries a rejected installation, and allows restarting a stopped external plugin', async () => {
  const ctx = new Context()
  const target = 'qa-local-plugin'
  const directory = 'C:/qa/local plugin'
  const pickDirectory = vi.fn<() => Promise<string | null>>()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(directory)
  vi.stubGlobal('tzsShell', { pickDirectory })
  const fetchHost = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchHost)
  installDesktopPluginCatalog(ctx, { origin: 'http://127.0.0.1:39203', token: 'synthetic-owner' })
  const controller = new PluginManagerController(ctx)
  const empty = { getSnapshot: () => [], subscribe: () => () => {} }
  ctx.provide('configForms', { describe: () => empty } as unknown as typeof ctx.configForms)
  const face = controller.inject(empty as unknown as Parameters<typeof controller.inject>[0], empty, () => '')
  const plugin = { id: target, name: 'Local plugin', version: '1.0.0', description: 'Fixture',
    kind: 'external', enabled: true, state: 'active' }
  try {
    await expect(face.pickDesktopPluginDirectory?.()).resolves.toBeNull()
    await expect(face.pickDesktopPluginDirectory?.()).resolves.toBe(directory)
    expect(fetchHost).not.toHaveBeenCalled()

    fetchHost.mockResolvedValueOnce(Response.json({ message: 'Invalid plugin directory' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ items: [] }))
    await expect(face.registerDesktopPlugin('C:/qa/invalid')).resolves.toBe(false)
    expect(controller.getSnapshot().notice).toMatchObject({ kind: 'failed', action: 'registerLocal' })

    fetchHost.mockResolvedValueOnce(Response.json(plugin))
      .mockResolvedValueOnce(Response.json({ items: [{ ...plugin, lastError: 'Previous client error' }] }))
    await expect(face.registerDesktopPlugin('  ' + directory + '  ')).resolves.toBe(true)
    expect(controller.getSnapshot()).toMatchObject({ highlight: target, notice: null, packages: [
      { name: target, enabled: true, error: { diagnostic: 'Previous client error' } },
    ] })
    expect(JSON.parse(String(fetchHost.mock.calls[2]?.[1]?.body))).toEqual({ path: directory })

    const stopped = { ...plugin, enabled: false, state: 'disabled', lastError: 'Previous client error' }
    fetchHost.mockResolvedValueOnce(Response.json(stopped))
      .mockResolvedValueOnce(Response.json({ items: [stopped] }))
    face.setEnabled(target, false)
    await vi.waitFor(() => {
      const entry = controller.getSnapshot().packages[0]
      expect(entry?.enabled).toBe(false)
      expect(entry?.desktop?.state).toBe('disabled')
      expect(entry?.error).toBeUndefined()
    })

    const mounting = { ...plugin, state: 'client_mounting' }
    const builtin = { ...plugin, id: 'built-in', name: 'Built-in fixture', kind: 'builtin' }
    fetchHost.mockResolvedValueOnce(Response.json(mounting))
      .mockResolvedValueOnce(Response.json({ items: [mounting, builtin] }))
    face.setEnabled(target, true)
    const entry = () => controller.getSnapshot().packages.find(item => item.name === target)
    await vi.waitFor(() => expect(entry()?.desktop?.state).toBe('client_mounting'))

    const requestsBeforeBuiltinClick = fetchHost.mock.calls.length
    face.setEnabled(builtin.id, false)
    expect(fetchHost).toHaveBeenCalledTimes(requestsBeforeBuiltinClick)
    fetchHost.mockResolvedValueOnce(Response.json({ items: [plugin, builtin] }))
    face.syncDesktopInventory?.()
    await vi.waitFor(() => expect(entry()?.desktop?.state).toBe('active'))
  } finally {
    controller.dispose()
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})

it('toggles, uninstalls and restores bundled models through the authenticated desktop owner', async () => {
  const ctx = new Context()
  const target = 'llm-workbuddy'
  const origin = 'http://127.0.0.1:39204'
  const token = 'synthetic-owner'
  const fetchHost = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetchHost)
  installDesktopPluginCatalog(ctx, { origin, token })
  const controller = new PluginManagerController(ctx)
  const empty = { getSnapshot: () => [], subscribe: () => () => {} }
  ctx.provide('configForms', { describe: () => empty } as unknown as typeof ctx.configForms)
  const face = controller.inject(empty as unknown as Parameters<typeof controller.inject>[0], empty, () => '')
  const catalog = ctx.desktopExternalPluginCatalog
  const onChange = vi.fn()
  const unsubscribe = catalog?.subscribe?.(onChange)
  const active = { id: target, name: 'Bundled model', version: '1.0.0', description: 'Fixture',
    kind: 'bundled', enabled: true, installed: true, state: 'active' }
  const stopped = { ...active, enabled: false, state: 'disabled' }
  const removed = { ...stopped, installed: false, state: 'uninstalled' }
  const row = () => controller.getSnapshot().packages.find(pkg => pkg.name === target)
  try {
    fetchHost.mockResolvedValueOnce(Response.json({ items: [active] }))
    await controller.load()
    expect(row()).toMatchObject({ installed: true, enabled: true, removable: true, availability: 'installation' })
    fetchHost.mockResolvedValueOnce(Response.json(stopped)).mockResolvedValueOnce(Response.json({ items: [stopped] }))
    face.setEnabled(target, false)
    await vi.waitFor(() => expect(row()).toMatchObject({ installed: true, enabled: false }))

    fetchHost.mockResolvedValueOnce(Response.json(removed)).mockResolvedValueOnce(Response.json({ items: [removed] }))
    face.uninstall(target)
    expect(controller.getSnapshot().confirm).toMatchObject({ action: 'uninstall', packageName: target })
    face.confirm()
    await vi.waitFor(() => expect(row()).toMatchObject({ installed: false, enabled: false, removable: false, availability: 'missing' }))

    fetchHost.mockResolvedValueOnce(Response.json(active)).mockResolvedValueOnce(Response.json({ items: [active] }))
    face.setEnabled(target, true)
    await vi.waitFor(() => expect(row()).toMatchObject({ installed: true, enabled: true, removable: true }))
    expect(onChange).toHaveBeenCalledTimes(3)
    const [off, remove, restore] = [fetchHost.mock.calls[1], fetchHost.mock.calls[3], fetchHost.mock.calls[5]]
    expect(off?.[0]).toBe(origin + '/api/v1/plugins/toggle')
    expect(remove?.[0]).toBe(origin + '/api/v1/plugins/bundled/' + target)
    expect(remove?.[1]?.method).toBe('DELETE')
    expect(restore?.[0]).toBe(origin + '/api/v1/plugins/toggle')
    for (const request of [off, remove, restore]) {
      expect(new Headers(request?.[1]?.headers).get('authorization')).toBe('Bearer ' + token)
    }
  } finally {
    unsubscribe?.()
    controller.dispose()
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})
