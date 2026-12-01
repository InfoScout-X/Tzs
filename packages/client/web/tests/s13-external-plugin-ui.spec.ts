// @vitest-environment jsdom
/**
 * Slice S13 / T10 — an external DSH client bundle must project a real DOM node
 * into a session-scope conversation slot.
 *
 * The chain under test is the production one, cut at the two ends only:
 *
 *   SlotRegistry (ui-renderer)      -- the real service, not the flat
 *                                      DSH-compatible TzsSlotService façade
 *   createSlotRenderer()            -- the real render tree (RootOutlet →
 *                                      SessionEntry → SlotOutlet)
 *   installScope('session', …)      -- a session scope adapter that answers
 *                                      `useProjection('modelSelection')`
 *   installLocale(LocaleRuntime)    -- the real locale face, because the
 *                                      bundle's entry declares `locale`
 *   a root layout entry             -- stands in for ui-conversation and
 *                                      declares `conversation.input.right`
 *   dsh-connect-workbuddy client.js -- the shipped bundle, unchanged bytes
 *
 * Why not the flat façade: `TzsSlotService` keeps an `openEntries` table with no
 * renderer, no scope adapters and no locale face, so nothing in it can produce
 * DOM. This spec therefore boots the rendering half of the client the same way
 * the shell does — `install(createSlotRenderer())` — and asserts on the anchor
 * wrapper every slot render site emits (`[data-slot="<key>"]`).
 *
 * The bundle is external state: point `TZS_WORKBUDDY_CLIENT_BUNDLE` at a
 * checkout or leave the default and the suite skips when it is absent.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createElement, act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { LocaleRuntime } from '@tzs/client-locale/client'
import {
  SlotRegistry,
  type HostObservable,
  type ScopedStandardSourceBinding,
  type SlotScopeAdapter,
  type StandardSourceBinding,
} from '@tzs/client-ui-renderer/client'
import { createSlotRenderer } from '../../ui-renderer/src/client/scoped-slots.tsx'
import { installGlobalClientModuleLoader, mountExternalPluginClient } from '../src/index.ts'

const BUNDLE_PATH = process.env['TZS_WORKBUDDY_CLIENT_BUNDLE']
  ?? 'D:\\DeepSeek_Harness_tools\\plugins\\dsh-connect-workbuddy-main\\dsh-connect-workbuddy-main\\lib\\client.js'

const SLOT = 'conversation.input.right'
const SESSION_KEY = 'session-t10'
const PROVIDER_WORKBUDDY = 'workbuddy'
const PROVIDER_OTHER = 'deepseek'

/** A stable observable: identity must never churn, `observableHook` caches on it. */
function fixed<T>(value: T): HostObservable<T> {
  return { getSnapshot: () => value, subscribe: () => () => {} }
}

/** Stand-in for the Host's `fetch`: every request resolves as a failed read. */
function offlineFetch(): Promise<unknown> {
  return Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
}

interface Harness {
  ctx: Context
  container: HTMLElement
  root: Root
  /** SlotRegistry face, so the spec can assert on declarations, not just DOM. */
  slots: SlotRegistry
  /** Render the root slot and flush effects. */
  render: () => Promise<void>
  /** Dispose the React root, the plugin fiber and the Cordis context. */
  close: () => Promise<void>
}

/**
 * Boot a minimal but real client render tree whose only session fact is the
 * selected provider, then mount the shipped workbuddy bundle into it.
 */
