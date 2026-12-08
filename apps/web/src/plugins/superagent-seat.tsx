// 复用形态: F2 | 来源: apps/web/src/shell/AppShell.tsx:606
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react'
import type { Context } from '@tzs/cordis'
import type { DeliveryContract } from '@tzs/contracts'
import {
  Button, IconChevronDownOutlineRegular, IconFolderOpenOutlineRegular, IconLayersOutlineRegular, Input, Menu, Modal,
  PermissionIconAutoReviewRegular, PermissionIconFullAccessRegular, PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteRegular, Tag,
} from '@tzs/client-ui-primitives'
import type { MainPanelId } from '../../../../packages/client/ui-layout/src/client/index.ts'
import type {} from '../../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
import type {} from '../../../../packages/client/ui-settings-models/src/client/slot-contract.ts'
import type { ModelSelection } from '../../../../packages/api/session-controller/src/types.ts'
import type { ModelCatalogDirectory } from '../../../../packages/client/ui-model-selection/src/client/catalog.ts'
import { bindingOf, hasModel, selectionOf, SuperAgentModelPicker, useSharedModelCatalog } from '../views/SuperAgentModelPicker.tsx'
import {
  TzsHostClient, type AgentMode, type HostConnection, type LlmDefaultSelection, type PermissionPreset, type TicketSummary, type UserPreferences, type WorkspaceRecord,
} from '../api/host-client.ts'

const TICKET_PERMISSIONS = {
  'read-only': { en: 'Read Only', zh: '仅可查看', Icon: PermissionIconReadOnlyRegular },
  'workspace-write': { en: 'Workspace Write', zh: '可在工作区内修改', Icon: PermissionIconWorkspaceWriteRegular },
  'auto-review': { en: 'Auto review', zh: '自动审查', Icon: PermissionIconAutoReviewRegular },
  'full-access': { en: 'Full access', zh: '完全权限', Icon: PermissionIconFullAccessRegular },
} as const
type TicketPermission = Extract<PermissionPreset, 'read-only' | 'workspace-write'>

const PANEL = 'tzs.superagent' as MainPanelId
const TicketConversation = lazy(async () => ({ default: (await import('../views/ConversationView.tsx')).ConversationView }))
interface SuperAgentModelSettings {
  readonly model: LlmDefaultSelection | null
}
interface DefaultSnapshot {
  readonly model: ModelSelection | null
  readonly error?: string
}

