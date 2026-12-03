// 复用形态: F2 | 来源: packages/client/ui-settings-models/src/client/slot-contract.ts:29
import React, { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@tzs/cordis'
import type {} from '../../../../packages/client/ui-settings-models/src/client/slot-contract.ts'
import type {} from '../../../../packages/api/session-controller/src/client/index.ts'
import type { TurnTailOwnerProps } from '../../../../packages/client/ui-chat/src/client/contract/slots.ts'
import type {} from '../../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
import type {} from '../../../../packages/client/ui-workspace/src/client/contract/slots.ts'
import { TzsHostClient, type HostConnection, type LlmCatalogModel } from '../api/host-client.ts'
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

function SeatDialog({ label, children }: { readonly label: string; readonly children: (close: () => void) => React.ReactNode }): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const close = () => { dialog.current?.close(); setOpen(false) }
  return <>
    <button type="button" title={label} onClick={event => {
      event.stopPropagation()
      dialog.current?.showModal()
      setOpen(true)
    }}>{label}</button>
    {/* A sidebar row's action strip is display:none unless hovered. Keep its dialog out of that strip. */}
    {createPortal(<dialog ref={dialog} className="tzs-wave2-dialog" aria-label={label}
      onClick={event => event.stopPropagation()} onClose={() => setOpen(false)}>
      {open && children(close)}
      <button type="button" onClick={close}>{document.documentElement.lang.startsWith('zh') ? '关闭' : 'Close'}</button>
    </dialog>, document.body)}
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
    const refresh = useCallback(() => {
      void client.get<{ readonly models?: readonly LlmCatalogModel[]; readonly items?: readonly LlmCatalogModel[] }>('/api/v1/llm/models')
        .then(result => setModels(result.models ?? result.items ?? []), () => undefined)
    }, [])
    useEffect(refresh, [refresh])
    return <FailoverSettings api={client.wave2} models={models} zh={language()} onCatalogChanged={refresh} />
  }))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'tzs.wave2.memory' }, function MemorySeat() {
    const zh = language()
    return <SeatDialog label={zh ? '记忆' : 'Memory'}>{() => <MemoryInspector api={client.wave2} zh={zh} />}</SeatDialog>
  }))
  ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.row.action', id: 'tzs.wave2.session',
  }, function SessionSeat({ sessionId }: { readonly sessionId: string }) {
    const zh = language()
    return <SeatDialog label={zh ? '会话地图' : 'Session map'}>{close => <SessionTools sessionId={sessionId} zh={zh} onContinue={close} />}</SeatDialog>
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
    const labels = getPrimitiveLabels(zh ? 'zh-Hans' : 'en')
    return <div className="tzs-wave2-panel">
      <div className="tzs-wave2-controls">
        <button type="button" onClick={() => setPane('map')}>{zh ? '会话地图' : 'Map'}</button>
        <button type="button" onClick={() => setPane('history')}>{zh ? '分页历史' : 'Paged history'}</button>
        <button type="button" onClick={() => setPane('checkpoints')}>{zh ? '时光倒流' : 'Workspace changes'}</button>
      </div>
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
  }
}
