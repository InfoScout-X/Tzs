// 复用形态: F2 | 来源: packages/client/ui-settings-models/src/client/slot-contract.ts:29
import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, IconBranchOutlineRegular, Modal, SegmentedControl, Tooltip } from '@tzs/client-ui-primitives'
import type { Context } from '@tzs/cordis'
import type {} from '../../../../packages/client/ui-settings-models/src/client/slot-contract.ts'
import type {} from '../../../../packages/client/ui-settings/src/client/contract/slots.ts'
import type {} from '../../../../packages/api/session-controller/src/client/index.ts'
import type { TurnTailOwnerProps } from '../../../../packages/client/ui-chat/src/client/contract/slots.ts'
import type {} from '../../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
import type {} from '../../../../packages/client/ui-workspace/src/client/contract/slots.ts'
import { TzsHostClient, type HostConnection, type LlmCatalogModel, type PluginSummary } from '../api/host-client.ts'
import { ModelPluginAccounts } from './model-plugin-accounts.tsx'
import type {} from '../../../../packages/client/ui-plugin-manager/src/client/index.ts'
import type { Checkpoint } from '../api/wave2.ts'
import { getPrimitiveLabels } from '../components/primitive-labels.ts'
import { CheckpointControls, useCheckpoints } from '../views/CheckpointControls.tsx'
import { FailoverSettings } from '../views/FailoverSettings.tsx'
import { MemoryInspector } from '../views/MemoryInspector.tsx'
import { SessionMap } from '../views/SessionMap.tsx'
import { PagedHistory } from '../views/ViewportHistory.tsx'

declare module '@tzs/api-session-controller/client' {
  interface SessionReferenceSourceMap {
    wave2History: unknown
  }
}

function SeatDialog({ label, zh, icon, showLabel, triggerClassName, children }: {
  readonly label: string
  readonly zh: boolean
  readonly icon: React.ReactNode
  readonly showLabel: boolean
  readonly triggerClassName: string
  readonly children: (close: () => void) => React.ReactNode
}): React.ReactElement {
  const [open, setOpen] = useState(false)
  const close = () => { setOpen(false) }
  return <>
    <Tooltip label={label} disabled={showLabel} side="right">
      <Button className={triggerClassName} icon={icon} size={showLabel ? 'md' : 'sm'}
        data-icon-only={showLabel ? undefined : ''} aria-label={label} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => { setOpen(true) }}>
        {showLabel && label}
      </Button>
    </Tooltip>
    <Modal open={open} onClose={close} title={label} closeLabel={zh ? '关闭' : 'Close'}
      className="tzs-wave2-dialog" contentClassName="tzs-wave2-dialog-content">
      {open && children(close)}
    </Modal>
  </>
}

