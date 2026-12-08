import React from 'react'
import { createRoot } from 'react-dom/client'
import '@tzs/client-ui-theme/styles/design-platform.css'
import '@tzs/client-ui-theme/styles/base.css'
import '@tzs/client-ui-theme/styles/brand-font.css'
import '@tzs/client-ui-theme/styles/scrollbar.css'
import '@tzs/client-ui-theme/styles/focus.css'
import '@tzs/client-ui-theme/styles/corner-shape.css'
import '@tzs/client-ui-theme/styles/shiki.css'
import './styles/app-frame.css'
import { Context } from '@tzs/cordis'
import { TzsLocaleService, TzsSlotService, prepareDesktopClientModules } from '@tzs/client-web'
import { bootClient } from '@tzs/client-web/src/boot-client.ts'
import { mountClient } from '@tzs/client-web/src/mount.ts'
import { captureDeferredGesture } from './deferred-client-gesture.ts'
import { installHostTransport } from './api/host-transport.ts'
import { mountWave2Seats } from './plugins/wave2-seats.tsx'
import { mountDirectInteractions } from './plugins/direct-interactions.tsx'
import { mountGoalPlanTodo } from './plugins/goal-plan-todo-seat.tsx'
import { mountSuperAgentSeat } from './plugins/superagent-seat.tsx'
import { mountAutomationsSeat } from './plugins/automations-seat.tsx'
import { mountDesktopSettingsSeats } from './plugins/desktop-settings-seats.tsx'
import { mountMcpSettingsSeat } from './plugins/mcp-settings-seat.tsx'
import { installDesktopPluginCatalog, mountHostClientPlugins } from './plugins/kernel-plugins.ts'
import { mountIconSprite } from './brand/icon-sprite.ts'
import { TzsBrandPlugin } from './brand/TzsBrand.tsx'

mountIconSprite()

const ctx = new Context()
// Spec M10 asks for the seven Client services on the *real* window's Context. The
// Shell cannot see this object, so the capture probe queries it through this name.
// Only a Shell capture run appends the flag; a normal boot exposes nothing.
if (new URLSearchParams(globalThis.location.search).has('dsh-qa')) {
  (globalThis as { __DSH_QA_CTX__?: Context }).__DSH_QA_CTX__ = ctx
}
const mount = document.getElementById('root')
if (mount !== null) void boot(mount)

function renderFailure(container: HTMLElement, error: unknown): void {
  const zh = document.documentElement.lang.startsWith('zh')
  createRoot(container).render(
    <main className="tzs-startup-error" role="alert">
      <h1>{zh ? 'Tzs 启动失败' : 'Tzs could not start'}</h1>
      <p>{error instanceof Error ? error.message : String(error)}</p>
    </main>,
  )
}

/**
 * Two compositions share this page.
 *
 * With a Host boot graph the page is only a kernel: `bootClient` activates every
 * manifest row, `mountClient` renders the bundle's `root` seat (ui-layout's
 * AppFrame) through `ui-renderer`. `slots` and `locale` come from those entries,
 * so the page must not install its own — a second `ctx.provide` of the same name
 * throws `service "..." has been registered`.
 *
 * Without a boot graph (a bare static build) there is no module system to boot,
 * so the page keeps the self-contained shell and owns both services itself.
 */
async function boot(container: HTMLElement): Promise<void> {
  const deferred = captureDeferredGesture(globalThis)
  try {
    // The kernel composition boots `client-connection` from a graph row, and that
    // plugin reads `__DSH_TRANSPORT__` once inside `bootClient`. Without it every
    // unary RPC falls back to a bare `fetch` and the management API answers 401.
    const connection = await installHostTransport()
    const prepared = await prepareDesktopClientModules()
    if (prepared !== undefined) {
      installDesktopPluginCatalog(ctx, connection)
      await bootClient({ ctx, modules: prepared.modules, manifest: prepared.manifest })
      ctx.plugin(TzsBrandPlugin)
      mountWave2Seats(ctx, connection)
      mountDirectInteractions(ctx, connection)
      mountGoalPlanTodo(ctx, connection)
      mountSuperAgentSeat(ctx, connection)
      mountMcpSettingsSeat(ctx, connection)
      mountAutomationsSeat(ctx, connection)
      mountDesktopSettingsSeats(ctx, connection)
      await mountClient(ctx, container)
      // Wait for the mounted shell and the first gesture, in either order.
      deferred.ready(() => {
        void prepared.modules.entries.releaseDeferred().catch((error: unknown) => {
          ctx.logger.warn('deferred client entries failed: %s', error instanceof Error ? error.message : String(error))
        })
      })
      // Spec `:706`: external client plugins mount once their services are ready, then
      // report through `POST /api/v1/plugins/client-status`. AppShell does this for the
      // self-contained composition; the kernel renders the bundle's own seat instead.
      // The mount keeps polling the Host list, so a plugin registered after this point
      // still mounts instead of hitting the Host's 30 s client_mounting deadline.
      try {
        await mountHostClientPlugins(ctx, connection)
      } catch (error) {
        ctx.logger.warn('client plugin sync failed: %s', error instanceof Error ? error.message : String(error))
      }
      return
    }
  } catch (error) {
    deferred.dispose()
    renderFailure(container, error)
    return
  }
  deferred.dispose()
  ctx.plugin(TzsSlotService)
  ctx.plugin(TzsLocaleService)
  ctx.plugin(TzsBrandPlugin)
  // The self-contained shell is the bare-static-build composition only; a page
  // with a Host boot graph renders the bundle's own seat. Importing it eagerly
  // put every view it owns in front of the first keystroke (§12.4).
  const { AppShell } = await import('./shell/AppShell.tsx')
  createRoot(container).render(
    <React.StrictMode>
      <AppShell ctx={ctx} />
    </React.StrictMode>,
  )
}
