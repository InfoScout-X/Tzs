import { isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AssignmentView,
  FindingView,
  HealthResponse,
  InputView,
  StateResponse,
  TicketDetail,
  TicketSummary,
} from '@tzs/contracts'
import { PanelError, type DecideAction } from '../src/client.ts'
import {
  AssignmentList,
  ErrorNote,
  FindingList,
  HealthBoard,
  InputList,
  Slot,
  StageBadge,
  StateBoard,
  TicketDetailPanel,
  TicketList,
  WorkReportPanel,
  formatLocalInstant,
} from '../src/components.tsx'
import { label } from '../src/copy.ts'

const AT = '2026-11-26T08:30:00.000Z'

function summary(id: string, overrides: Partial<TicketSummary> = {}): TicketSummary {
  return {
    ticketId: id,
    title: `ticket ${id}`,
    stage: { stage: 'working' },
    waitsForPerson: false,
    ...overrides,
  }
}

const DETAIL: TicketDetail = {
  ticketId: 't-1',
  title: 'retry loop',
  stage: { stage: 'person', action: 'review' },
  waitsForPerson: true,
  revision: 4,
  mandate: { strength: 'explicit', revalidatedAt: AT },
  assignments: [],
  inputs: [],
  artifacts: [],
  traceId: 'trace-1',
}

const ASSIGNMENTS: readonly AssignmentView[] = [
  { assignmentId: 'a-1', state: 'ended', attempt: 1, startedAt: AT, endedAt: AT },
  { assignmentId: 'a-2', state: 'running', attempt: 2, startedAt: AT, endedAt: null },
  { assignmentId: 'a-3', state: 'pending', attempt: 3, startedAt: null, endedAt: null },
]

const INPUTS: readonly InputView[] = [{ inputId: 'i-1', deliveryStatus: 'queued', at: AT }]

const HEALTH: HealthResponse = {
  status: 'degraded',
  checks: [
    { name: 'store', status: 'ok', at: AT },
    { name: 'effects', status: 'degraded', at: AT, detail: '2 effect(s) waiting for a retry' },
  ],
}

const STATE: StateResponse = {
  version: '0.0.0-test',
  build: 'build-test',
  startedAt: AT,
  sessions: { active: 0 },
  tickets: { byStage: { working: 2, person: 0, idle: 0, ended: 1 } },
  queueDepth: 3,
  effects: { pending: 1, running: 0, failed: 2 },
  watchdog: { status: 'healthy', activeFindings: 0 },
  memory: { episodes: 0, operations: 0 },
  residuals: ['pid:4242'],
}

const FINDINGS: readonly FindingView[] = [
  {
    findingId: 'f-1',
    ticketId: 't-1',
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
    occurrenceCount: 4,
  },
]

/** Render one element the way a server would: no effects, no timers, no DOM. */
function html(element: Parameters<typeof renderToStaticMarkup>[0]): string {
  return renderToStaticMarkup(element)
}

/** Collect every React element matching `predicate` in a rendered element tree. */
function findElements(
  node: ReactNode,
  predicate: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = []
  const visit = (current: ReactNode): void => {
    if (Array.isArray(current)) {
      for (const item of current) visit(item)
      return
    }
    if (!isValidElement(current)) return
    const element = current as ReactElement<Record<string, unknown>>
    if (predicate(element)) found.push(element)
    visit(element.props['children'] as ReactNode)
  }
  visit(node)
  return found
}

/** Build a synthetic form submit event carrying the given text input value. */
function submitEvent(text: string): {
  readonly event: FormEvent<HTMLFormElement>
  readonly prevented: () => boolean
  readonly resetCount: () => number
} {
  let didPrevent = false
  let resets = 0
  const form = {
    elements: {
      namedItem: (name: string) => (name === 'text' ? { value: text } : null),
    },
    reset: () => {
      resets += 1
    },
  } as unknown as HTMLFormElement
  const event = {
    preventDefault: () => {
      didPrevent = true
    },
    currentTarget: form,
  } as unknown as FormEvent<HTMLFormElement>
  return {
    event,
    prevented: () => didPrevent,
    resetCount: () => resets,
  }
}

