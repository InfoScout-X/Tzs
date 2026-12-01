import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  FindingView,
  HealthResponse,
  StateResponse,
  TicketDetail,
  TicketSummary,
} from '@tzs/contracts'
import {
  INITIAL,
  PanelClient,
  PanelError,
  describeError,
  label,
  type Panel,
  type PanelState,
} from '@tzs/panel'
import {
  DesktopApp,
  WindowRegistry,
  decideCloseAction,
  isLoopbackHostOrigin,
} from '../src/index.ts'

const AT = '2026-11-26T08:30:00.000Z'
const ORIGIN = 'http://127.0.0.1:43210'
const TOKEN = '0123456789abcdef0123456789abcdef'

const SAMPLE_TICKET: TicketSummary = {
  ticketId: 't-desktop-1',
  title: 'Verify webhook backoff',
  stage: { stage: 'person', action: 'review' },
  waitsForPerson: true,
  latestReport: { state: 'ready', at: AT },
}

const SAMPLE_DETAIL: TicketDetail = {
  ticketId: 't-desktop-1',
  title: 'Verify webhook backoff',
  stage: { stage: 'person', action: 'review' },
  waitsForPerson: true,
  revision: 3,
  mandate: { strength: 'explicit', revalidatedAt: AT },
  assignments: [
    { assignmentId: 'a-1', state: 'ended', attempt: 1, startedAt: AT, endedAt: AT },
  ],
  inputs: [{ inputId: 'in-1', deliveryStatus: 'delivered', at: AT }],
  artifacts: [],
  traceId: 'trace-desktop-1',
}

const SAMPLE_HEALTH: HealthResponse = {
  status: 'ok',
  checks: [
    { name: 'store', status: 'ok', at: AT },
    { name: 'effects', status: 'ok', at: AT },
  ],
}

const SAMPLE_STATE: StateResponse = {
  version: '0.0.0',
  build: 'desktop',
  startedAt: AT,
  sessions: { active: 1 },
  tickets: { byStage: { working: 1, person: 1, idle: 0, ended: 2 } },
  queueDepth: 2,
  effects: { pending: 0, running: 1, failed: 0 },
  watchdog: { status: 'healthy', activeFindings: 0 },
  memory: { episodes: 3, operations: 5 },
  residuals: [],
}

const SAMPLE_FINDINGS: readonly FindingView[] = [
  {
    findingId: 'f-desktop-1',
    ticketId: 't-desktop-1',
    assignmentId: 'a-1',
    observedLeaseEpoch: 1,
    kind: 'no_progress',
    severity: 'warning',
    status: 'open',
    fingerprint: 'no_progress:a-1',
    evidenceRefs: ['{}'],
    statusRevision: 1,
    firstObservedAt: AT,
    lastObservedAt: AT,
    occurrenceCount: 3,
  },
]

function makeStaticPanel(overrides: Partial<PanelState>): Panel {
  const client = new PanelClient({ origin: ORIGIN, token: TOKEN })
  const state: PanelState = { ...INITIAL, ...overrides }
  const noopWrite = async () => ({ ok: true as const })
  return {
    state,
    client,
    refreshTickets: async () => {},
    refreshDetail: async () => {},
    refreshHealth: async () => {},
    refreshState: async () => {},
    decide: noopWrite,
    answer: noopWrite,
    stop: noopWrite,
    say: noopWrite,
  }
}

