/**
 * External client plugins for the kernel composition.
 *
 * `AppShell` mounts plugin bundles itself (`ExternalClientPluginManager` in
 * `apps/web/src/shell/AppShell.tsx`, refreshed by its 5 s `refreshData` tick), but a page
 * with a Host boot graph never renders `AppShell` — the bundle's own `root` seat does.
 * Without a mount site the Host keeps every external plugin at `client_mounting` until its
 * 30 s deadline, because nothing injects `/modules/<id>/client.js` and nothing reports the
 * outcome.
 *
 * Spec `:706` requires the same contract on both compositions: mount the Fiber once its
 * services are ready, then report through `POST /api/v1/plugins/client-status` with the
 * generation the Host handed out. `ExternalClientPluginManager` already does exactly that
 * (including `waitForClientPluginActive` and generation-keyed remounts), so the kernel only
 * has to feed it the Host's list and the reporting client.
 *
 * One sync is not enough: `POST /plugins/register-local` (and install/toggle from outside
 * the Plugins page) only tells the Host, which never pushes the change — the management API
 * has no plugin stream. A page that synced once at boot therefore never sees a plugin
 * registered afterwards, and the Host fails it after 30 s. The kernel keeps polling the
 * list, mirroring what `AppShell` gets for free.
 */

import type { Context } from '@tzs/cordis'
import type {} from '../../../../packages/client/ui-plugin-manager/src/client/index.ts'
import { TzsHostClient, type HostConnection, type PluginSummary } from '../api/host-client.ts'
import { ExternalClientPluginManager, type ClientPluginLoadState } from './plugin-loader.ts'

/** Same cadence as `AppShell`'s `refreshData`, so both compositions notice a plugin equally fast. */
const RESYNC_INTERVAL_MS = 5_000

/**
 * Connect desktop plugin management to the Host's authenticated local registry. Configuration slots remain plugin-owned.
 */
export function installDesktopPluginCatalog(ctx: Context, connection: HostConnection): void {
  const client = new TzsHostClient(connection)
  ctx.effect(() => {
    const unsubscribe = window.tzsShell?.onHostChanged?.(next => client.updateConnection(next))
    return () => unsubscribe?.()
  }, 'desktop external plugin catalog connection')
  const shell = window.tzsShell
  const changes = new EventTarget()
  const publish = async (operation: Promise<PluginSummary>): Promise<PluginSummary> => {
    const summary = await operation
    changes.dispatchEvent(new Event('changed'))
    return summary
  }
  ctx.provide('desktopExternalPluginCatalog', {
    subscribe(listener) {
      changes.addEventListener('changed', listener)
      return () => changes.removeEventListener('changed', listener)
    },
    ...(shell?.pickDirectory === undefined ? {} : { pickDirectory: () => shell.pickDirectory() }),
    async list() {
      const { items } = await client.get<{ readonly items: readonly PluginSummary[] }>('/api/v1/plugins')
      return items
    },
    registerLocal: path => publish(client.post<PluginSummary>('/api/v1/plugins/register-local', { path })),
    setEnabled: (id, enabled) => publish(client.post<PluginSummary>('/api/v1/plugins/toggle', { id, enabled })),
    removeBundled: id => publish(client.delete<PluginSummary>(`/api/v1/plugins/bundled/${encodeURIComponent(id)}`)),
  })
}

export interface HostClientPlugins {
  /** Result of the first sync; later syncs report through `resync` and the logs. */
  readonly state: ClientPluginLoadState
  readonly manager: ExternalClientPluginManager
  resync: () => Promise<ClientPluginLoadState>
  /** Stops the poll. The kernel lives as long as the page, so only tests call this. */
  stop: () => void
}

/**
 * Mount every enabled client plugin the Host lists, report each outcome back, and keep
 * watching the list so a plugin registered after boot still mounts.
 */
export async function mountHostClientPlugins(
  ctx: Context,
  connection: HostConnection,
): Promise<HostClientPlugins> {
  const client = new TzsHostClient(connection)
  const manager = new ExternalClientPluginManager()
  const reported = new Set<string>()

  const resync = async (): Promise<ClientPluginLoadState> => {
    const response = await client.get<{ readonly items?: readonly PluginSummary[] }>('/api/v1/plugins')
    const state = await manager.sync(ctx, connection.origin, response.items ?? [], (id, ok, error, generation) =>
      client.reportClientPluginStatus(id, ok, error, generation),
    )
    for (const [id, message] of Object.entries(state.errors)) {
      const key = `${id}\u0000${message}`
      if (reported.has(key)) continue
      reported.add(key)
      ctx.logger.warn('client plugin "%s" failed to mount: %s', id, message)
    }
    return state
  }

  const state = await resync()
  // A slow mount must not stack a second sync on top of the first; the manager dedupes by
  // generation, but overlapping GETs would still queue behind the same pending promise.
  let syncing = false
  const timer = setInterval(() => {
    if (syncing) return
    syncing = true
    void resync()
      .catch((error: unknown) => {
        ctx.logger.warn('client plugin sync failed: %s', error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        syncing = false
      })
  }, RESYNC_INTERVAL_MS)

  return { state, manager, resync, stop: () => { clearInterval(timer) } }
}
