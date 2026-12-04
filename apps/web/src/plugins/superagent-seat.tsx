// 复用形态: F2 | 来源: apps/web/src/shell/AppShell.tsx:606
import { lazy, Suspense, useEffect, useState } from 'react'
import type { Context } from '@tzs/cordis'
import type { MainPanelId } from '../../../../packages/client/ui-layout/src/client/index.ts'
import type {} from '../../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
import {
  TzsHostClient, type AgentMode, type HostConnection, type TicketSummary, type UserPreferences, type WorkspaceRecord,
} from '../api/host-client.ts'

const PANEL = 'tzs.superagent' as MainPanelId
const TicketConversation = lazy(async () => ({ default: (await import('../views/ConversationView.tsx')).ConversationView }))
interface WorkbenchState {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly watchdog?: { readonly status: string; readonly activeFindings: number }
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
  }, function SuperAgentSwitch() {
    return <button type="button" onClick={() => changeMode('superagent')}>SuperAgent</button>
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
    const [text, setText] = useState('')
    const [status, setStatus] = useState<WorkbenchState>()
    const [loadError, setLoadError] = useState<string>()
    const [submitError, setSubmitError] = useState<string>()
    const [busy, setBusy] = useState(false)

    useEffect(() => {
      let active = true
      let timer: ReturnType<typeof setTimeout> | undefined
      const refresh = async (): Promise<void> => {
        try {
          const [list, state, directories] = await Promise.all([
            client.get<{ readonly items: readonly TicketSummary[] }>('/api/v1/tickets?limit=50'),
            client.get<WorkbenchState>('/api/v1/state'),
            client.get<{ readonly items: readonly WorkspaceRecord[] }>('/api/v1/workspaces'),
          ])
          if (!active) return
          setTickets(list.items)
          setStatus(state)
          setWorkspaces(directories.items)
          setWorkspace(current => current || directories.items[0]?.path || '')
          setLoadError(undefined)
        } catch (error) {
          if (active) setLoadError(String(error))
        } finally {
          if (active) timer = setTimeout(() => { void refresh() }, 3000)
        }
      }
      void refresh()
      return () => { active = false; clearTimeout(timer) }
    }, [])

    const showTicket = (next: string | null): void => {
      selectedTicket = next
      setTicket(next)
    }

    const submit = async (): Promise<void> => {
      if (busy || !text.trim()) return
      setBusy(true)
      setSubmitError(undefined)
      try {
        const directory = workspace || await window.tzsShell?.pickDirectory()
        if (!directory) throw new Error(zh ? '请选择工作区目录' : 'Choose a workspace directory first')
        if (!workspace) {
          await client.post<WorkspaceRecord>('/api/v1/workspaces', { path: directory })
          setWorkspace(directory)
        }
        const result = await client.post<{ readonly ticketId: string }>('/api/v1/tasks', { text: text.trim(), workspaceDir: directory })
        setText('')
        showTicket(result.ticketId)
      } catch (error) {
        setSubmitError(String(error))
      } finally {
        setBusy(false)
      }
    }

    return <section aria-label="SuperAgent" style={{ height: '100%', overflow: 'auto', padding: 16 }}>
      <button type="button" onClick={() => changeMode('direct-chat')}>Direct Chat</button>
      <h1>SuperAgent</h1>
      {status !== undefined && <p role="status">
        {zh ? '队列' : 'Queue'}: {status.queueDepth}
        {' · '}{zh ? '执行' : 'Effects'}: {status.effects.pending} / {status.effects.running} / {status.effects.failed}
        {' · '}{zh ? '待处理' : 'Attention'}: {tickets.filter(item => item.stage.stage === 'person').length}
        {status.watchdog !== undefined && <> · Watchdog: {status.watchdog.status} ({status.watchdog.activeFindings})</>}
      </p>}
      {loadError !== undefined && <p role="alert">{loadError}</p>}
      <details open={ticket === null}>
        <summary>{zh ? '工单列表' : 'Tickets'}</summary>
        <ul>{tickets.map(item => <li key={item.ticketId}>
          <button type="button" onClick={() => showTicket(item.ticketId)}>{item.title}</button>
          {' · '}{item.stage.action ?? item.stage.stage}
        </li>)}</ul>
      </details>
      {ticket !== null
        ? <><button type="button" onClick={() => showTicket(null)}>{zh ? '新建工单' : 'New ticket'}</button>
          <Suspense fallback={<p role="status">{zh ? '正在加载工单' : 'Loading ticket'}</p>}>
            <TicketConversation key={ticket} ticketId={ticket} client={client} locale={locale} />
          </Suspense></>
        : <form onSubmit={event => { event.preventDefault(); void submit() }}>
          <label>{zh ? '工作区' : 'Workspace'}{' '}
            <select value={workspace} onChange={event => setWorkspace(event.currentTarget.value)}>
              <option value="">{zh ? '选择目录…' : 'Choose a directory…'}</option>
              {workspaces.map(item => <option key={item.path} value={item.path}>{item.name}</option>)}
            </select>
          </label>
          <p><label>{zh ? '工单说明' : 'Task description'}{' '}
            <textarea required value={text} onChange={event => setText(event.currentTarget.value)} />
          </label></p>
          <button type="submit" disabled={busy || !text.trim()}>{zh ? '提交工单' : 'Submit ticket'}</button>
          {submitError !== undefined && <p role="alert">{submitError}</p>}
        </form>}
    </section>
  }
}
