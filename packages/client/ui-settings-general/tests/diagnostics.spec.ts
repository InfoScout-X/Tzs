/**
 * 复用形态: F4 | 来源: ui-agent-preset/tests/availability.spec.ts 的纯视图模型断言形态（不挂 DOM，直接断言投影与状态）
 *
 * The System & diagnostics view model: a failed or missing report must never
 * project as healthy, and an unavailable optional entry keeps its Chinese reason.
 */

import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DiagnosticsSection, type DiagnosticsSectionProps } from '../src/client/DiagnosticsSection.tsx'
import { en, zh } from '../src/client/diagnostics-locales.ts'
import type { Context } from '@tzs/cordis'
import type {} from '@tzs/api-remotes/client'
import {
  DiagnosticsController, diagnosticsView, missingReason, type CapabilityRow, type DiagnosticsState,
} from '../src/client/diagnostics-store.ts'

/** One declared endpoint as the report serves it. */
function row(overrides: Partial<CapabilityRow> & Pick<CapabilityRow, 'endpoint' | 'requirement' | 'state'>): CapabilityRow {
  return {
    id: overrides.endpoint.replace('/', '.'),
    consumer: 'test',
    requestPolicy: overrides.state === 'available' ? 'send' : 'do-not-send',
    ...overrides,
  } as CapabilityRow
}

/** A report holding the endpoints given. */
function report(rows: readonly CapabilityRow[], ready = true, missingRequired: readonly string[] = []) {
  return {
    ready,
    status: ready ? 'ready' as const : 'failed' as const,
    checkedAt: '2026-12-06T00:00:00.000Z',
    receivedAt: 1,
    endpoints: new Map(rows.map(entry => [entry.endpoint, entry])),
    missingRequired,
  }
}

const state = (patch: Partial<DiagnosticsState>): DiagnosticsState => ({
  status: 'ready', error: null, capabilities: undefined, health: undefined, ...patch,
})

describe('diagnosticsView', () => {
  it('reports ready only when the report says ready and every required endpoint is available', () => {
    const view = diagnosticsView(state({
      capabilities: report([row({ endpoint: 'session/list', requirement: 'required', state: 'available' })]),
    }))
    expect(view.readiness).toBe('ok')
    expect(view.requiredReady).toBe(1)
    expect(view.requiredTotal).toBe(1)
    expect(view.missing).toEqual([])
  })

  it('reports failed with the missing endpoints and their reasons', () => {
    const view = diagnosticsView(state({
      capabilities: report([
        row({ endpoint: 'session/list', requirement: 'required', state: 'available' }),
        row({ endpoint: 'agentPresets/list', requirement: 'required', state: 'unavailable', reason: 'service-not-mounted' }),
        row({ endpoint: 'web/listProviders', requirement: 'optional', state: 'unavailable', reason: 'not-registered' }),
      ], false, ['agentPresets.list']),
    }))
    expect(view.readiness).toBe('failed')
    expect(view.requiredTotal).toBe(2)
    expect(view.requiredReady).toBe(1)
    expect(view.missing).toEqual([{ endpoint: 'agentPresets/list', reason: 'service-not-mounted' }])
    expect(view.optional).toEqual([{ endpoint: 'web/listProviders', reason: 'not-registered' }])
  })

  it('reports failed when the report says ready but a required endpoint is unavailable', () => {
    const view = diagnosticsView(state({
      capabilities: report([row({ endpoint: 'session/list', requirement: 'required', state: 'unavailable' })], true),
    }))
    expect(view.readiness).toBe('failed')
    expect(view.missing).toEqual([{ endpoint: 'session/list', reason: 'unknown' }])
  })

  it('reports unknown without a report, so the section shows a read failure instead of success', () => {
    const view = diagnosticsView(state({}))
    expect(view.readiness).toBe('unknown')
    expect(view.requiredTotal).toBe(0)
    expect(view.checkedAt).toBeNull()
  })

  it('keeps the health rows and the worst health verdict', () => {
    const view = diagnosticsView(state({
      health: { status: 'degraded', receivedAt: 1, checks: [{ name: 'capabilities', status: 'degraded' }] },
    }))
    expect(view.healthStatus).toBe('degraded')
    expect(view.checks).toEqual([{ name: 'capabilities', status: 'degraded' }])
  })
})

describe('missingReason', () => {
  it('keeps the two declared reasons and folds anything else into unknown', () => {
    expect(missingReason('not-registered')).toBe('not-registered')
    expect(missingReason('service-not-mounted')).toBe('service-not-mounted')
    expect(missingReason('mounted-late')).toBe('unknown')
    expect(missingReason(undefined)).toBe('unknown')
  })
})

describe('DiagnosticsController', () => {
  it('stores both reads when the Host answers', async () => {
    const capabilities = report([row({ endpoint: 'session/list', requirement: 'required', state: 'available' })])
    const health = { status: 'ok' as const, receivedAt: 1, checks: [{ name: 'store', status: 'ok' as const }] }
    const ctx = {
      remote: { $capabilitiesRefresh: async () => capabilities, $health: async () => health },
    } as unknown as Context
    const controller = new DiagnosticsController(ctx)
    await controller.load()
    const snapshot = controller.store.getSnapshot()
    expect(snapshot.status).toBe('ready')
    expect(snapshot.capabilities).toBe(capabilities)
    expect(snapshot.health).toBe(health)
  })

  it('marks the read unreadable when the Host answers neither surface', async () => {
    const ctx = { remote: {} } as unknown as Context
    const controller = new DiagnosticsController(ctx)
    await controller.load()
    const snapshot = controller.store.getSnapshot()
    expect(snapshot.status).toBe('unreadable')
    expect(snapshot.error).toContain('neither')
    expect(diagnosticsView(snapshot).readiness).toBe('unknown')
  })
})

it('shows an unavailable Cordis runner only in settings diagnostics, in both languages', () => {
  function render(copy: typeof en, capabilityState: 'available' | 'unavailable') {
    const snapshot = state({ capabilities: report([
      row({ endpoint: 'dynamicCordisRunner/inventory', requirement: 'optional', state: capabilityState }),
    ]) })
    const props = {
      useDiagnostics: (select: (value: DiagnosticsState) => unknown) => select(snapshot),
      load: async () => {},
      t: (key: keyof typeof copy) => copy[key],
    } as unknown as DiagnosticsSectionProps
    return renderToStaticMarkup(createElement(DiagnosticsSection, props))
  }
  expect(render(zh, 'unavailable')).toContain('此安装包未启用动态 Cordis 插件')
  expect(render(en, 'unavailable')).toContain('Dynamic Cordis plugins are unavailable on this Host')
  expect(render(en, 'available')).not.toContain('data-cordis-unavailable')
})
