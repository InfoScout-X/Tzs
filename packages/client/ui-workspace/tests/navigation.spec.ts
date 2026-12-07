// reuse-exempt: Deterministic navigation regressions with the production LayoutController and deferred Host calls.
import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@tzs/cordis'
import type { ISessions, SessionTarget } from '@tzs/api-session-controller/client'
import type { IWorkspaces } from '@tzs/api-workspace-controller/client'
import type { SessionId } from '@tzs/session/types'
import { LayoutController, type PanelActions } from '../../ui-layout/src/client/service.ts'
import { UiWorkspaceService } from '../src/client/navigation.ts'

const source = 'source' as SessionId
const blank = 'blank' as SessionId

function fixture(savedBlank = false) {
  const pendingCreate = Promise.withResolvers<SessionId>()
  const pendingProjections = Promise.withResolvers<void>()
  const effects: (() => () => void)[] = []
  const releases = new Map<SessionId, ReturnType<typeof vi.fn>>()
  const persist = vi.fn()
  vi.stubGlobal('localStorage', {
    getItem: () => savedBlank ? JSON.stringify({ sessionId: blank }) : null,
    setItem: persist,
  })
  const snapshot = <T>(value: T) => ({ getSnapshot: () => value, subscribe: () => () => {} })
  const create = vi.fn(() => pendingCreate.promise)
  const refreshProjections = vi.fn(() => pendingProjections.promise)
  const retain = vi.fn((target: SessionTarget) => {
    if (typeof target !== 'string') throw new Error('Unexpected session target')
    const release = vi.fn()
    releases.set(target, release)
    return { sessionId: target, release }
  })
  const sessions = {
    create, refreshProjections, retain, subagentAddress: () => undefined,
    list: snapshot({
      phase: 'ready', ids: savedBlank ? [source, blank] : [source],
      byId: {
        [source]: { id: source, cwd: '/qa', blank: false, updatedAt: 10, retainedBy: {} },
        ...(savedBlank ? { [blank]: { id: blank, cwd: '/qa', blank: true, updatedAt: 5, retainedBy: {} } } : {}),
      },
    }),
  } as unknown as ISessions
  const workspaces = {
    list: snapshot({
      phase: 'ready', archivedSessionIds: [], pinnedSessionIds: [],
      items: [{ workspaceId: 'qa', path: '/qa', sessionIds: savedBlank ? [source, blank] : [source] }],
    }),
  } as unknown as IWorkspaces
  const layout = new LayoutController({ selectPanel: vi.fn() } as unknown as PanelActions,
    () => true, snapshot({ activePanelId: null }))
  const navigation = vi.spyOn(layout, 'beginNavigation')
  const ctx = {
    reflect: { provide: vi.fn() }, layout, effect: (start: () => () => void) => { effects.push(start) },
    uiSession: { sessionStatus: snapshot(new Map()) },
  } as unknown as Context
  const nav = new UiWorkspaceService(ctx, {} as ConstructorParameters<typeof UiWorkspaceService>[1],
    workspaces, sessions, { pinSessionOrder: vi.fn() }, vi.fn(), snapshot(undefined))
  const stop = effects[0]?.()
  if (!stop) throw new Error('Workspace navigation effect was not installed')
  return { nav, create, refreshProjections, retain, releases, persist, navigation, pendingCreate, pendingProjections, stop }
}

// Drain Promise continuations, including connectBlank's cleanup, before checking the retained owner.
const drain = () => new Promise<void>(resolve => setImmediate(resolve))
afterEach(() => vi.unstubAllGlobals())

it('keeps the explicit source when the startup blank create resolves later', async () => {
  const f = fixture()
  try {
    expect(f.create).toHaveBeenCalledOnce()
    const startup = f.navigation.mock.results[0]?.value as AbortSignal
    f.nav.openSession(source)
    expect(startup.aborted).toBe(true)
    f.pendingCreate.resolve(blank)
    await drain()
    expect(f.retain.mock.calls).toEqual([[source, { source: 'mainView', facets: { conversation: true } }]])
    expect(f.releases.get(source)).not.toHaveBeenCalled()
    expect(f.persist.mock.lastCall?.[1]).toEqual(JSON.stringify({ sessionId: source }))
  } finally { f.stop() }
})

it('does not create a stale blank when its pending projections finish after an explicit selection', async () => {
  const f = fixture(true)
  try {
    expect(f.refreshProjections).toHaveBeenCalledWith(blank)
    f.nav.openSession(source)
    f.pendingProjections.resolve()
    f.pendingCreate.resolve(blank)
    await drain()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.retain.mock.calls).toEqual([[source, { source: 'mainView', facets: { conversation: true } }]])
    expect(f.persist.mock.lastCall?.[1]).toEqual(JSON.stringify({ sessionId: source }))
  } finally { f.stop() }
})

it('starts the saved blank when no newer navigation interrupts startup', async () => {
  const f = fixture(true)
  try {
    f.pendingProjections.resolve()
    f.pendingCreate.resolve(blank)
    await drain()
    expect(f.create).toHaveBeenCalledWith({ workspaceId: 'qa', sessionId: blank })
    expect(f.persist.mock.lastCall?.[1]).toEqual(JSON.stringify({ sessionId: blank }))
  } finally { f.stop() }
})