describe('StageBadge', () => {
  it('names the stage in the reader’s language', () => {
    expect(html(<StageBadge stage={{ stage: 'person', action: 'review' }} locale="zh-Hans" />)).toContain(
      '等你验收',
    )
    expect(html(<StageBadge stage={{ stage: 'person', action: 'review' }} locale="en" />)).toContain(
      'Waiting for your review',
    )
  })

  it('tells a queued ticket apart from one a worker has picked up', () => {
    const queued = html(<StageBadge stage={{ stage: 'working', action: 'queued' }} locale="en" />)
    const running = html(<StageBadge stage={{ stage: 'working' }} locale="en" />)
    expect(queued).not.toBe(running)
    expect(queued).toContain('data-action="queued"')
  })

  it('puts the stage on the class list so a stylesheet can reach it without knowing the label', () => {
    expect(html(<StageBadge stage={{ stage: 'idle' }} locale="en" />)).toContain('tzs-stage-idle')
  })
})

describe('ErrorNote', () => {
  const conflict = new PanelError('conflict', '操作冲突，请重试', 409, 'trace-9')

  it('shows the localised sentence, not the host’s message', () => {
    // `00-specification.md:8`: the panel localises the code; the English template is for logs.
    const rendered = html(<ErrorNote error={conflict} locale="en" />)
    expect(rendered).toContain('Someone else acted at the same moment')
    expect(rendered).not.toContain('操作冲突')
  })

  it('shows the trace id, which is the only part of a failure a support request can act on', () => {
    expect(html(<ErrorNote error={conflict} locale="zh-Hans" />)).toContain('trace-9')
  })

  it('leaves out the trace line when there is no trace', () => {
    const bare = new PanelError('conflict', '操作冲突，请重试', 409)
    expect(html(<ErrorNote error={bare} locale="en" />)).not.toContain(label('traceId', 'en'))
  })

  it('turns a retry delay into a sentence with the number in it', () => {
    const busy = new PanelError('queue-full', '排队已满，请稍后重试', 503, 'trace-9', undefined, 30_000)
    expect(html(<ErrorNote error={busy} locale="en" />)).toContain('Retrying in 30s')
  })

  it('is announced rather than merely drawn', () => {
    expect(html(<ErrorNote error={conflict} locale="en" />)).toContain('role="alert"')
  })
})

describe('Slot', () => {
  it('draws the content when the slot is ready', () => {
    expect(html(<Slot slot={{ status: 'ready', value: 'here' }} locale="en">{value => <p>{value}</p>}</Slot>)).toBe(
      '<p>here</p>',
    )
  })

  it('draws the failure when the slot failed', () => {
    const failed = { status: 'failed' as const, error: new PanelError('internal', '内部错误', 500, 't-1') }
    expect(html(<Slot slot={failed} locale="en">{() => <p>never</p>}</Slot>)).toContain('Something failed inside the app')
  })

  it('draws nothing before the first request', () => {
    expect(html(<Slot slot={{ status: 'idle' }} locale="en">{() => <p>never</p>}</Slot>)).toBe('')
  })

  it('marks the loading state for a screen reader', () => {
    expect(html(<Slot slot={{ status: 'loading' }} locale="en">{() => <p>never</p>}</Slot>)).toContain(
      'aria-busy="true"',
    )
  })
})

describe('TicketList', () => {
  it('says the list is empty instead of leaving a blank region', () => {
    expect(html(<TicketList tickets={[]} locale="zh-Hans" />)).toContain(label('emptyList', 'zh-Hans'))
  })

  it('renders one row per ticket, keyed by id', () => {
    const rendered = html(<TicketList tickets={[summary('a'), summary('b')]} locale="en" />)
    expect(rendered.match(/class="tzs-ticket"/gu)).toHaveLength(2)
    expect(rendered).toContain('ticket a')
    expect(rendered).toContain('ticket b')
  })

  it('shows the last report under the title with a formatted local <time> element', () => {
    const page = [summary('a', { latestReport: { state: 'ready', at: AT } })]
    const rendered = html(<TicketList tickets={page} locale="en" timeZone="Asia/Shanghai" />)
    const expected = formatLocalInstant(AT, 'en', 'Asia/Shanghai')
    expect(rendered).toContain('ready')
    expect(rendered).toContain(`<time dateTime="${AT}">${expected}</time>`)
    expect(rendered).not.toContain(`>${AT}<`)
  })
})

