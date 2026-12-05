// 复用形态: F2 | 来源: apps/web/src/shell/AppShell.tsx:606
import { lazy, Suspense, useEffect, useState } from 'react'
import type { Context } from '@tzs/cordis'
import type { DeliveryContract } from '@tzs/contracts'
import { Button, IconChevronDownOutlineRegular, IconFolderOpenOutlineRegular, IconLayersOutlineRegular, Input, Menu, Tag } from '@tzs/client-ui-primitives'
import type { MainPanelId } from '../../../../packages/client/ui-layout/src/client/index.ts'
import type {} from '../../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
import {
  TzsHostClient, type AgentMode, type HostConnection, type TicketSummary, type UserPreferences, type WorkspaceRecord,
} from '../api/host-client.ts'

const PANEL = 'tzs.superagent' as MainPanelId
const TicketConversation = lazy(async () => ({ default: (await import('../views/ConversationView.tsx')).ConversationView }))
export interface WorkbenchState {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly workers?: {
    readonly running: number
    readonly queued: number
    readonly limits: { readonly global: number; readonly perOrigin: number; readonly perRepo: number }
  }
  readonly watchdog?: {
    readonly status: string
    readonly activeFindings: number
    readonly lastScanAt?: string
    readonly scanTotal?: number
    readonly overlapSkipped?: number
    readonly lastResult?: string
  }
}

/** Worker/queue/scan tags shared by the seat and its render test. */
export function WorkerStatusTags({ state, zh }: { readonly state: WorkbenchState; readonly zh: boolean }) {
  const workers = state.workers
  const watchdog = state.watchdog
  const queued = workers?.queued ?? state.queueDepth
  const running = workers?.running ?? state.effects.running
  return <>
    <Tag tone="outline">{zh ? '执行中' : 'Workers'} {running}{workers === undefined ? '' : `/${workers.limits.global}`}</Tag>
    <Tag tone="outline">{zh ? '排队' : 'Queued'} {queued}</Tag>
    {workers !== undefined && <Tag tone="outline">
      {zh ? `限额 ${workers.limits.global}/${workers.limits.perOrigin}/${workers.limits.perRepo}`
        : `Limits ${workers.limits.global}/${workers.limits.perOrigin}/${workers.limits.perRepo}`}
    </Tag>}
    {watchdog?.activeFindings !== undefined && watchdog.activeFindings > 0 &&
      <Tag tone="warning">{zh ? '运行异常' : 'Watchdog findings'} {watchdog.activeFindings}</Tag>}
    {watchdog?.lastScanAt !== undefined && <Tag tone="outline">
      {zh ? '最近扫描' : 'Last scan'} {new Date(watchdog.lastScanAt).toLocaleTimeString()}
      {watchdog.scanTotal === undefined ? '' : ` · ${String(watchdog.scanTotal)}`}
      {watchdog.overlapSkipped ? ` · ${zh ? '跳过' : 'skipped'} ${String(watchdog.overlapSkipped)}` : ''}
    </Tag>}
  </>
}

