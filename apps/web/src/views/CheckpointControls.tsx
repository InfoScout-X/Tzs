// 复用形态: F2 | 来源: apps/web/src/api/wave2.ts:156
import { Button, Checkbox, Modal } from '@tzs/client-ui-primitives'
import React, { useEffect, useId, useState } from 'react'
import type { RollbackOutcome } from '@tzs/contracts'
import { HostHttpError } from '../api/host-client.ts'
import { conflictPaths, type Checkpoint, type Wave2HostApi } from '../api/wave2.ts'

interface TimelineEvent {
  readonly seq: number
  readonly kind: string
  readonly step: number
  readonly at: string
  readonly payload: Readonly<Record<string, unknown>>
}

export function checkpointAnchors(events: readonly TimelineEvent[], checkpoints: readonly Checkpoint[]): Map<string, Checkpoint> {
  const anchors = new Map<string, Checkpoint>()
  let assistant: string | undefined
  let lastTextStep: number | undefined
  let currentTurnSeq: number | undefined
  for (const event of events) {
    if (event.kind === 'user-message' || event.kind === 'turn-finished' || event.kind === 'turn-error') {
      assistant = undefined
      lastTextStep = undefined
      const seq = event.payload['turnSeq']
      currentTurnSeq = event.kind === 'user-message' && typeof seq === 'number' ? seq : undefined
    }
    if (event.kind === 'tool-start' || event.kind === 'reasoning-delta') lastTextStep = undefined
    if (event.kind === 'text-delta' && (lastTextStep !== event.step || assistant === undefined)) {
      assistant = 'a-' + String(event.seq)
      lastTextStep = event.step
    }
    if (assistant !== undefined && event.kind === 'workspace/checkpoint_ready') {
      const checkpoint = checkpoints.find(item => item.checkpointId === event.payload['checkpointId'])
      if (checkpoint !== undefined && checkpoint.entries.length > 0) anchors.set(assistant, checkpoint)
    } else if (assistant !== undefined && currentTurnSeq !== undefined) {
      const checkpoint = checkpoints.find(item => item.turnSeq === currentTurnSeq)
      if (checkpoint !== undefined && checkpoint.entries.length > 0) {
        for (const [row, item] of anchors) if (item.checkpointId === checkpoint.checkpointId) anchors.delete(row)
        anchors.set(assistant, checkpoint)
      }
    }
  }
  return anchors
}

export function useCheckpoints(api: Wave2HostApi, sessionId: string | undefined, revision: number): readonly Checkpoint[] {
  const [data, setData] = useState<{ id: string; items: readonly Checkpoint[] }>()
  useEffect(() => {
    if (sessionId === undefined) return
    const abort = new AbortController()
    void api.checkpoints(sessionId, abort.signal).then(result => {
      if (!abort.signal.aborted) setData({ id: sessionId, items: result.items })
    }, () => undefined)
    return () => abort.abort()
  }, [api, sessionId, revision])
  return data?.id === sessionId ? data?.items ?? [] : []
}