export function mountWave2Seats(ctx: Context, connection: HostConnection): void {
  const client = new TzsHostClient(connection)
  const language = () => document.documentElement.lang.startsWith('zh')
  ctx.effect(() => {
    const unsubscribe = window.tzsShell?.onHostChanged?.(next => client.updateConnection(next))
    return () => unsubscribe?.()
  }, 'wave2 host connection')
  const pending = new Map<string, { readonly at: number; readonly result: Promise<readonly Checkpoint[]> }>()
  function checkpointsFor(sessionId: string): Promise<readonly Checkpoint[]> {
    const active = pending.get(sessionId)
    const now = Date.now()
    if (active !== undefined && now - active.at < 750) return active.result
    if (pending.size >= 64) {
      const first = pending.keys().next().value
      if (first !== undefined) pending.delete(first)
    }
    const result = client.wave2.checkpoints(sessionId).then(reply => reply.items, () => [])
    pending.set(sessionId, { at: now, result })
    return result
  }
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: 'tzs.wave2.checkpoint',
  }, function CheckpointSeat({ sessionId, turn, seq }: TurnTailOwnerProps & { readonly sessionId: string }) {
    const [checkpoint, setCheckpoint] = useState<Checkpoint>()
    const first = turn.start?.seq
    const last = turn.end?.seq
    useEffect(() => {
      if (first === undefined || last === undefined) return
      let current = true
      void checkpointsFor(sessionId).then(items => {
        if (!current) return
        const found = items.filter(item => item.entries.length > 0 && item.turnSeq >= first - 1 && item.turnSeq <= last)
        setCheckpoint(found.length === 1 ? found[0] : undefined)
      })
      return () => { current = false }
    }, [first, last, seq, sessionId])
    return checkpoint === undefined ? null : <CheckpointControls key={checkpoint.checkpointId}
      api={client.wave2} checkpoint={checkpoint} zh={language()} />
  }))
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({ name: 'settings.models.footer', id: 'tzs.wave2.models' }, function ModelsSeat() {
    const [models, setModels] = useState<readonly LlmCatalogModel[]>([])
    const [plugins, setPlugins] = useState<readonly PluginSummary[]>([])
    const modelRequest = useRef(0)
    const pluginRequest = useRef(0)
    const refresh = useCallback(() => {
      const current = ++modelRequest.current
      void client.get<{ readonly models?: readonly LlmCatalogModel[]; readonly items?: readonly LlmCatalogModel[] }>('/api/v1/llm/models')
        .then(result => {
          if (current === modelRequest.current) setModels(result.models ?? result.items ?? [])
        }, () => {
          if (current === modelRequest.current) setModels([])
        })
    }, [])
    const refreshPlugins = useCallback(() => {
      const current = ++pluginRequest.current
      void client.get<{ readonly items: readonly PluginSummary[] }>('/api/v1/plugins').then(result => {
        if (current === pluginRequest.current) setPlugins(result.items)
      }, () => {
        if (current === pluginRequest.current) setPlugins([])
      })
    }, [])
    useEffect(() => {
      const refreshAll = (): void => { refresh(); refreshPlugins() }
      const reset = (): void => {
        setModels([])
        setPlugins([])
        refreshAll()
      }
      refreshAll()
      const disposers = [
        ctx.remote.$on('llm/adapters-updated', refreshAll),
        ctx.remote.$on('llm/models-updated', refresh),
        ctx.get('desktopExternalPluginCatalog')?.subscribe?.(refreshAll),
        ctx.on('connection/reset', reset),
      ]
      return () => {
        modelRequest.current += 1
        pluginRequest.current += 1
        for (const dispose of disposers) dispose?.()
      }
    }, [refresh, refreshPlugins])
    return <>
      <ModelPluginAccounts client={client} plugins={plugins} zh={language()} onCatalogChanged={refresh} />
      <FailoverSettings api={client.wave2} models={models} zh={language()} onCatalogChanged={refresh} />
    </>
  }))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'tzs.wave2.memory', order: 59,
    label: () => language() ? '记忆' : 'Memory',
  }, function MemorySeat() {
    const zh = language()
    return <MemoryInspector api={client.wave2} zh={zh} />
  }))
  ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.row.action', id: 'tzs.wave2.session',
  }, function SessionSeat({ sessionId }: { readonly sessionId: string }) {
    const zh = language()
    return <SeatDialog label={zh ? '会话工具' : 'Session tools'} zh={zh} showLabel={false} triggerClassName="tzs-session-tools-trigger"
      icon={<IconBranchOutlineRegular size={14} aria-hidden="true" />}>
      {close => <SessionTools sessionId={sessionId} zh={zh} onContinue={close} />}
    </SeatDialog>
  }))

  function SessionTools({ sessionId, zh, onContinue }: { readonly sessionId: string; readonly zh: boolean; readonly onContinue: () => void }): React.ReactElement {
    const checkpoints = useCheckpoints(client.wave2, sessionId, 0)
    useEffect(() => {
      const sessions = ctx.get('sessions')
      if (sessions === undefined) return
      const held = sessions.retain(sessionId as Parameters<typeof sessions.retain>[0], { source: 'wave2History', connection: false })
      void held.ready.catch(() => undefined)
      return () => held.release()
    }, [sessionId])
    const [pane, setPane] = useState<'map' | 'history' | 'checkpoints'>('map')
    const tabs = useId()
    const labels = getPrimitiveLabels(zh ? 'zh-Hans' : 'en')
    return <div className="tzs-wave2-panel">
      <SegmentedControl id={tabs} value={pane} onChange={setPane} label={zh ? '会话工具' : 'Session tools'}
        options={[
          { value: 'map', label: zh ? '会话地图' : 'Map' },
          { value: 'history', label: zh ? '分页历史' : 'Paged history' },
          { value: 'checkpoints', label: zh ? '时光倒流' : 'Workspace changes' },
        ]} />
      <div className="tzs-wave2-panel" role="tabpanel" id={tabs + '-' + pane + '-panel'} aria-labelledby={tabs + '-' + pane}>
        {pane === 'map' && <SessionMap api={client.wave2} sessionId={sessionId} zh={zh}
          fork={async seq => {
            const sessions = ctx.get('sessions')
            if (sessions === undefined) throw new Error('Session catalog unavailable')
            return sessions.fork({ sessionId: sessionId as Parameters<typeof sessions.fork>[0]['sessionId'], atSeq: seq })
          }} onContinued={child => {
            const workspace = ctx.get('uiWorkspace')
            if (workspace === undefined) throw new Error('Session navigation unavailable')
            workspace.openSession(child as Parameters<typeof workspace.openSession>[0])
            onContinue()
          }} />}
        {pane === 'history' && <PagedHistory api={client.wave2} sessionId={sessionId} labels={labels.markdown} zh={zh} />}
        {pane === 'checkpoints' && checkpoints.filter(item => item.entries.length > 0).map(item => (
          <CheckpointControls key={item.checkpointId} api={client.wave2} checkpoint={item} zh={zh} />
        ))}
      </div>
    </div>
  }
}