export function mountSuperAgentSeat(ctx: Context, connection: HostConnection): void {
  const client = new TzsHostClient(connection)
  let selectedTicket: string | null = null
  let navigation = 0
  let writes = Promise.resolve()
  const language = () => document.documentElement.lang.startsWith('zh') ? 'zh-Hans' : 'en'
  const changeMode = (mode: AgentMode): void => {
    ++navigation
    ctx.layout.selectPanel(mode === 'superagent' ? PANEL : null)
    writes = writes.then(async () => {
      await client.put('/api/v1/preferences', { lastActiveMode: mode })
    }).catch((error: unknown) => { ctx.logger.warn('mode preference update failed: %s', String(error)) })
  }

  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, Workbench))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: PANEL,
  }, function SuperAgentSwitch({ wide }: { readonly wide: boolean } = { wide: true }) {
    return <Button className="tzs-superagent-launcher" size={wide ? 'md' : 'sm'}
      aria-label="SuperAgent" data-icon-only={wide ? undefined : ''}
      icon={<IconLayersOutlineRegular size={16} aria-hidden="true" />}
      onClick={() => changeMode('superagent')}>{wide && 'SuperAgent'}</Button>
  }))
  ctx.effect(() => {
    let active = true
    const unsubscribe = window.tzsShell?.onHostChanged?.(next => client.updateConnection(next))
    void client.get<{ readonly preferences: UserPreferences }>('/api/v1/preferences').then(({ preferences }) => {
      if (active && navigation === 0 && ctx.layout.panelInfo.getSnapshot().activePanelId === null
        && (preferences.lastActiveMode ?? preferences.defaultMode) === 'superagent') ctx.layout.selectPanel(PANEL)
    }).catch((error: unknown) => { ctx.logger.warn('mode preference read failed: %s', String(error)) })
    return () => { active = false; unsubscribe?.() }
  }, 'SuperAgent mode preference')

  function Workbench() {
    const locale = language()
    const zh = locale === 'zh-Hans'
    const [ticket, setTicket] = useState(selectedTicket)
    const [tickets, setTickets] = useState<readonly TicketSummary[]>([])
    const [workspaces, setWorkspaces] = useState<readonly WorkspaceRecord[]>([])
    const [workspace, setWorkspace] = useState('')
    const [workspaceMenu, setWorkspaceMenu] = useState(false)
    const [text, setText] = useState('')
    const [artifactPath, setArtifactPath] = useState('')
    const [expectedText, setExpectedText] = useState('')
    const [status, setStatus] = useState<WorkbenchState>()
    const [loadError, setLoadError] = useState<string>()
    const [submitError, setSubmitError] = useState<string>()
    const [busy, setBusy] = useState(false)
    const [picking, setPicking] = useState(false)

    useEffect(() => {
      let active = true
      let timer: ReturnType<typeof setTimeout> | undefined
      const refresh = async (): Promise<void> => {
        try {
          const [list, state, directories] = await Promise.allSettled([
            client.get<{ readonly items: readonly TicketSummary[] }>('/api/v1/tickets?limit=50'),
            client.get<WorkbenchState>('/api/v1/state'),
            client.get<{ readonly items: readonly WorkspaceRecord[] }>('/api/v1/workspaces'),
          ])
          if (!active) return
          if (list.status === 'fulfilled') setTickets(list.value.items)
          if (state.status === 'fulfilled') setStatus(state.value)
          if (directories.status === 'fulfilled') {
            const items = directories.value.items
            setWorkspaces(items)
            setWorkspace(current => items.some(item => item.path === current) ? current : items[0]?.path ?? '')
          }
          const unavailable = [
            ...(list.status === 'rejected' ? [zh ? '工单' : 'Tickets'] : []),
            ...(state.status === 'rejected' ? [zh ? '运行状态' : 'Status'] : []),
            ...(directories.status === 'rejected' ? [zh ? '工作区' : 'Workspaces'] : []),
          ]
          setLoadError(unavailable.length === 0 ? undefined : zh
            ? '暂时无法加载：' + unavailable.join('、')
            : 'Temporarily unavailable: ' + unavailable.join(', '))
        } finally {
          if (active) timer = setTimeout(() => { void refresh() }, 3000)
        }
      }
      void refresh()
      return () => { active = false; clearTimeout(timer) }
    }, [zh])

    const showTicket = (next: string | null): void => {
      selectedTicket = next
      setTicket(next)
    }

    const pickWorkspace = async (): Promise<void> => {
      if (picking) return
      setPicking(true)
      setSubmitError(undefined)
      try {
        const path = await window.tzsShell?.pickDirectory()
        if (!path) return
        const directory = await client.post<WorkspaceRecord>('/api/v1/workspaces', { path })
        setWorkspaces(current => [directory, ...current.filter(item => item.path !== directory.path)])
        setWorkspace(directory.path)
      } catch {
        setSubmitError(zh ? '无法添加工作区，请检查目录是否可访问。' : 'Could not add the workspace. Check whether the folder is accessible.')
      } finally {
        setPicking(false)
      }
    }

    const submit = async (): Promise<void> => {
      if (busy || picking || !workspace || !text.trim()) return
      setSubmitError(undefined)
      const path = artifactPath.trim().replaceAll('\\', '/')
      if (path === '' && expectedText !== '') {
        setSubmitError(zh ? '请输入工作区内的文件相对路径，例如 sa-smoke.txt。'
          : 'Enter a file path relative to the workspace, such as sa-smoke.txt.')
        return
      }
      const deliveryContract: DeliveryContract | undefined = path === '' ? undefined : {
        revision: 1,
        checks: [{ kind: 'file', path, ...(expectedText === '' ? {} : { expectedText }) }],
      }
      setBusy(true)
      try {
        const result = await client.post<{ readonly ticketId: string }>('/api/v1/tasks', {
          text: text.trim(), workspaceDir: workspace,
          ...(deliveryContract === undefined ? {} : { deliveryContract }),
        })
        setText('')
        setArtifactPath('')
        setExpectedText('')
        showTicket(result.ticketId)
      } catch (error) {
        setSubmitError(error instanceof Error ? error.message
          : zh ? '工单提交失败，请重试。' : 'Could not submit the ticket. Try again.')
      } finally {
        setBusy(false)
      }
    }

    const workspaceLabel = zh ? '工作区' : 'Workspace'
    const currentWorkspace = workspaces.find(item => item.path === workspace)
    return <section aria-label="SuperAgent" className="tzs-superagent">
      <header className="tzs-superagent-header">
        <h1>SuperAgent</h1>
        <Button variant="outline" size="sm" onClick={() => changeMode('direct-chat')}>Direct Chat</Button>
      </header>
      {status !== undefined && <div className="tzs-superagent-status" role="status">
        <WorkerStatusTags state={status} zh={zh} />
        <Tag tone="outline">{zh ? '待处理' : 'Attention'} {tickets.filter(item => item.stage.stage === 'person').length}</Tag>
        {status.effects.failed > 0 && <Tag tone="danger">{zh ? '失败' : 'Failed'} {status.effects.failed}</Tag>}
      </div>}
      {loadError !== undefined && <p className="tzs-superagent-error" role="alert">{loadError}</p>}
      <details className="tzs-settings-card tzs-superagent-list" open={ticket === null}>
        <summary>{zh ? '工单列表' : 'Tickets'}</summary>
        {tickets.length === 0
          ? !loadError && status && <p>{zh ? '暂无工单' : 'No tickets yet'}</p>
          : <ul>{tickets.map(item => <li key={item.ticketId}>
            <Button size="sm" aria-current={item.ticketId === ticket ? 'true' : undefined}
              onClick={() => showTicket(item.ticketId)}>{item.title}</Button>
            <Tag tone="outline">{item.stage.action ?? item.stage.stage}</Tag>
          </li>)}</ul>}
      </details>
      {ticket !== null
        ? <><Button className="tzs-superagent-new" variant="outline" onClick={() => showTicket(null)}>{zh ? '新建工单' : 'New ticket'}</Button>
          <Suspense fallback={<p role="status">{zh ? '正在加载工单' : 'Loading ticket'}</p>}>
            <TicketConversation key={ticket} ticketId={ticket} client={client} locale={locale} />
          </Suspense></>
        : <form className="tzs-settings-card tzs-superagent-form" onSubmit={event => { event.preventDefault(); void submit() }}>
          <h2>{zh ? '新建工单' : 'New ticket'}</h2>
          <div className="tzs-superagent-field">
            <span>{workspaceLabel}</span>
            <div className="tzs-superagent-workspaces">
              {workspaces.length > 0 && <Menu open={workspaceMenu} portal minWidthFromAnchor
                selectedId={workspace} items={workspaces.map(item => ({ id: item.path, label: item.name }))}
                onClose={() => setWorkspaceMenu(false)} onSelect={id => { setWorkspace(id); setWorkspaceMenu(false) }}
                anchor={<Button variant="outline" aria-haspopup="menu" aria-expanded={workspaceMenu}
                  aria-label={currentWorkspace ? workspaceLabel + ': ' + currentWorkspace.name : workspaceLabel}
                  onClick={() => setWorkspaceMenu(open => !open)}>{currentWorkspace?.name ?? workspaceLabel}
                  <IconChevronDownOutlineRegular size={14} aria-hidden="true" /></Button>} />}
              <Button variant={workspaces.length ? 'ghost' : 'outline'} disabled={picking || busy}
                icon={<IconFolderOpenOutlineRegular size={16} aria-hidden="true" />} onClick={() => { void pickWorkspace() }}>
                {zh ? '添加工作区…' : 'Add workspace…'}
              </Button>
            </div>
          </div>
          <label className="tzs-superagent-field">{zh ? '工单说明' : 'Task description'}
            <textarea required rows={4} value={text} onChange={event => setText(event.currentTarget.value)} />
          </label>
          <details className="tzs-superagent-field">
            <summary>{zh ? '交付文件（可选）' : 'Delivery file (optional)'}</summary>
            <label className="tzs-superagent-field">
              {zh ? '工作区内的文件相对路径' : 'File path relative to the workspace'}
              <Input name="deliveryPath" maxLength={1024} value={artifactPath}
                onChange={event => setArtifactPath(event.currentTarget.value)} />
            </label>
            <label className="tzs-superagent-field">
              {zh ? '期望文件内容（可选）' : 'Expected file contents (optional)'}
              <textarea name="expectedText" rows={2} maxLength={65_536} value={expectedText}
                onChange={event => setExpectedText(event.currentTarget.value)} />
            </label>
          </details>
          <Button className="tzs-superagent-submit" variant="primary" type="submit" disabled={busy || picking || !workspace || !text.trim()}>
            {busy ? (zh ? '正在提交…' : 'Submitting…') : (zh ? '提交工单' : 'Submit ticket')}
          </Button>
          {submitError !== undefined && <p className="tzs-superagent-error" role="alert">{submitError}</p>}
        </form>}
    </section>
  }
}