async function openHarness(provider: string): Promise<Harness> {
  const ctx = new Context()

  // --- ui-renderer: the service plus the boot-once render tree -----------------
  const slots = new SlotRegistry(ctx)
  slots.install(createSlotRenderer())

  // --- locale: the real face; the bundle's slot entry declares a namespace ------
  const locale = new LocaleRuntime(ctx)
  slots.installLocale(locale)
  ctx.provide('locale', locale)

  // --- session scope: one stable binding carrying the modelSelection projection -
  const sessionCtx = new Context() // identity for sessionGenerationKeyOf()
  const modelSelection = fixed({ next: { provider } })
  const sessionBinding: ScopedStandardSourceBinding = {
    key: SESSION_KEY,
    ctx: sessionCtx,
    // `session` is the runtime's own contribution; both `hooks` and `keyedHooks`
    // entries must resolve for a strict session slot (undefined throws).
    hooks: { session: fixed({ id: SESSION_KEY, lifecycle: 'active' }) },
    keyedHooks: {
      projection: (key: string) => (key === 'modelSelection' ? modelSelection : undefined),
    },
    props: { sessionId: SESSION_KEY },
  }
  const sessionSource = fixed<StandardSourceBinding>(sessionBinding)
  const adapter: SlotScopeAdapter = {
    current: sessionSource,
    bindingSource: () => sessionSource,
    // ui-conversation supplies the real area renderer; this layout never nests,
    // it only needs the seat to exist so standardKit can hand it to the outlet.
    renderArea: (_binding, props) => props.children,
  }
  slots.installScope('session', adapter)

  // --- a root layout entry that declares the slot workbuddy registers into ------
  // ui-conversation declares this slot from `conversation.composer.bar`; declaring
  // it here keeps the composition to the one axis T10 measures.
  // `register` is a prototype method on purpose (the cordis service proxy rebinds
  // `this.ctx` to the caller), so it must be invoked WITH `slots` as receiver.
  ;(slots.register as unknown as (options: object, component: unknown) => () => void)(
    { name: 'root', children: { [SLOT]: { kind: 'list', scope: 'session' } } },
    function T10Layout(props: { renderSlot?: (key: string, owner: object) => ReactNode }) {
      return createElement('div', { id: 't10-layout' }, props.renderSlot?.(SLOT, {}) ?? null)
    },
  )

  // --- the plugin: shipped bytes through the production mount path --------------
  // A DSH bundle reaches for `window.__ModuleLoader__.load(...)` by name, so the
  // loader has to be installed on the global the same way the page does it.
  const loader = installGlobalClientModuleLoader()
  const scriptText = readFileSync(BUNDLE_PATH, 'utf8')
  const mounted = await mountExternalPluginClient({
    id: 'dsh-connect-workbuddy',
    scriptText,
    loader,
    ctx,
  })

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)

  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(slots.renderSlot('root', {}) as ReactNode)
      // The readout kicks off its usage fetch on mount and setStates when it
      // settles. Let that promise drain inside the act window, otherwise React
      // reports the update as un-acted.
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  return {
    ctx,
    container,
    root,
    slots,
    render,
    close: async () => {
      act(() => { root.unmount() })
      container.remove()
      await mounted.dispose()
      await ctx.fiber.dispose()
      // The loader is global; leaving it behind would make the next test's
      // `loadedIds()` baseline carry this bundle's module id.
      delete (globalThis as Record<string, unknown>)['__ModuleLoader__']
      delete (globalThis as Record<string, unknown>)['__TZS_MODULE_LOADER__']
    },
  }
}

const cleanups: Array<() => Promise<void>> = []
const originalFetch = globalThis.fetch

afterEach(async () => {
  globalThis.fetch = originalFetch
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe.skipIf(!existsSync(BUNDLE_PATH))(
  'Slice S13 / T10: an external DSH bundle renders into a session-scope conversation slot',
  () => {
    it(`mounts dsh-connect-workbuddy and projects a credits readout into ${SLOT}`, async () => {
      globalThis.fetch = offlineFetch as typeof fetch
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

      const harness = await openHarness(PROVIDER_WORKBUDDY)
      cleanups.push(harness.close)

      // The registration landed in the real registry, not a side table. `id` lives
      // under `options` on a StoredEntry — list slots are identified, not keyed.
      const ids = harness.slots.entries(SLOT).map(entry => entry.options.id)
      expect(ids).toContain('dsh-connect-workbuddy-composer-credits')

      await harness.render()

      // The render site always emits its anchor, inline:false → a div.
      const anchor = harness.container.querySelector(`[data-slot="${SLOT}"]`)
      expect(anchor).not.toBeNull()
      expect(anchor?.tagName).toBe('DIV')

      // ...and the plugin's own readout sits inside it.
      const readout = anchor?.querySelector('span.dsm-workbuddy-composer-credits')
      expect(readout).not.toBeNull()
      const trigger = readout?.querySelector('button.dsm-workbuddy-composer-credits-trigger')
      expect(trigger).not.toBeNull()
      expect(trigger?.getAttribute('type')).toBe('button')
      // No usage document reached the plugin (fetch is offline), so the value is
      // the em dash and the label falls back to the locale key — still non-empty.
      expect(readout?.textContent ?? '').not.toBe('')
    })

    it(`leaves the slot occupied but empty when the session selects another provider`, async () => {
      globalThis.fetch = offlineFetch as typeof fetch
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

      const harness = await openHarness(PROVIDER_OTHER)
      cleanups.push(harness.close)

      // Registration is provider-independent: the entry is declared, it just
      // declines to render. This is the difference between "the slot is wired"
      // and "the readout is showing", and it is what makes the first test
      // meaningful rather than a tautology.
      expect(harness.slots.entries(SLOT).map(entry => entry.options.id))
        .toContain('dsh-connect-workbuddy-composer-credits')

      await harness.render()

      const anchor = harness.container.querySelector(`[data-slot="${SLOT}"]`)
      expect(anchor).not.toBeNull()
      expect(anchor?.querySelector('.dsm-workbuddy-composer-credits')).toBeNull()
    })
  },
)