describe('formatLocalInstant', () => {
  it('formats an ISO UTC instant via Intl.DateTimeFormat in the target timezone', () => {
    const shanghai = formatLocalInstant(AT, 'en', 'Asia/Shanghai')
    const utc = formatLocalInstant(AT, 'en', 'UTC')
    expect(shanghai).toBe(
      new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' }).format(
        new Date(AT),
      ),
    )
    expect(utc).toBe(
      new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(AT)),
    )
    expect(shanghai).not.toBe(utc)
    expect(shanghai).not.toBe(AT)
  })

  it('falls back safely to the raw string for an invalid timestamp or timezone', () => {
    expect(formatLocalInstant('not-a-date', 'en')).toBe('not-a-date')
    expect(formatLocalInstant(AT, 'en', 'Invalid/Timezone')).toBe(AT)
  })
})

describe('one ticket in full', () => {
  it('draws the attempts with their states, formatted <time> elements, and no invented timestamps', () => {
    const rendered = html(<AssignmentList assignments={ASSIGNMENTS} locale="en" timeZone="Asia/Shanghai" />)
    const expected = formatLocalInstant(AT, 'en', 'Asia/Shanghai')
    expect(rendered).toContain('data-state="running"')
    expect(rendered).toContain('data-state="ended"')
    expect(rendered).toContain(`<time dateTime="${AT}">${expected}</time>`)
    expect(rendered).not.toContain(`>${AT}<`)
    // An attempt that has not started has neither time, so the em dash stands where one would be.
    expect(rendered).toContain('—')
  })

  it('draws nothing at all when there are no attempts', () => {
    expect(html(<AssignmentList assignments={[]} locale="en" />)).toBe('')
  })

  it('draws the deliveries with the status the host reported and a formatted <time> element', () => {
    const rendered = html(<InputList inputs={INPUTS} locale="en" timeZone="Asia/Shanghai" />)
    const expected = formatLocalInstant(AT, 'en', 'Asia/Shanghai')
    expect(rendered).toContain('data-status="queued"')
    expect(rendered).toContain(`<time dateTime="${AT}">${expected}</time>`)
    expect(rendered).not.toContain(`>${AT}<`)
  })

  it('enables the buttons on a ticket that is still open and includes the drop verdict', () => {
    const rendered = html(<TicketDetailPanel detail={DETAIL} locale="en" busy={false} />)
    expect(rendered).not.toContain('disabled')
    expect(rendered).toContain(label('actionAccept', 'en'))
    expect(rendered).toContain(label('actionRework', 'en'))
    expect(rendered).toContain(label('actionDrop', 'en'))
    expect(rendered).toContain(label('actionStop', 'en'))
  })

  it('fires drop when the drop button is clicked', () => {
    const actions: Array<{ readonly action: DecideAction; readonly text: string | undefined }> = []
    const tree = TicketDetailPanel({
      detail: DETAIL,
      locale: 'en',
      busy: false,
      onDecide: (action, text) => {
        actions.push({ action, text })
      },
    })
    const dropLabel = label('actionDrop', 'en')
    const buttons = findElements(tree, el => el.type === 'button' && el.props['children'] === dropLabel)
    expect(buttons).toHaveLength(1)
    const onClick = buttons[0]?.props['onClick'] as (() => void) | undefined
    expect(onClick).toBeTypeOf('function')
    onClick?.()
    expect(actions).toStrictEqual([{ action: 'drop', text: undefined }])
  })

  it('uses the answer flow and label when the ticket stage is person/answer', () => {
    const answering: TicketDetail = { ...DETAIL, stage: { stage: 'person', action: 'answer' } }
    expect(html(<TicketDetailPanel detail={answering} locale="en" busy={false} />)).toContain(
      label('actionAnswer', 'en'),
    )
    expect(html(<TicketDetailPanel detail={answering} locale="zh-Hans" busy={false} />)).toContain(
      label('actionAnswer', 'zh-Hans'),
    )

    const answers: string[] = []
    const inputs: string[] = []
    const treeWithAnswer = TicketDetailPanel({
      detail: answering,
      locale: 'en',
      busy: false,
      onAnswer: text => {
        answers.push(text)
      },
      onInput: text => {
        inputs.push(text)
      },
    })
    const formWithAnswer = findElements(treeWithAnswer, el => el.type === 'form')[0]
    const submitWithAnswer = formWithAnswer?.props['onSubmit'] as ((event: FormEvent<HTMLFormElement>) => void) | undefined
    const nonEmpty = submitEvent('use postgres')
    submitWithAnswer?.(nonEmpty.event)
    const blank = submitEvent('   ')
    submitWithAnswer?.(blank.event)
    expect(nonEmpty.prevented()).toBe(true)
    expect(nonEmpty.resetCount()).toBe(1)
    expect(answers).toStrictEqual(['use postgres'])
    expect(inputs).toStrictEqual([])

    const decisions: Array<{ readonly action: DecideAction; readonly text: string | undefined }> = []
    const treeWithDecide = TicketDetailPanel({
      detail: answering,
      locale: 'en',
      busy: false,
      onDecide: (action, text) => {
        decisions.push({ action, text })
      },
    })
    const formWithDecide = findElements(treeWithDecide, el => el.type === 'form')[0]
    const submitWithDecide = formWithDecide?.props['onSubmit'] as ((event: FormEvent<HTMLFormElement>) => void) | undefined
    submitWithDecide?.(submitEvent('ship v2').event)
    expect(decisions).toStrictEqual([{ action: 'answer', text: 'ship v2' }])
  })

  it('routes reply form submissions to onInput when the stage is not person/answer', () => {
    const inputs: string[] = []
    const answers: string[] = []
    const tree = TicketDetailPanel({
      detail: DETAIL,
      locale: 'en',
      busy: false,
      onInput: text => {
        inputs.push(text)
      },
      onAnswer: text => {
        answers.push(text)
      },
    })
    const form = findElements(tree, el => el.type === 'form')[0]
    const onSubmit = form?.props['onSubmit'] as ((event: FormEvent<HTMLFormElement>) => void) | undefined
    onSubmit?.(submitEvent('extra context').event)
    expect(inputs).toStrictEqual(['extra context'])
    expect(answers).toStrictEqual([])
  })

  it('refuses the buttons on an ended ticket rather than hiding them', () => {
    // A person who opened the detail before the verdict should be told why nothing moves.
    const ended: TicketDetail = {
      ...DETAIL,
      stage: { stage: 'ended' },
      outcome: 'completed',
      waitsForPerson: false,
    }
    const rendered = html(<TicketDetailPanel detail={ended} locale="en" busy={false} />)
    // Four action buttons (accept, rework, drop, stop), the reply box, and its submit button.
    expect(rendered.match(/disabled=""/gu)?.length).toBe(6)
    expect(rendered).toContain(label('actionAccept', 'en'))
    expect(rendered).toContain(label('actionDrop', 'en'))
  })

  it('refuses the buttons while a write is in flight', () => {
    expect(html(<TicketDetailPanel detail={DETAIL} locale="en" busy={true} />).match(/disabled=""/gu)?.length).toBe(6)
  })

  it('shows the outcome once the ticket has one', () => {
    const done: TicketDetail = { ...DETAIL, stage: { stage: 'ended' }, outcome: 'dropped' }
    expect(html(<TicketDetailPanel detail={done} locale="en" busy={false} />)).toContain('dropped')
  })
})

