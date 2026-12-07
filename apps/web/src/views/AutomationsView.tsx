/**
 * Background Automations (`AutomationsView`): scheduled tasks with their run history, queue
 * metrics, and Watchdog findings with their interventions.
 *
 * Each panel loads and fails on its own. A missing schedule API used to take the whole page
 * down as "无法加载任务"; now a broken schedules panel reports exactly what is missing while
 * Watchdog findings keep rendering, and the other way round.
 */

import React, { useCallback, useEffect, useState } from 'react'
import {
  Button,
  IconRefreshOutlineRegular,
  StateDot,
  Tag,
} from '@tzs/client-ui-primitives'
import { label as panelLabel } from '@tzs/panel'
import { HostHttpError, type TzsHostClient } from '../api/host-client.ts'
import type { Locale } from '../shell/AppShell.tsx'

export interface AutomationsViewProps {
  readonly client: TzsHostClient
  readonly locale: Locale
}

interface StateSnapshot {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly tickets: { readonly byStage: Readonly<Record<string, number>> }
  readonly watchdog?: { readonly status: string; readonly activeFindings: number } | undefined
}

interface WatchdogFinding {
  readonly findingId: string
  readonly kind: string
  readonly severity: string
  readonly status: string
  readonly occurrenceCount: number
  readonly ticketId?: string | undefined
  readonly interventionRequestId?: string | undefined
  readonly lastSeenAt?: string | undefined
}

/** One scheduled task as the Host publishes it; tolerant of the v2 record and the legacy row. */
interface ScheduleTask {
  readonly id: string
  readonly title: string
  readonly prompt: string
  readonly enabled: boolean
  readonly status: string
  readonly timing: string
  readonly nextRunAt?: string | undefined
  readonly updatedAt?: string | undefined
  readonly lastRunAt?: string | undefined
  readonly invalid?: undefined
}

/** One stored row the Host disabled because it no longer decodes. */
interface ScheduleInvalid {
  readonly id: string
  readonly title: string
  readonly migrationError: string
  readonly invalid: true
}

type ScheduleRow = ScheduleTask | ScheduleInvalid

/** One recorded run attempt. */
interface ScheduleRun {
  readonly runId: string
  readonly state: string
  readonly trigger: string
  readonly scheduledInstant: string
  readonly queuedAt: string
  readonly endedAt?: string | undefined
  readonly skipReason?: string | undefined
  readonly errorCode?: string | undefined
  readonly errorMessage?: string | undefined
  readonly completion?: string | undefined
}

interface ScheduleRunPage {
  readonly runs: readonly ScheduleRun[]
  readonly nextCursor?: string
  readonly earlierRunsPruned?: boolean
}

const RUNS_PAGE = 20

/** One line describing the recurrence of a task, from either API generation. */
function timingLabel(raw: Readonly<Record<string, unknown>>): string {
  const cron = typeof raw['cron'] === 'string' ? raw['cron'] : undefined
  if (cron !== undefined) return `cron · ${cron}`
  const runAt = typeof raw['runAt'] === 'string' ? raw['runAt'] : undefined
  if (runAt !== undefined) return `at · ${runAt}`
  const kind = typeof raw['kind'] === 'string' ? raw['kind'] : 'task'
  const expression = typeof raw['expression'] === 'string' ? raw['expression'] : undefined
  const timeZone = typeof raw['timeZone'] === 'string' ? raw['timeZone'] : undefined
  if (expression !== undefined) return `${kind} · ${expression}${timeZone === undefined ? '' : ` (${timeZone})`}`
  const time = typeof raw['time'] === 'string' ? raw['time'] : undefined
  if (time !== undefined) return `${kind} · ${time}${timeZone === undefined ? '' : ` (${timeZone})`}`
  return kind
}