export interface WorkbenchState {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly workers?: {
    readonly running: number
    readonly queued: number
    readonly slotUsage?: { readonly automatic: number; readonly human: number; readonly humanExtra: number }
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
  const slots = workers?.slotUsage
  return <>
    {slots === undefined || workers === undefined ? <Tag tone="outline">{zh ? '执行中' : 'Workers'} {running}</Tag> : <>
      <Tag tone="outline">{zh ? '自动运行' : 'Automatic'} {slots.automatic}/{workers.limits.global}</Tag>
      <Tag tone="outline">{zh ? '人工普通席位' : 'Human regular slots'} {slots.human - slots.humanExtra}</Tag>
      <Tag tone="outline">{zh ? '人工 +1 席位' : 'Human +1 slots'} {slots.humanExtra}</Tag>
    </>}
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
  let sharedCatalog: ModelCatalogDirectory | undefined
  let defaultState: DefaultSnapshot = { model: null }
  let settingsGeneration = 0
  const listeners = new Set<() => void>()
  const notify = () => { for (const listener of listeners) listener() }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const getCatalog = () => sharedCatalog
  const getDefaults = () => defaultState
  const reloadCatalog = () => { void sharedCatalog?.load().catch(() => { /* selector renders the load error */ }) }
  const refreshCatalog = () => { sharedCatalog?.refresh() }
  const loadDefault = (): void => {
    const generation = ++settingsGeneration
    void client.get<SuperAgentModelSettings>('/api/v1/settings/superagent-model').then(value => {
      if (generation !== settingsGeneration) return
      defaultState = { model: selectionOf(value.model ?? null) }
      notify()
    }).catch((error: unknown) => {
      if (generation !== settingsGeneration) return
      defaultState = { ...defaultState, error: String(error) }
      notify()
    })
  }
  // Direct Chat owns this service; SuperAgent observes its same catalog.
  ctx.inject(['modelDirectories'], scope => {
    const directory = scope.modelDirectories.sharedCatalog()
    sharedCatalog = directory
    notify()
    scope.effect(() => () => {
      if (sharedCatalog !== directory) return
      sharedCatalog = undefined
      notify()
    }, 'SuperAgent shared model catalog')
  })
  const startupSelectionRevision = ctx.layout.panelSelectionRevision
  let writes = Promise.resolve()
  const language = () => document.documentElement.lang.startsWith('zh') ? 'zh-Hans' : 'en'
  const changeMode = (mode: AgentMode): void => {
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
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer', id: 'tzs.superagent-default-model',
  }, function SuperAgentDefaultSettings() {
    const directory = useSyncExternalStore(subscribe, getCatalog, getCatalog)
    const catalog = useSharedModelCatalog(directory)
    return <DefaultModelEditor zh={language() === 'zh-Hans'} catalog={catalog} />
  }))
  ctx.effect(() => {
    let active = true
    const unsubscribe = window.tzsShell?.onHostChanged?.(next => {
      client.updateConnection(next)
      defaultState = { model: null }
      notify()
      loadDefault()
    })
    loadDefault()
    void client.get<{ readonly preferences: UserPreferences }>('/api/v1/preferences').then(({ preferences }) => {
      if (active && ctx.layout.panelSelectionRevision === startupSelectionRevision
        && ctx.layout.panelInfo.getSnapshot().activePanelId === null
        && (preferences.lastActiveMode ?? preferences.defaultMode) === 'superagent') ctx.layout.selectPanel(PANEL)
    }).catch((error: unknown) => { ctx.logger.warn('mode preference read failed: %s', String(error)) })
    return () => { active = false; ++settingsGeneration; unsubscribe?.() }
  }, 'SuperAgent mode preference')

  function DefaultModelEditor({ zh, catalog }: { readonly zh: boolean; readonly catalog: ReturnType<typeof useSharedModelCatalog> }) {
    const saved = useSyncExternalStore(subscribe, getDefaults, getDefaults)
    const [draft, setDraft] = useState<ModelSelection | null>(null)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string>()
    const save = async (): Promise<void> => {
      if (saving || draft === null || !hasModel(catalog, draft)) return
      setSaving(true)
      setError(undefined)
      const generation = settingsGeneration
      try {
        const value = await client.put<SuperAgentModelSettings>('/api/v1/settings/superagent-model', bindingOf(draft))
        if (generation !== settingsGeneration) return
        defaultState = { model: selectionOf(value.model) }
        setDraft(null)
        notify()
      } catch (failure) {
        setError(String(failure))
      } finally {
        setSaving(false)
      }
    }
    return <div className="tzs-settings-card tzs-superagent-field">
      <span>{zh ? 'SuperAgent 默认模型' : 'SuperAgent default model'}</span>
      <SuperAgentModelPicker catalog={catalog} current={draft ?? saved.model} zh={zh} locked={saving}
        testId="superagent-default-model" ariaLabel={zh ? '选择 SuperAgent 默认模型' : 'Select SuperAgent default model'}
        onSelect={setDraft} reload={reloadCatalog} refresh={refreshCatalog} />
      <Button size="sm" variant="outline" data-testid="superagent-save-default-model"
        disabled={saving || !hasModel(catalog, draft)}
        onClick={() => { void save() }}>{zh ? '保存默认模型' : 'Save default model'}</Button>
      <small>{zh ? '仅影响之后创建的工单。' : 'Applies to new tickets only.'}</small>
      {(error ?? saved.error) !== undefined && <p className="tzs-superagent-error" role="alert">{error ?? saved.error}</p>}
    </div>
  }

  function Workbench() {
    const locale = language()
    const zh = locale === 'zh-Hans'
    const [ticket, setTicket] = useState(selectedTicket)
    const [tickets, setTickets] = useState<readonly TicketSummary[]>([])
    const [workspaces, setWorkspaces] = useState<readonly WorkspaceRecord[]>([])
    const [workspace, setWorkspace] = useState('')
    const [permissionPreset, setPermissionPreset] = useState<TicketPermission>('workspace-write')
    const [permissionMenuOpen, setPermissionMenuOpen] = useState(false)
    const [showFullAccessRisk, setShowFullAccessRisk] = useState(false)
    const [workspaceMenu, setWorkspaceMenu] = useState(false)
    const [text, setText] = useState('')
    const [artifactPath, setArtifactPath] = useState('')
    const [expectedText, setExpectedText] = useState('')
    const [status, setStatus] = useState<WorkbenchState>()
    const [loadError, setLoadError] = useState<string>()
    const [submitError, setSubmitError] = useState<string>()
    const [busy, setBusy] = useState(false)
    const [picking, setPicking] = useState(false)

    const directory = useSyncExternalStore(subscribe, getCatalog, getCatalog)
    const catalog = useSharedModelCatalog(directory)
    const savedModel = useSyncExternalStore(subscribe, getDefaults, getDefaults).model
    const [override, setOverride] = useState<ModelSelection | null>(null)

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
      if (busy || picking || showFullAccessRisk || !workspace || !text.trim()) return
      setSubmitError(undefined)
      if (override !== null && !hasModel(catalog, override)) {
        setSubmitError(zh ? '所选模型不可用，请重新选择。' : 'Selected model unavailable. Choose another model.')
        return
      }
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
          text: text.trim(), workspaceDir: workspace, permissionPreset,
          ...(override === null ? {} : bindingOf(override)),
          ...(deliveryContract === undefined ? {} : { deliveryContract }),
        })
        setText('')
        setPermissionPreset('workspace-write')
        setOverride(null)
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
    const permissionLocale = zh ? 'zh' : 'en'
    const currentPermissionLabel = TICKET_PERMISSIONS[permissionPreset][permissionLocale]
    const CurrentPermissionIcon = TICKET_PERMISSIONS[permissionPreset].Icon
    return <section aria-label="SuperAgent" className="tzs-superagent">
      <header className="tzs-superagent-header">
        <h1>SuperAgent</h1>
        <Button variant="outline" size="sm" onClick={() => changeMode('direct-chat')}>Direct Chat</Button>
      </header>
      <DefaultModelEditor zh={zh} catalog={catalog} />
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
          <label className="tzs-superagent-field">{zh ? '工单说明' : 'Task description'}
            <textarea required rows={4} value={text} onChange={event => setText(event.currentTarget.value)} />
          </label>
          <div className="tzs-superagent-composer-controls">
            <SuperAgentModelPicker catalog={catalog} current={override ?? savedModel} zh={zh} locked={busy}
              testId="superagent-ticket-model" ariaLabel={zh ? '选择本工单模型' : 'Select ticket model'}
              follow={{ active: override === null, label: zh ? '跟随 SuperAgent 默认模型' : 'Follow SuperAgent default',
                onSelect: () => setOverride(null) }}
              onSelect={setOverride} reload={reloadCatalog} refresh={refreshCatalog} />
            <Menu open={permissionMenuOpen} portal side="top" selectedId={permissionPreset}
              items={Object.entries(TICKET_PERMISSIONS).map(([id, option]) => ({
                id,
                label: option[permissionLocale] + (id === 'auto-review' || id === 'full-access'
                  ? (zh ? '（SuperAgent 暂不支持）' : ' (not available for SuperAgent)') : ''),
                icon: <option.Icon aria-hidden="true" />,
                disabled: id === 'auto-review',
              }))}
              onSelect={id => {
                setPermissionMenuOpen(false)
                if (busy) return
                if (id === 'full-access') setShowFullAccessRisk(true)
                else if (id === 'read-only' || id === 'workspace-write') setPermissionPreset(id)
              }}
              onClose={() => setPermissionMenuOpen(false)}
              anchor={<Button variant="outline" aria-haspopup="menu" aria-expanded={permissionMenuOpen}
                aria-label={zh ? '本工单权限：' + currentPermissionLabel : 'Ticket access mode: ' + currentPermissionLabel}
                data-testid="superagent-ticket-permission" disabled={busy || showFullAccessRisk}
                icon={<CurrentPermissionIcon aria-hidden="true" />}
                onClick={() => setPermissionMenuOpen(open => !open)}>
                {currentPermissionLabel}<IconChevronDownOutlineRegular size={14} aria-hidden="true" />
              </Button>} />
            <Button className="tzs-superagent-submit" variant="primary" type="submit" disabled={busy || picking || showFullAccessRisk || !workspace || !text.trim()}>
              {busy ? (zh ? '正在提交…' : 'Submitting…') : (zh ? '提交工单' : 'Submit ticket')}
            </Button>
          </div>
          <Modal open={showFullAccessRisk} tone="warning"
            title={zh ? '完全权限不可用' : 'Full access is unavailable'}
            closeLabel={zh ? '关闭' : 'Close'}
            onClose={() => setShowFullAccessRisk(false)}
            footer={<Button variant="outline" onClick={() => setShowFullAccessRisk(false)}>{zh ? '取消' : 'Cancel'}</Button>}>
            <p>{zh
              ? '完全权限会减少确认步骤，让代理直接运行更多操作。当前 SuperAgent 不支持此模式，本工单的权限未更改。'
              : 'Full access reduces confirmation steps and lets the agent perform more actions directly. SuperAgent does not support this mode, and your ticket permissions have not changed.'}</p>
          </Modal>
          {submitError !== undefined && <p className="tzs-superagent-error" role="alert">{submitError}</p>}
        </form>}
    </section>
  }
}