describe('WindowRegistry (08 §3 #9)', () => {
  it('shares one validated loopback Host origin and token across multiple independent windows', () => {
    const registry = new WindowRegistry({ origin: ORIGIN, token: TOKEN }, () => AT)
    const first = registry.openWindow('/tickets')
    const second = registry.openWindow('/health')

    expect(registry.size).toBe(2)
    expect(first.origin).toBe(ORIGIN)
    expect(first.token).toBe(TOKEN)
    expect(second.origin).toBe(ORIGIN)
    expect(second.token).toBe(TOKEN)
    expect(first.route).toBe('/tickets')
    expect(second.route).toBe('/health')

    const navigated = registry.navigate(second.id, 'tickets/t-desktop-1')
    expect(navigated.route).toBe('/tickets/t-desktop-1')
    expect(registry.get(first.id)?.route).toBe('/tickets')
  })

  it('rotates Host coordinates across all open windows after a Host restart', () => {
    const registry = new WindowRegistry({ origin: ORIGIN, token: TOKEN }, () => AT)
    const w1 = registry.openWindow('/tickets')
    const w2 = registry.openWindow('/state')

    const nextOrigin = 'http://127.0.0.1:45555'
    const nextToken = 'fedcba9876543210fedcba9876543210'
    registry.setHost({ origin: nextOrigin, token: nextToken })

    expect(registry.host).toStrictEqual({ origin: nextOrigin, token: nextToken })
    expect(registry.get(w1.id)?.origin).toBe(nextOrigin)
    expect(registry.get(w1.id)?.token).toBe(nextToken)
    expect(registry.get(w2.id)?.origin).toBe(nextOrigin)
    expect(registry.get(w2.id)?.token).toBe(nextToken)
  })

  it('refuses non-loopback origins and empty bearer tokens', () => {
    expect(isLoopbackHostOrigin('http://127.0.0.1:8080')).toBe(true)
    expect(isLoopbackHostOrigin('http://localhost:8080')).toBe(true)
    expect(isLoopbackHostOrigin('http://[::1]:8080')).toBe(true)
    expect(isLoopbackHostOrigin('https://127.0.0.1:8080')).toBe(false)
    expect(isLoopbackHostOrigin('http://0.0.0.0:8080')).toBe(false)
    expect(isLoopbackHostOrigin('https://example.com')).toBe(false)

    expect(() => new WindowRegistry({ origin: 'http://0.0.0.0:8080', token: TOKEN })).toThrow(
      /loopback-only/u,
    )
    expect(() => new WindowRegistry({ origin: ORIGIN, token: '   ' })).toThrow(/empty bearer token/u)
  })
})

describe('decideCloseAction (§11.6 residency policy)', () => {
  it('keeps the app open while another window remains open', () => {
    expect(decideCloseAction({ openWindowCount: 1, activeAssignments: 0 })).toStrictEqual({
      action: 'keep-open',
      reason: 'windows-remaining',
    })
    expect(decideCloseAction({ openWindowCount: 2, activeAssignments: 3 })).toStrictEqual({
      action: 'keep-open',
      reason: 'windows-remaining',
    })
  })

  it('resides in tray when the last window closes with active assignments', () => {
    const registry = new WindowRegistry({ origin: ORIGIN, token: TOKEN }, () => AT)
    const onlyWindow = registry.openWindow('/tickets')
    expect(registry.closeWindowAndDecide(onlyWindow.id, 1)).toStrictEqual({
      action: 'reside-in-tray',
      reason: 'active-assignment',
    })
    expect(decideCloseAction({ openWindowCount: 0, activeAssignments: 2 })).toStrictEqual({
      action: 'reside-in-tray',
      reason: 'active-assignment',
    })
  })

  it('shuts down gracefully when the last window closes and no assignment is active', () => {
    const registry = new WindowRegistry({ origin: ORIGIN, token: TOKEN }, () => AT)
    const onlyWindow = registry.openWindow('/tickets')
    expect(registry.closeWindowAndDecide(onlyWindow.id, 0)).toStrictEqual({
      action: 'shutdown',
      reason: 'idle',
    })
  })

  it('rejects negative or non-integer counts', () => {
    expect(() => decideCloseAction({ openWindowCount: -1, activeAssignments: 0 })).toThrow(RangeError)
    expect(() => decideCloseAction({ openWindowCount: 0, activeAssignments: 1.5 })).toThrow(RangeError)
  })
})

