// @vitest-environment jsdom
/**
 * Slice S13 / T10 — an external client bundle must project a real DOM node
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
 *   external client.js             -- a repository fixture or the opt-in real bundle
 *
 * Why not the flat façade: `TzsSlotService` keeps an `openEntries` table with no
 * renderer, no scope adapters and no locale face, so nothing in it can produce
 * DOM. This spec therefore boots the rendering half of the client the same way
 * the shell does — `install(createSlotRenderer())` — and asserts on the anchor
 * wrapper every slot render site emits (`[data-slot="<key>"]`).
 *
 * The repository fixture runs by default. Set TZS_WORKBUDDY_CLIENT_BUNDLE to
 * test the real build with the same assertions and no fallback on errors.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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

const BUNDLE_ENV = 'TZS_WORKBUDDY_CLIENT_BUNDLE'
const FIXTURE_PATH = join(import.meta.dirname, 'fixtures', 's16-session-readout.client.js')

function readBundle(): string {
  const configuredPath = process.env[BUNDLE_ENV]
  const path = configuredPath ?? FIXTURE_PATH
  try {
    return readFileSync(path, 'utf8')
  } catch (cause) {
    const source = configuredPath === undefined ? 'S16 fixture' : BUNDLE_ENV
    throw new Error(`Cannot read ${source} bundle from ${JSON.stringify(path)}`, { cause })
  }
}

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
  container: HTMLElement
  /** SlotRegistry face, so the spec can assert on declarations, not just DOM. */
  slots: SlotRegistry
  /** Render the root slot and flush effects. */
  render: () => Promise<void>
  /** Stop the external plugin without unmounting the surrounding app. */
  stop: () => Promise<void>
  /** Dispose the React root, the plugin fiber and the Cordis context. */
  close: () => Promise<void>
}

/**
 * Boot a minimal but real client render tree whose only session fact is the
 * selected provider, then mount the selected external bundle into it.
 */
async function openHarness(provider: string, scriptText: string): Promise<Harness> {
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

  // --- the plugin: bundle bytes through the production mount path --------------
  // A DSH bundle reaches for `window.__ModuleLoader__.load(...)` by name, so the
  // loader has to be installed on the global the same way the page does it.
  const loader = installGlobalClientModuleLoader()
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
    container,
    slots,
    render,
    stop: async () => {
      await act(async () => { await mounted.dispose() })
    },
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
beforeEach(() => {
  vi.stubGlobal('fetch', offlineFetch)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(async () => {
  try {
    while (cleanups.length > 0) await cleanups.pop()?.()
  } finally {
    vi.unstubAllGlobals()
  }
})

describe(
  'Slice S13 / T10: an external DSH bundle renders into a session-scope conversation slot',
  () => {
    let scriptText: string
    beforeAll(() => { scriptText = readBundle() })

    it(`mounts dsh-connect-workbuddy and projects a credits readout into ${SLOT}`, async () => {
      const harness = await openHarness(PROVIDER_WORKBUDDY, scriptText)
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

      await harness.stop()
      expect(harness.slots.entries(SLOT).map(entry => entry.options.id))
        .not.toContain('dsh-connect-workbuddy-composer-credits')
      expect(anchor?.querySelector('.dsm-workbuddy-composer-credits')).toBeNull()
    })

    it(`leaves the slot occupied but empty when the session selects another provider`, async () => {
      const harness = await openHarness(PROVIDER_OTHER, scriptText)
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