/** Normalize one published task; the shape differences are what used to break the page. */
function readTask(raw: Readonly<Record<string, unknown>>): ScheduleRow {
  const id = raw['id'] ?? raw['scheduleId']
  if (typeof id !== 'string') throw new Error('schedule row without an id')
  const migrationError = raw['migrationError']
  if (typeof migrationError === 'string') {
    return { id, title: typeof raw['title'] === 'string' ? raw['title'] : id, migrationError, invalid: true }
  }
  const status = typeof raw['status'] === 'string' ? raw['status'] : undefined
  return {
    id,
    title: typeof raw['title'] === 'string' ? raw['title'] : typeof raw['name'] === 'string' ? raw['name'] : id,
    prompt: typeof raw['prompt'] === 'string' ? raw['prompt'] : '',
    status: status ?? 'active',
    enabled: status === undefined ? raw['enabled'] !== false : status === 'active',
    timing: timingLabel(raw),
    ...(typeof raw['scheduledAt'] === 'string' ? { nextRunAt: raw['scheduledAt'] } : {}),
    ...(typeof raw['updatedAt'] === 'string' ? { updatedAt: raw['updatedAt'] } : {}),
    ...(typeof raw['lastRunAt'] === 'string' ? { lastRunAt: raw['lastRunAt'] } : {}),
  }
}

/** Read the schedules payload; a bare array is accepted so an older Host still lists tasks. */
function readScheduleList(payload: unknown): { readonly rows: ScheduleRow[]; readonly invalid: ScheduleInvalid[] } {
  const items = Array.isArray(payload)
    ? payload
    : payload !== null && typeof payload === 'object' ? (payload as { readonly items?: unknown }).items : undefined
  const rows = (Array.isArray(items) ? items : [])
    .filter((item): item is Readonly<Record<string, unknown>> => item !== null && typeof item === 'object')
    .map(readTask)
  const extra = payload !== null && typeof payload === 'object' && Array.isArray((payload as { invalidItems?: unknown }).invalidItems)
    ? (payload as { invalidItems: readonly unknown[] }).invalidItems : []
  const invalid = extra
    .filter((item): item is Readonly<Record<string, unknown>> => item !== null && typeof item === 'object')
    .map(readTask)
    .filter((row): row is ScheduleInvalid => row.invalid === true)
  return {
    rows: rows.filter((row): row is ScheduleTask => row.invalid !== true),
    invalid,
  }
}

/** Explain a failed request in terms a user can act on; a generic message hides the real cause. */
export function diagnose(zb: boolean, error: unknown): string {
  if (error instanceof HostHttpError) {
    const code = error.code ?? ''
    if (error.status === 404) return zb ? '资源不存在：该 Host 版本没有任务接口。' : 'Not found: this Host version has no task API.'
    if (error.status === 409) return zb ? '任务已被其他窗口修改，请刷新后再操作。' : 'The task changed in another window; refresh and retry.'
    if (error.status === 503 || /METHOD_MISSING|NOT_IMPLEMENTED|no handler/iu.test(`${code} ${error.message}`)) {
      return zb
        ? `任务方法未装配：Host 未注册 schedule 服务（${code || 'RPC_METHOD_MISSING'}）。`
        : `Schedule methods are not wired: the Host did not register the schedule service (${code || 'RPC_METHOD_MISSING'}).`
    }
    return `${error.status} · ${code === '' ? error.message : code}`
  }
  return error instanceof Error ? error.message : String(error)
}

/** Non-schedule failures must not be described as an unwired Schedule service. */
function panelFailure(error: unknown): string {
  if (!(error instanceof HostHttpError)) return error instanceof Error ? error.message : String(error)
  return [String(error.status), error.code, error.message].filter(Boolean).join(' · ')
}
/** Resolve the form's local wall-clock input to an absolute runAt value. */
function localAt(value: string): string {
  return new Date(value).toISOString()
}

/** Short local rendering of a stored UTC instant. */
function when(iso: string | undefined): string {
  if (iso === undefined) return '—'
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? iso : new Date(parsed).toLocaleString()
}