describe('HealthBoard', () => {
  it('names each check it was given and keeps a check it has no copy for', () => {
    const rendered = html(<HealthBoard health={HEALTH} locale="en" />)
    expect(rendered).toContain(label('checkStore', 'en'))
    expect(rendered).toContain('2 effect(s) waiting for a retry')
    const unknown: HealthResponse = { status: 'ok', checks: [{ name: 'plugins', status: 'ok', at: AT }] }
    expect(html(<HealthBoard health={unknown} locale="en" />)).toContain('plugins')
  })

  it('says the installation is degraded when it is', () => {
    expect(html(<HealthBoard health={HEALTH} locale="en" />)).toContain('data-status="degraded"')
  })
})

describe('StateBoard', () => {
  it('shows every stage count and the queue depth', () => {
    const rendered = html(<StateBoard state={STATE} locale="en" />)
    expect(rendered).toContain('>2<')
    expect(rendered).toContain('>3<')
  })

  it('lists residuals only when there are any', () => {
    expect(html(<StateBoard state={STATE} locale="en" />)).toContain('pid:4242')
    expect(html(<StateBoard state={{ ...STATE, residuals: [] }} locale="en" />)).not.toContain('tzs-residuals')
  })

  it('keeps no ticket content, because `§8.11` forbids it', () => {
    const rendered = html(<StateBoard state={STATE} locale="en" />)
    expect(rendered).not.toContain('retry loop')
    expect(rendered).not.toContain('t-1')
  })
})

