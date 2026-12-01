/**
 * S16-5 e1/e3: a client entry whose Cordis `inject` names a service the page does
 * not provide stays `pending`, and `assertEntriesActive` reports it as
 * `pending (waiting for service…: <name>)` without failing the boot.
 *
 * The Host side of the same failure (30 s deadline, `failed`, unrelated plugin
 * still `active`) lives in `apps/desktop-host/tests/workbench-and-workspaces.spec.ts`
 * as the "S16 E rejects stale client generations" case; this file proves the
 * page-side diagnostic text those reports travel with.
 */
// @vitest-environment jsdom
import { Context } from '@tzs/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import type { WebBootGraph } from '@tzs/client-modules/client'
import * as modulesClient from '@tzs/client-modules/client'
import { bootInjections } from '@tzs/client-modules'
import { prepareDesktopClientModules } from '../src/index.ts'
import { assertEntriesActive, bootClient } from '../src/boot-client.ts'
import { STATE_LABELS } from '../src/loader-status.ts'

const BOOTSTRAP_ID = '@tzs/client-modules'
const RENDERER_ID = '@tzs/client-ui-renderer'
const THEME_ID = '@tzs/client-ui-theme'
const SLOTS_ID = '@tzs/client-ui-slots'
const LOCALE_ID = '@tzs/client-locale'
const MISSING_SERVICE = 's16-missing-service'

/** One bootstrap row plus the page rows. The waiting `inject` lives on the registration, not on the row. */
function graph(): WebBootGraph {
  const entries = [BOOTSTRAP_ID, RENDERER_ID, THEME_ID, SLOTS_ID, LOCALE_ID].map((id, index) => ({
    id,
    url: `plugins/??${id}/client.js&rev=rev${String(index)}`,
    rev: `rev${String(index)}`,
    ...(id === BOOTSTRAP_ID ? { immediately: true } : {}),
  }))
  return {
    rev: 's16-mount-failure',
    release: { version: '0.1.0', commit: 's16-e1' },
    entries,
    batches: [
      { phase: 'bootstrap', url: `plugins/??${BOOTSTRAP_ID}/client.js&rev=rev0`, rev: 'rev0', entries: [BOOTSTRAP_ID] },
      { phase: 'application', url: 'plugins/??rows&rev=rev1', rev: 'rev1', entries: [RENDERER_ID, THEME_ID, SLOTS_ID, LOCALE_ID] },
    ],
  }
}

/** Install the served globals and queue one registration per row. */
function installPage(graphValue: WebBootGraph, injectOf: (id: string) => string[]): void {
  const g = globalThis as unknown as Record<string, unknown>
  g['__TZS_BOOT__'] = graphValue
  const inline = bootInjections(graphValue).find(row => row.kind === 'script')
  if (inline === undefined || inline.kind !== 'script') throw new Error('bootInjections produced no inline queue script')
  new Function(inline.text)()
  const target = g['__ModuleLoader__'] as { pendingQueue: Array<{ id: string; factory: () => unknown }>; mode: string }
  expect(target.mode).toBe('queue')
  target.pendingQueue.push({ id: BOOTSTRAP_ID, factory: () => modulesClient })
  for (const id of [RENDERER_ID, THEME_ID, SLOTS_ID, LOCALE_ID]) {
    target.pendingQueue.push({ id, factory: () => ({ name: id, inject: injectOf(id), apply() {} }) })
  }
}

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

async function bootPage(injectOf: (id: string) => string[]): Promise<{ ctx: Context; reports: string[] }> {
  const graphValue = graph()
  installPage(graphValue, injectOf)
  const ctx = new Context()
  contexts.push(ctx)
  const prepared = await prepareDesktopClientModules()
  if (prepared === undefined) throw new Error('the page carried a Host graph, so prepareDesktopClientModules must return the module system')
  await bootClient({ ctx, modules: prepared.modules, manifest: prepared.manifest })
  const reports: string[] = []
  await assertEntriesActive(ctx, prepared.modules, message => { reports.push(message) })
  return { ctx, reports }
}

it('S16-5 e1 reports an entry whose injected service is absent as pending, and lets the page boot', async () => {
  const { ctx, reports } = await bootPage(id => (id === THEME_ID ? [MISSING_SERVICE] : []))

  // The waiting entry is named with the service it is waiting for, not with a generic failure.
  expect(reports).toHaveLength(1)
  expect(reports[0]).toContain('web boot: warning: 1 entry did not activate')
  expect(reports[0]).toContain(`pending (waiting for service: ${MISSING_SERVICE})`)

  // Only the waiting row is pending; its neighbours activated (e3's "unrelated plugins continue").
  const states = new Map(Array.from(ctx.loader.entries(), entry => [entry.options.name, entry.fiber?.state] as const))
  const label = (id: string): string | undefined => {
    const state = states.get(id)
    return state === undefined ? undefined : STATE_LABELS[state]
  }
  expect(label(THEME_ID)).toBe('pending')
  for (const id of [BOOTSTRAP_ID, RENDERER_ID, SLOTS_ID, LOCALE_ID]) expect(label(id)).toBe('active')
})

it('S16-5 e1 fails the boot loudly when a required entry is the one waiting', async () => {
  await expect(bootPage(id => (id === RENDERER_ID ? [MISSING_SERVICE] : []))).rejects.toThrow(
    /web boot: 1 required entry did not activate\n@tzs\/client-ui-renderer \(required\): pending \(waiting for service: s16-missing-service\)/,
  )
})