export function CheckpointControls({ api, checkpoint, zh, disabled }: {
  readonly api: Wave2HostApi
  readonly checkpoint: Checkpoint
  readonly zh: boolean
  readonly disabled?: boolean
}): React.ReactElement {
  const [open, setOpen] = useState(false)
  const modeGroup = useId()
  const [mode, setMode] = useState<'all' | 'files'>('all')
  const [files, setFiles] = useState<readonly string[]>([])
  const [conflicts, setConflicts] = useState<readonly string[] | null>(null)
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)
  const [undo, setUndo] = useState<string>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const perform = async (redo: boolean) => {
    setBusy(true)
    setError('')
    try {
      const selected = mode === 'files' ? files : undefined
      const result: RollbackOutcome = redo && undo !== undefined
        ? await api.redoCheckpoint(checkpoint.sessionId, undo)
        : await api.rollbackCheckpoint(checkpoint.sessionId, checkpoint.turnSeq, selected, conflicts !== null && force)
      if (result.conflicts.length > 0) {
        if (redo) {
          setError(zh ? '文件发生冲突，无法重做。' : 'Workspace files changed and redo could not be applied.')
          return
        }
        setConflicts(result.conflicts.map(item => item.path))
        setForce(false)
        return
      }
      setUndo(redo ? undefined : result.undoCheckpointId)
      const changed = result.restoredFiles.length + result.deletedFiles.length
      setNotice(zh ? `${redo ? '重做' : '时光倒流'}完成，更新了 ${changed} 个文件。`
        : `${redo ? 'Redo' : 'Rollback'} completed. ${changed} file(s) updated.`)
      setConflicts(null)
      setOpen(false)
    } catch (failure) {
      if (failure instanceof HostHttpError && failure.status === 409 && failure.code === 'CHECKPOINT_DIRTY_CONFLICT') {
        setConflicts(conflictPaths(failure.details))
        setForce(false)
      } else setError(failure instanceof Error ? failure.message : (zh ? '操作失败' : 'Operation failed'))
    } finally { setBusy(false) }
  }

  return <div className="tzs-wave2-checkpoint">
    <div className="tzs-wave2-controls">
      <span className="tzs-wave2-badge">{checkpoint.entries.length} {zh ? '个改动文件' : 'changed files'}</span>
      <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => {
        setMode('all'); setFiles([]); setConflicts(null); setForce(false); setError('')
        setOpen(true)
      }}>{zh ? '撤销改动（时光倒流）' : 'Undo workspace changes'}</Button>
      {undo !== undefined && <Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => void perform(true)}>{zh ? '重做' : 'Redo'}</Button>}
    </div>
    {notice && <p className="tzs-wave2-audit" role="status">{zh ? '系统' : 'System'} · {notice}</p>}
    {!open && error && <p role="alert">{error}</p>}
    <Modal open={open} onClose={() => { if (!busy) setOpen(false) }}
      title={conflicts === null ? (zh ? '回滚工作区改动' : 'Roll back workspace changes') : (zh ? '检测到文件冲突' : 'Workspace conflicts')}
      closeLabel={zh ? '关闭' : 'Close'} className="tzs-wave2-dialog" contentClassName="tzs-wave2-dialog-content"
      {...(conflicts === null ? {} : { tone: 'warning' as const })}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{zh ? '取消' : 'Cancel'}</Button>
        <Button variant="primary" disabled={busy || (mode === 'files' && (files.length === 0 || files.length > 256)) || (conflicts !== null && !force)}
          onClick={() => void perform(false)}>{conflicts === null ? (zh ? '确认回滚' : 'Confirm rollback') : (zh ? '确认强制覆盖' : 'Confirm force overwrite')}</Button>
      </>}>
      <div className="tzs-wave2-panel">
        {error && <p role="alert">{error}</p>}
        {conflicts === null ? <>
          <label><input type="radio" name={modeGroup} checked={mode === 'all'} onChange={() => setMode('all')} /> {zh ? '撤销本轮及之后' : 'Undo this turn and later turns'}</label>
          <label><input type="radio" name={modeGroup} checked={mode === 'files'} onChange={() => setMode('files')} /> {zh ? '仅撤指定文件' : 'Undo selected files'}</label>
          <ul>{checkpoint.entries.map(file => <li key={file.path}>
            {mode === 'files'
              ? <Checkbox label={file.path} checked={files.includes(file.path)} disabled={busy}
                onChange={checked => setFiles(previous => checked ? [...previous, file.path] : previous.filter(path => path !== file.path))} />
              : <code>{file.path}</code>}
            {' '}<span>{file.preHash === null ? (zh ? '新增' : 'Added') : file.postHash === null ? (zh ? '删除' : 'Deleted') : (zh ? '修改' : 'Modified')}</span>
            {file.diff !== undefined && <pre>{file.diff}</pre>}
          </li>)}</ul>
        </> : <>
          <p>{zh ? '以下文件含回合外改动，强制覆盖会丢弃这些改动。' : 'These files changed outside the turn. Forcing rollback will overwrite those changes.'}</p>
          <ul>{conflicts.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          <Checkbox label={zh ? '强制覆盖' : 'Force overwrite'} checked={force} onChange={setForce} disabled={busy} />
        </>}
      </div>
    </Modal>
  </div>
}
