// reuse-exempt: exercises the production Desktop catalog-to-native Plugins page seam with synthetic Host data
// @vitest-environment jsdom
import { Context } from '@tzs/cordis'
import { expect, it, vi } from 'vitest'
import { installDesktopPluginCatalog } from '../src/plugins/kernel-plugins.ts'
import { PluginManagerController } from '../../../packages/client/ui-plugin-manager/src/client/manager-store.ts'

it('resolves an external plugin badge settings target from Desktop Host and keeps package mutations unavailable', async () => {
  const ctx = new Context()
  const target = 'qa-external-settings'
  const origin = 'http://127.0.0.1:39202'
  const token = 'synthetic-desktop-owner'
  const fetchHost = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ items: [
      { id: 'built-in', kind: 'builtin' },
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
      packages: [{
        name: target, installed: true, enabled: true, removable: false, readOnlyReason: 'unaddressable', rows: [],
      }],
    })
    const targetBundle = controller.getSnapshot().packages.find(pkg => pkg.name === target)
    expect(targetBundle).not.toHaveProperty('source')
    expect(fetchHost).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchHost.mock.calls) {
      expect(url).toBe(origin + '/api/v1/plugins')
      expect(init?.method).toBe('GET')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
    }
  } finally {
    controller.dispose()
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
  }
})