/** Isolate a render crash in one panel from the others. */
class PanelBoundary extends React.Component<{ readonly title: string; readonly children: React.ReactNode }, { readonly failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true }
  }

  override render(): React.ReactNode {
    if (this.state.failed) return <div style={{ fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' }}>{`${this.props.title} 渲染失败 / failed to render`}</div>
    return this.props.children
  }
}

/** Scheduled tasks: create, pause/resume, run now, delete, and read run history. */
function SchedulePanel({ client, locale }: AutomationsViewProps): React.ReactElement {
  const zb = locale === 'zh-Hans'
  const [rows, setRows] = useState<readonly ScheduleTask[]>([])
  const [invalid, setInvalid] = useState<readonly ScheduleInvalid[]>([])
  const [runs, setRuns] = useState<Readonly<Record<string, ScheduleRunPage>>>({})
  const [runsLoading, setRunsLoading] = useState<string | null>(null)
  const [openRuns, setOpenRuns] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [mode, setMode] = useState<'cron' | 'at'>('cron')
  const [cron, setCron] = useState('0 9 * * *')
  const [at, setAt] = useState('')
  const [timeZone, setTimeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const listed = readScheduleList(await client.get<unknown>('/api/v1/schedules'))
      setRows(listed.rows)
      setInvalid(listed.invalid)
    } catch (failure) {
      setError(diagnose(zb, failure))
    } finally {
      setLoading(false)
    }
  }, [client, zb])

  useEffect(() => { void load() }, [load])

  const act = async (id: string, action: 'pause' | 'resume' | 'run-now' | 'delete', body?: unknown): Promise<void> => {
    setBusy(id)
    setError(null)
    try {
      if (action === 'delete') await client.delete(`/api/v1/schedules/${encodeURIComponent(id)}`)
      else if (action === 'run-now') {
        await client.post(`/api/v1/schedules/${encodeURIComponent(id)}/run-now`, {
          clientRequestId: `${id}-${String(Date.now())}`,
        })
      } else await client.post(`/api/v1/schedules/${encodeURIComponent(id)}/${action}`, body ?? {})
      await load()
      if (action === 'delete' && openRuns === id) setOpenRuns(null)
      else if (openRuns === id) await loadRuns(id)
    } catch (failure) {
      setError(diagnose(zb, failure))
    } finally {
      setBusy(null)
    }
  }

  const loadRuns = async (id: string, cursor?: string): Promise<void> => {
    setRunsLoading(id)
    setError(null)
    try {
      const query = new URLSearchParams({ limit: String(RUNS_PAGE) })
      if (cursor !== undefined) query.set('cursor', cursor)
      const page = await client.get<ScheduleRunPage>(`/api/v1/schedules/${encodeURIComponent(id)}/runs?${query.toString()}`)
      setRuns(previous => ({
        ...previous,
        [id]: {
          ...page,
          runs: cursor === undefined ? page.runs : [...(previous[id]?.runs ?? []), ...page.runs],
        },
      }))
    } catch (failure) {
      setError(diagnose(zb, failure))
    } finally {
      setRunsLoading(previous => previous === id ? null : previous)
    }
  }

  const toggleRuns = async (id: string): Promise<void> => {
    if (openRuns === id) {
      setOpenRuns(null)
      return
    }
    setOpenRuns(id)
    await loadRuns(id)
  }

  const submit = async (): Promise<void> => {
    setBusy('create')
    setError(null)
    try {
      const zone = timeZone.trim()
      if (mode === 'cron') new Intl.DateTimeFormat('en', { timeZone: zone })
      const rule = mode === 'cron'
        ? { timing: { kind: 'cron', cron: { expression: cron.trim(), time_zone: zone } } }
        : { runAt: localAt(at) }
      await client.post('/api/v1/schedules', { title: title.trim(), prompt: prompt.trim(), ...rule })
      setTitle('')
      setPrompt('')
      await load()
    } catch (failure) {
      setError(diagnose(zb, failure))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="tzs-settings-card" data-panel="schedules">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 14 }}>{zb ? '计划任务' : 'Scheduled tasks'}</div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          {zb ? '刷新任务' : 'Refresh tasks'}
        </Button>
      </div>

      {error !== null && (
        <div role="alert" data-panel-error="schedules" style={{ fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' }}>
          {error}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
        <label style={{ display: 'flex', flexDirection: 'column', fontSize: 12 }}>
          {zb ? '名称' : 'Name'}
          <input aria-label={zb ? '任务名称' : 'Task name'} value={title} onChange={event => setTitle(event.target.value)} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', fontSize: 12, flex: 1, minWidth: 220 }}>
          {zb ? '指令' : 'Prompt'}
          <input aria-label={zb ? '任务指令' : 'Task prompt'} value={prompt} onChange={event => setPrompt(event.target.value)} />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', fontSize: 12 }}>
          {zb ? '类型' : 'Kind'}
          <select aria-label={zb ? '计划类型' : 'Schedule kind'} value={mode} onChange={event => setMode(event.target.value === 'at' ? 'at' : 'cron')}>
            <option value="cron">cron</option>
            <option value="at">at</option>
          </select>
        </label>
        {mode === 'cron' ? (
          <>
            <label style={{ display: 'flex', flexDirection: 'column', fontSize: 12 }}>
              cron
              <input aria-label="cron" value={cron} onChange={event => setCron(event.target.value)} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', fontSize: 12 }}>
              {zb ? 'IANA 时区' : 'IANA time zone'}
              <input aria-label="IANA time zone" placeholder="Asia/Tokyo" value={timeZone} onChange={event => setTimeZone(event.target.value)} />
            </label>
          </>
        ) : (
          <label style={{ display: 'flex', flexDirection: 'column', fontSize: 12 }}>
            {zb ? '运行时间' : 'Run at'}
            <input aria-label="run at" type="datetime-local" value={at} onChange={event => setAt(event.target.value)} />
          </label>
        )}
        <Button
          variant="primary"
          size="sm"
          disabled={busy === 'create' || title.trim() === '' || prompt.trim() === '' || (mode === 'at' ? at === '' : cron.trim() === '' || timeZone.trim() === '')}
          onClick={() => void submit()}
        >
          {zb ? '新建任务' : 'Create task'}
        </Button>
      </div>

      {rows.length === 0 && invalid.length === 0 && error === null && !loading && (
        <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
          {zb ? '还没有计划任务。' : 'No scheduled tasks yet.'}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {rows.map(row => (
          <div key={row.id} data-schedule={row.id} style={{ padding: 12, borderRadius: 10, border: '0.5px solid var(--dsw-alias-border-l2)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 13.5 }}>{row.title}</strong>
                  <Tag tone={row.enabled ? 'info' : 'neutral'}>{row.status}</Tag>
                  <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>{row.timing}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
                  {`${zb ? '下次' : 'next'} ${when(row.nextRunAt)} · ${zb ? '上次投递' : 'last delivery'} ${when(row.lastRunAt)}`}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <Button variant="primary" size="sm" disabled={busy === row.id} onClick={() => void act(row.id, 'run-now')}>
                  {zb ? '立即运行' : 'Run now'}
                </Button>
                {row.enabled ? (
                  <Button variant="outline" size="sm" disabled={busy === row.id}
                    onClick={() => void act(row.id, 'pause', { expectedUpdatedAt: row.updatedAt })}>
                    {zb ? '暂停' : 'Pause'}
                  </Button>
                ) : (
                  <Button variant="outline" size="sm" disabled={busy === row.id}
                    onClick={() => void act(row.id, 'resume', { expectedUpdatedAt: row.updatedAt })}>
                    {zb ? '恢复' : 'Resume'}
                  </Button>
                )}
                <Button variant="outline" size="sm" disabled={busy === row.id} onClick={() => void toggleRuns(row.id)}>
                  {zb ? '运行历史' : 'Runs'}
                </Button>
                <Button variant="outline" size="sm" disabled={busy === row.id} onClick={() => void act(row.id, 'delete')}>
                  {zb ? '删除' : 'Delete'}
                </Button>
              </div>
            </div>
            {openRuns === row.id && (
              <div>
                {runsLoading === row.id && <p role="status">{zb ? '正在读取运行历史…' : 'Loading run history…'}</p>}
                {runs[row.id] !== undefined && <ScheduleRunList runs={runs[row.id]?.runs ?? []} zb={zb} />}
                {runs[row.id]?.earlierRunsPruned === true && <p>{zb ? '部分较早记录已按保留策略清理。' : 'Some older runs have expired.'}</p>}
                {runs[row.id]?.nextCursor !== undefined && (
                  <Button variant="outline" size="sm" disabled={runsLoading === row.id}
                    onClick={() => void loadRuns(row.id, runs[row.id]?.nextCursor)}>
                    {zb ? '更早的记录' : 'Older runs'}
                  </Button>
                )}
              </div>
            )}
          </div>
        ))}
        {invalid.map(row => (
          <div key={row.id} data-invalid-schedule={row.id} style={{ padding: 12, borderRadius: 10, border: '0.5px solid var(--dsw-alias-state-warning-primary)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Tag tone="warning">{zb ? '已停用' : 'disabled'}</Tag>
              <strong style={{ fontSize: 13.5 }}>{row.title}</strong>
            </div>
            <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>{`migrationError: ${row.migrationError}`}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** One task's run attempts; every row carries its state, times, and error. */
function ScheduleRunList({ runs, zb }: { readonly runs: readonly ScheduleRun[]; readonly zb: boolean }): React.ReactElement {
  if (runs.length === 0) {
    return <div style={{ marginTop: 10, fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>{zb ? '还没有运行记录。' : 'No runs recorded yet.'}</div>
  }
  return (
    <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
      {runs.map(run => (
        <div key={run.runId} data-run={run.runId} style={{ fontSize: 12.5, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <Tag tone={run.state === 'succeeded' ? 'info' : run.state === 'failed' ? 'warning' : 'neutral'}>{run.state}</Tag>
          <span>{run.trigger}</span>
          <span>{`${zb ? '计划' : 'due'} ${when(run.scheduledInstant)}`}</span>
          <span>{`${zb ? '结束' : 'ended'} ${when(run.endedAt)}`}</span>
          {run.skipReason === undefined ? null : <span>{`${zb ? '原因' : 'reason'}: ${run.skipReason}`}</span>}
          {run.errorCode === undefined ? null : <span style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{`${run.errorCode}: ${run.errorMessage ?? ''}`}</span>}
        </div>
      ))}
    </div>
  )
}

/** Queue metrics; its own failure never hides the task list. */
function MetricsPanel({ client, locale }: AutomationsViewProps): React.ReactElement {
  const [snapshot, setSnapshot] = useState<StateSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    client.get<StateSnapshot>('/api/v1/state')
      .then(value => { if (live) setSnapshot(value) })
      .catch((failure: unknown) => { if (live) setError(panelFailure(failure)) })
    return () => { live = false }
  }, [client, locale])

  if (error !== null) {
    return <div data-panel-error="metrics" style={{ fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
  }
  if (snapshot === null) return <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>…</div>
  return (
    <div className="tzs-card-grid">
      <div className="tzs-settings-card">
        <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>{panelLabel('queueDepth', locale)}</div>
        <div style={{ fontSize: 22, fontWeight: 600 }}>{snapshot.queueDepth}</div>
      </div>
      <div className="tzs-settings-card">
        <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>{panelLabel('effectsLabel', locale)}</div>
        <div style={{ fontSize: 14, fontWeight: 500 }}>
          {`${panelLabel('effectPending', locale)} ${snapshot.effects.pending} / ${panelLabel('effectRunning', locale)} ${snapshot.effects.running} / ${panelLabel('effectFailed', locale)} ${snapshot.effects.failed}`}
        </div>
      </div>
      <div className="tzs-settings-card">
        <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>{panelLabel('checkWatchdog', locale)}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 500 }}>
          <StateDot state={snapshot.watchdog?.activeFindings ? 'warning' : 'done'} />
          <span>{`${snapshot.watchdog?.status ?? 'idle'} · ${String(snapshot.watchdog?.activeFindings ?? 0)}`}</span>
        </div>
      </div>
    </div>
  )
}

/** Watchdog findings and their interventions. */
function WatchdogPanel({ client, locale }: AutomationsViewProps): React.ReactElement {
  const zb = locale === 'zh-Hans'
  const [findings, setFindings] = useState<readonly WatchdogFinding[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const reply = await client.get<{ readonly items?: readonly WatchdogFinding[] }>('/api/v1/watchdog/findings?limit=50')
      setFindings(reply.items ?? [])
    } catch (failure) {
      setError(panelFailure(failure))
    }
  }, [client])

  useEffect(() => { void load() }, [load])

  const decide = async (requestId: string, approve: boolean): Promise<void> => {
    setBusyId(requestId)
    setError(null)
    try {
      await client.post(`/api/v1/watchdog/interventions/${encodeURIComponent(requestId)}/decide`, { approve })
      await load()
    } catch (failure) {
      setError(panelFailure(failure))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="tzs-settings-card" data-panel="watchdog">
      <div style={{ fontWeight: 600, fontSize: 14 }}>{panelLabel('navFindings', locale)}</div>
      {error !== null && (
        <div role="alert" data-panel-error="watchdog" style={{ fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
      )}
      {error !== null ? null : findings.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>{panelLabel('emptyFindings', locale)}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {findings.map(finding => (
            <div
              key={finding.findingId}
              style={{
                padding: 12, borderRadius: 10, border: '0.5px solid var(--dsw-alias-border-l2)',
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Tag tone={finding.severity === 'critical' || finding.severity === 'high' ? 'warning' : 'neutral'}>{finding.severity}</Tag>
                  <strong style={{ fontSize: 13.5 }}>{finding.kind}</strong>
                  <Tag tone="info">{finding.status}</Tag>
                </div>
                <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
                  {`Finding ${finding.findingId} · ${String(finding.occurrenceCount)}x`}
                  {finding.ticketId ? ` · Ticket ${finding.ticketId}` : ''}
                </div>
              </div>
              {finding.interventionRequestId !== undefined && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <Button variant="primary" size="sm" disabled={busyId === finding.interventionRequestId}
                    onClick={() => void decide(finding.interventionRequestId!, true)}>
                    {zb ? '批准干预' : 'Approve'}
                  </Button>
                  <Button variant="outline" size="sm" disabled={busyId === finding.interventionRequestId}
                    onClick={() => void decide(finding.interventionRequestId!, false)}>
                    {zb ? '拒绝' : 'Reject'}
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AutomationsView({ client, locale }: AutomationsViewProps): React.ReactElement {
  const zb = locale === 'zh-Hans'
  const [nonce, setNonce] = useState(0)
  return (
    <div className="tzs-page-scroll">
      <div className="tzs-page-inner">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
              {zb ? '计划任务、后台巡检与人工介入' : 'Scheduled tasks, Watchdog & Interventions'}
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
              {zb
                ? '计划任务与运行历史独立加载；Watchdog 发现与队列指标各自独立，互不影响。'
                : 'Scheduled tasks and their runs load independently of watchdog findings and queue metrics.'}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => setNonce(value => value + 1)}>
            <IconRefreshOutlineRegular size={14} />
            <span style={{ marginLeft: 4 }}>{zb ? '刷新' : 'Refresh'}</span>
          </Button>
        </div>

        <PanelBoundary key={`schedules-${String(nonce)}`} title={zb ? '计划任务' : 'Scheduled tasks'}>
          <SchedulePanel client={client} locale={locale} />
        </PanelBoundary>

        <PanelBoundary key={`metrics-${String(nonce)}`} title={zb ? '队列指标' : 'Queue metrics'}>
          <MetricsPanel client={client} locale={locale} />
        </PanelBoundary>

        <PanelBoundary key={`watchdog-${String(nonce)}`} title={zb ? 'Watchdog' : 'Watchdog'}>
          <WatchdogPanel client={client} locale={locale} />
        </PanelBoundary>
      </div>
    </div>
  )
}