describe('FindingList', () => {
  it('shows the kind, the severity and how often it was seen', () => {
    const rendered = html(<FindingList findings={FINDINGS} locale="en" />)
    expect(rendered).toContain('no_progress')
    expect(rendered).toContain('data-severity="warning"')
    expect(rendered).toContain('4')
  })

  it('says the list is empty when the watchdog has nothing to report', () => {
    expect(html(<FindingList findings={[]} locale="en" />)).toContain(label('emptyFindings', 'en'))
  })
})

describe('WorkReportPanel', () => {
  const SHORTCUTS = [
    { relPath: 'src/a.ts', line: 4, text: 'no retry, add when the API lands' },
    { relPath: 'src/b.ts', line: 9, text: 'single file only, split when it grows' },
  ]

  const REPORT = {
    skipped: ['the mobile layout'],
    unverified: [],
    risks: ['the queue still drops on restart'],
    editedWithoutValidation: false,
    editedFiles: 0,
    shortcuts: SHORTCUTS,
    truncated: false,
  }

  it('draws the three blocks with their real values', () => {
    const rendered = html(<WorkReportPanel report={REPORT} locale="en" />)

    expect(rendered).toContain('data-block="Skipped"')
    expect(rendered).toContain('the mobile layout')
    expect(rendered).toContain('data-block="Unverified"')
    expect(rendered).toContain('data-block="Known risks"')
    expect(rendered).toContain('the queue still drops on restart')
  })

  it('shows the empty state rather than hiding a block', () => {
    const rendered = html(<WorkReportPanel report={REPORT} locale="en" />)

    expect(rendered).toContain(label('reportEmpty', 'en'))
    expect(rendered.match(/tzs-empty/gu)?.length).toBe(1)
  })

  it('renders every block empty when the turn did nothing', () => {
    const rendered = html(
      <WorkReportPanel
        report={{ ...REPORT, skipped: [], risks: [], shortcuts: [] }}
        locale="zh-Hans"
      />,
    )

    expect(rendered.match(/tzs-empty/gu)?.length).toBe(4)
    expect(rendered).toContain(label('reportShortcutsEmpty', 'zh-Hans'))
    expect(rendered).toContain('跳过项')
  })

  it('flags an edit with no passing validation whether or not the model said so', () => {
    const rendered = html(
      <WorkReportPanel
        report={{ ...REPORT, editedWithoutValidation: true, editedFiles: 3 }}
        locale="en"
      />,
    )

    expect(rendered).toContain('tzs-report-warning')
    expect(rendered).toContain(label('reportUnverifiedReminder', 'en', { files: 3 }))
    expect(rendered).toContain('3')
  })

  it('lists the ledger rows and pages them', () => {
    const rendered = html(<WorkReportPanel report={REPORT} locale="en" ledgerRows={1} />)

    expect(rendered).toContain('src/a.ts:4')
    expect(rendered).toContain('no retry, add when the API lands')
    expect(rendered).not.toContain('src/b.ts:9')
    expect(rendered).toContain(label('reportMore', 'en', { count: 1 }))
  })

  it('says when the ledger was truncated', () => {
    const rendered = html(<WorkReportPanel report={{ ...REPORT, truncated: true }} locale="en" />)

    expect(rendered).toContain(label('reportTruncated', 'en', { rows: SHORTCUTS.length }))
  })
})