describe('DesktopApp SSR rendering (08 §3–§4)', () => {
  it('renders tickets and ticket detail cleanly in zh-Hans and en with locale switcher and zero iframes', () => {
    const panel = makeStaticPanel({
      tickets: { status: 'ready', value: { items: [SAMPLE_TICKET], nextCursor: null } },
      detail: { status: 'ready', value: SAMPLE_DETAIL },
    })

    const zhHtml = renderToStaticMarkup(
      <DesktopApp
        origin={ORIGIN}
        token={TOKEN}
        initialLocale="zh-Hans"
        timeZone="Asia/Shanghai"
        panel={panel}
      />,
    )
    expect(zhHtml).toContain('Tzs')
    expect(zhHtml).toContain('data-locale="zh-Hans"')
    expect(zhHtml).toContain('data-locale-option="zh-Hans"')
    expect(zhHtml).toContain('data-locale-option="en"')
    expect(zhHtml).toContain('Verify webhook backoff')
    expect(zhHtml).toContain(label('actionAccept', 'zh-Hans'))
    expect(zhHtml).not.toContain('<iframe')

    const enHtml = renderToStaticMarkup(
      <DesktopApp
        origin={ORIGIN}
        token={TOKEN}
        initialLocale="en"
        timeZone="UTC"
        panel={panel}
      />,
    )
    expect(enHtml).toContain('data-locale="en"')
    expect(enHtml).toContain(label('actionAccept', 'en'))
    expect(enHtml).toContain('Waiting for your review')
    expect(enHtml).not.toContain('<iframe')
  })

  it('renders health, state, findings, and localized error notes through @tzs/panel components', () => {
    const panel = makeStaticPanel({
      health: { status: 'ready', value: SAMPLE_HEALTH },
      state: { status: 'ready', value: SAMPLE_STATE },
    })
    const error = new PanelError('conflict', 'English server log message', 409, 'trace-err-1')

    const healthHtml = renderToStaticMarkup(
      <DesktopApp
        origin={ORIGIN}
        token={TOKEN}
        initialLocale="zh-Hans"
        initialRoute="health"
        initialError={error}
        panel={panel}
      />,
    )
    expect(healthHtml).toContain('data-status="ok"')
    expect(healthHtml).toContain(label('checkStore', 'zh-Hans'))
    expect(healthHtml).toContain(describeError('conflict', 'zh-Hans'))
    expect(healthHtml).not.toContain('English server log message')
    expect(healthHtml).toContain('trace-err-1')

    const stateHtml = renderToStaticMarkup(
      <DesktopApp origin={ORIGIN} token={TOKEN} initialLocale="en" initialRoute="state" panel={panel} />,
    )
    expect(stateHtml).toContain(label('queueDepth', 'en'))
    expect(stateHtml).toContain('>2<')

    const findingsHtml = renderToStaticMarkup(
      <DesktopApp
        origin={ORIGIN}
        token={TOKEN}
        initialLocale="en"
        initialRoute="findings"
        initialFindings={SAMPLE_FINDINGS}
        panel={panel}
      />,
    )
    expect(findingsHtml).toContain('no_progress')
    expect(findingsHtml).toContain('data-severity="warning"')

    const newTaskHtml = renderToStaticMarkup(
      <DesktopApp origin={ORIGIN} token={TOKEN} initialLocale="zh-Hans" initialRoute="new-task" panel={panel} />,
    )
    expect(newTaskHtml).toContain(label('navNewTask', 'zh-Hans'))
    expect(newTaskHtml).toContain(label('workspaceDir', 'zh-Hans'))

    const llmHtml = renderToStaticMarkup(
      <DesktopApp origin={ORIGIN} token={TOKEN} initialLocale="en" initialRoute="llm" panel={panel} />,
    )
    expect(llmHtml).toContain(label('llmSettingsTitle', 'en').replaceAll('&', '&amp;'))
    expect(llmHtml).toContain(label('workbuddyLoginTitle', 'en'))
    expect(llmHtml).toContain(label('channelPackTitle', 'en'))
  })
})
