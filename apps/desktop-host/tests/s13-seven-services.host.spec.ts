/**
 * S16-1 / M10 (host wiring): the desktop Host's own boot publishes the three
 * Host half services and registers every Typert manifest the client reads.
 *
 * `DesktopPluginHost.ensureLoader` mounts `TypertRegistry`, `RemoteAccessService`,
 * SQLite `sessionPersistence` and `SessionStatusService`, then calls
 * `ctx.typert.register` three times — `@tzs/api-remote-access`,
 * `@tzs/api-settings-controller` and `@tzs/client-ui-session-status`
 * (`apps/desktop-host/src/plugin-host.ts`). This pins that wiring: a dropped
 * `register` call, a reordered mount, or a lost manifest export fails here
 * instead of surfacing as a missing RPC endpoint on the desktop.
 *
 * `sessionStatus` matters twice over: `sessionStatus/follow` is the stream the
 * Web client opens first, and `boot-client.ts` lists
 * `@tzs/client-ui-session-status` among the required entries, so a missing
 * sender fails the page boot rather than one optional row.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@tzs/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopPluginHost } from '../src/plugin-host.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A client-only plugin directory: enough to trigger `ensureLoader` without a Host entry. */
function clientOnlyPlugin(dir: string, id: string): string {
  const path = join(dir, id)
  mkdirSync(path)
  writeFileSync(join(path, 'package.json'), JSON.stringify({
    name: id, version: '1.0.0', tzs: { client: { platform: 'web' } },
  }))
  writeFileSync(join(path, 'client.js'), 'window.__ModuleLoader__.load({ id: "s16-host-services", factory: () => ({ apply() {} }) });')
  return path
}

describe('S16-1 M10: the desktop Host boots the three Host services', () => {
  it('registers every Typert manifest on one registry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-s16-host-services-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const host = new DesktopPluginHost(dir)
    cleanups.push(() => host.dispose())

    // A client-only load boots the whole Host service stack, then parks in client_mounting.
    const record = await host.load(clientOnlyPlugin(dir, 's16-host-services-plugin'))
    expect(record.state).toBe('client_mounting')

    // `ctx` is private on the class but present at runtime; reading it here keeps
    // the assertion on the real mounted Context instead of a rebuilt stack.
    const ctx = (host as unknown as { ctx: Context | undefined }).ctx
    expect(ctx).toBeDefined()
    // The desktop profile is an empty `[]` boot, so `clientModules` (a profile
    // row in the CLI composition) is not part of this stack.
    expect(ctx?.get('remoteAccess')).toBeDefined()
    expect(ctx?.get('typert')).toBeDefined()
    // The page's first stream is `sessionStatus/follow`; its sender must exist here.
    expect(ctx?.get('sessionStatus')).toBeDefined()
    expect(ctx?.get('sessionPersistence')).toBeDefined()

    const packages = (ctx!.typert as { listPackages: (filter?: { face?: 'host' | 'client' }) => readonly { package: string }[] })
      .listPackages({ face: 'host' })
      .map(entry => entry.package)
    expect(packages).toContain('@tzs/api-remote-access')
    expect(packages).toContain('@tzs/api-settings-controller')
    expect(packages).toContain('@tzs/client-ui-session-status')
  }, 60_000)
})
