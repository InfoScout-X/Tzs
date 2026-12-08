/**
 * Rich DSH-grade Ticket Conversation & Autonomous Coding Agent Timeline (`ConversationView`).
 * Uses `@tzs/client-ui-primitives` directly (`MarkdownText`, `DisclosureRow`,
 * `ReadBlock`, `DiffBlock`, `TerminalBlock`, `SearchBlock`, `JsonTree`, `RiskConfirmation`).
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  DiffBlock,
  DisclosureRow,
  IconApiOutlineRegular,
  IconCheckCircleOutlineRegular,
  IconCompactOutlineRegular,
  IconFolderOpenRegular,
  IconSearchOutlineRegular,
  IconSendOutlineRegular,
  IconStopFillRegular,
  IconThinkOutlineRegular,
  JsonTree,
  ReadBlock,
  RiskConfirmation,
  SearchBlock,
  StateDot,
  Tag,
  TerminalBlock,
  UserMessageBubble,
  languageForPath,
} from '@tzs/client-ui-primitives'
import type { ToolReceipt } from '@tzs/contracts'
import type { TicketDetail, TicketRunEvent, TicketRunLog, TzsHostClient } from '../api/host-client.ts'
import { CheckpointControls, checkpointAnchors, useCheckpoints } from './CheckpointControls.tsx'
import { ViewportMessage } from './ViewportHistory.tsx'
import type { Locale } from '../shell/AppShell.tsx'
import { getPrimitiveLabels } from '../components/primitive-labels.ts'
import { parseGitDiffToHunks } from '../components/diff-parser.ts'

export interface ConversationViewProps {
  readonly client: TzsHostClient
  readonly ticketId: string
  readonly locale: Locale
  readonly onRunLogLoaded?: (runLog: TicketRunLog) => void
  readonly onArtifactsLoaded?: (artifacts: readonly { readonly kind: string; readonly uri: string }[]) => void
  readonly onTicketMutated?: () => void
  readonly onOpenDiffTab?: () => void
}

interface GroupedToolEntry {
  readonly kind: 'tool'
  readonly key: string
  readonly toolCallId: string
  readonly toolName: string
  readonly argumentsText: string
  readonly streamOutput: string
  readonly finished: boolean
  readonly ok: boolean
  readonly durationMs?: number | undefined
  readonly receipt?: ToolReceipt | undefined
  readonly outputPreview: string
  readonly error?: string | undefined
}

type TimelineItem =
  | { readonly kind: 'reasoning'; readonly key: string; readonly step: number; readonly text: string; readonly streaming: boolean }
  | { readonly kind: 'assistant'; readonly key: string; readonly step: number; readonly text: string; readonly streaming: boolean }
  | GroupedToolEntry
  | { readonly kind: 'compaction'; readonly key: string; readonly initialTokens: number; readonly finalTokens: number }
  | { readonly kind: 'steer'; readonly key: string; readonly text: string }
  | { readonly kind: 'terminal-state'; readonly key: string; readonly summary: string }

function tryParseJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return undefined
  } catch {
    return undefined
  }
}

function ToolEventCard({
  entry,
  workspaceDir,
  locale,
}: {
  readonly entry: GroupedToolEntry
  readonly workspaceDir: string
  readonly locale: Locale
}): React.ReactElement {
  const [open, setOpen] = useState(entry.toolName === 'run_command' || !entry.ok)
  const labels = getPrimitiveLabels(locale)
  const zh = locale === 'zh-Hans'
  const argsObj = useMemo(() => tryParseJson(entry.argumentsText), [entry.argumentsText])

  const summary = useMemo(() => {
    if (entry.toolName === 'run_command' && typeof argsObj?.['command'] === 'string') {
      return `${zh ? '执行命令' : 'Run'}: ${argsObj['command'].slice(0, 64)}`
    }
    if ((entry.toolName === 'read_file' || entry.toolName === 'edit_file' || entry.toolName === 'write_file') && typeof argsObj?.['path'] === 'string') {
      return `${entry.toolName}: ${argsObj['path']}`
    }
    if (entry.toolName === 'search_text' && typeof argsObj?.['query'] === 'string') {
      return `${zh ? '搜索' : 'Search'}: ${argsObj['query']}`
    }
    return entry.toolName
  }, [entry.toolName, argsObj, zh])

  const output = entry.streamOutput || entry.outputPreview
  const renderedBody = useMemo(() => {
    if (entry.toolName === 'run_command') {
      const cmd = typeof argsObj?.['command'] === 'string' ? argsObj['command'] : entry.argumentsText
      return (
        <TerminalBlock
          command={cmd}
          cwd={workspaceDir}
          output={entry.error ? `${output}\n${entry.error}` : output}
          running={!entry.finished}
          exitCode={entry.finished ? (entry.ok ? 0 : 1) : undefined}
          labels={labels.terminal}
        />
      )
    }
    if (entry.finished && entry.ok && entry.toolName === 'read_file' && typeof argsObj?.['path'] === 'string') {
      const filePath = argsObj['path']
      const lines = output.split(/\r?\n/u).map((text, idx) => ({ number: idx + 1, text }))
      return (
        <ReadBlock
          label={filePath}
          lines={lines}
          totalLines={lines.length}
          lang={languageForPath(filePath)}
          labels={labels.read}
        />
      )
    }
    if (entry.finished && entry.ok && (entry.toolName === 'edit_file' || entry.toolName === 'write_file') && typeof argsObj?.['path'] === 'string') {
      const filePath = argsObj['path']
      const oldText = entry.toolName === 'edit_file' && typeof argsObj?.['old_text'] === 'string' ? argsObj['old_text'] : null
      const newText =
        typeof argsObj?.['new_text'] === 'string'
          ? argsObj['new_text']
          : typeof argsObj?.['content'] === 'string'
            ? argsObj['content']
            : output
      return <DiffBlock diffs={[{ path: filePath, oldText, newText }]} labels={labels.diff} />
    }
    if (entry.finished && entry.ok && entry.toolName === 'search_text') {
      const rawLines = output.split(/\r?\n/u).filter((l) => l.trim().length > 0)
      return <SearchBlock kind="paths" paths={rawLines} total={rawLines.length} truncated={false} labels={labels.search} />
    }
    const parsedOut = tryParseJson(output)
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {argsObj !== undefined && <JsonTree data={argsObj} label="arguments" labels={labels.jsonTree} />}
        {parsedOut !== undefined ? (
          <JsonTree data={parsedOut} label="output" labels={labels.jsonTree} />
        ) : (
          <pre
            style={{
              margin: 0,
              padding: 10,
              borderRadius: 8,
              background: 'var(--dsw-alias-markdown-code-block)',
              fontFamily: 'var(--ds-font-family-code)',
              fontSize: 12,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {entry.error ? `${output}\n${entry.error}` : output || (zh ? '（无输出）' : '(no output)')}
          </pre>
        )}
      </div>
    )
  }, [entry, argsObj, output, workspaceDir, labels, zh])

  return (
    <DisclosureRow
      icon={entry.toolName === 'search_text' ? <IconSearchOutlineRegular size={15} /> : <IconApiOutlineRegular size={15} />}
      title={summary}
      open={open}
      expandable
      running={!entry.finished}
      onToggle={() => setOpen((o) => !o)}
      keepContentWhenOpen
      collapsedContent={
        entry.finished ? (
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
            {entry.receipt?.status === 'denied'
              ? (zh ? '策略拒绝' : 'Denied by policy')
              : entry.receipt?.status === 'cancelled'
                ? (zh ? '已取消' : 'Cancelled')
                : entry.ok ? (zh ? '完成' : 'OK') : zh ? '失败' : 'Failed'}
            {entry.durationMs !== undefined ? ` · ${String(entry.durationMs)}ms` : ''}
          </span>
        ) : undefined
      }
    >
      <div style={{ paddingTop: 6 }}>{renderedBody}</div>
      {entry.receipt?.errorCode && (
        <span>{[entry.receipt.errorCode, entry.receipt.policyId, entry.receipt.ruleId].filter(Boolean).join(' · ')}</span>
      )}
    </DisclosureRow>
  )
}

// Run logs carry the redaction envelope; older senders may emit the payload directly.
function conversationEvent(event: TicketRunEvent): TicketRunEvent {
  const { redacted, value } = event.payload
  const payload = typeof redacted === 'boolean' && value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : event.payload
  return {
    ...event,
    payload: {
      ...payload,
      toolCallId: payload['toolCallId'] ?? payload['callId'],
      arguments: payload['arguments'] ?? payload['argsPreview'],
    },
  }
}

function mergeRunEvents(previous: readonly TicketRunEvent[], next: readonly TicketRunEvent[]): readonly TicketRunEvent[] {
  const last = previous.at(-1)
  const first = next[0]
  if (first === undefined) return previous
  if (last === undefined || last.seq < first.seq) return previous.concat(next)
  const bySequence = new Map(previous.map(event => [event.seq, event]))
  for (const event of next) bySequence.set(event.seq, event)
  return [...bySequence.values()].sort((left, right) => left.seq - right.seq)
}

export function ConversationView({
  client,
  ticketId,
  locale,
  onRunLogLoaded,
  onArtifactsLoaded,
  onTicketMutated,
  onOpenDiffTab,
}: ConversationViewProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const labels = getPrimitiveLabels(locale)

  const [detail, setDetail] = useState<TicketDetail | null>(null)
  const [runLog, setRunLog] = useState<TicketRunLog | null>(null)
  const [events, setEvents] = useState<readonly TicketRunEvent[]>([])
  const checkpointEvent = events.findLast(event => event.kind === 'workspace/checkpoint_ready')
  const checkpointSession = checkpointEvent?.payload['sessionId']
  const checkpoints = useCheckpoints(client.wave2, typeof checkpointSession === 'string' ? checkpointSession : undefined, checkpointEvent?.seq ?? -1)
  const checkpointByRow = useMemo(() => checkpointAnchors(events, checkpoints), [events, checkpoints])
  const [replyText, setReplyText] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dropModalOpen, setDropModalOpen] = useState(false)
  const [dropAck, setDropAck] = useState(false)
  const [reasoningOpenMap, setReasoningOpenMap] = useState<Readonly<Record<string, boolean>>>({})
  const bottomRef = useRef<HTMLDivElement>(null)

  const refreshSnapshot = useRef<(() => Promise<void>) | null>(null)

  useEffect(() => {
    const detailPath = `/api/v1/tickets/${encodeURIComponent(ticketId)}`
    const pageSize = 200
    let active = true
    let afterSeq = 0
    let persisted: readonly TicketRunEvent[] = []
    let inFlight: Promise<void> | undefined

    async function loadRunLog(): Promise<void> {
      let latest: TicketRunLog | null = null
      // Bound each refresh; a long history continues from this cursor on the next poll.
      for (let page = 0; page < 5 && active; page++) {
        const cursor = afterSeq === 0 ? '' : `&afterSeq=${afterSeq}`
        const log = await client.get<TicketRunLog>(`${detailPath}/run-log?limit=${pageSize}${cursor}`).catch(() => null)
        if (!active) return
        if (log === null) break
        latest = log
        if (log.events.length > 0) {
          // Only persisted pages advance this cursor. A live event may jump ahead of it.
          afterSeq = log.events.at(-1)!.seq
          persisted = persisted.concat(log.events)
          const batch = log.events.map(conversationEvent)
          setEvents(previous => mergeRunEvents(previous, batch))
        }
        if (log.events.length < pageSize) break
      }
      if (latest !== null) {
        setRunLog(latest)
        onRunLogLoaded?.({ ...latest, events: persisted })
      }
    }

    async function loadSnapshot(): Promise<void> {
      try {
        const d = await client.get<TicketDetail>(detailPath)
        if (!active) return
        setDetail(d)
        onArtifactsLoaded?.(d.artifacts ?? [])
      } catch (error) {
        if (active) setActionError(error instanceof Error ? error.message : String(error))
      }
    }

    const refresh = (): Promise<void> => {
      inFlight ??= Promise.all([loadSnapshot(), loadRunLog()]).then(() => undefined).finally(() => { inFlight = undefined })
      return inFlight
    }
    refreshSnapshot.current = refresh
    setDetail(null)
    setRunLog(null)
    setEvents([])
    setActionError(null)
    void refresh()

    const unsubscribe = client.subscribeTicketEvents(ticketId, (evt) => {
      if (!active) return
      const event = conversationEvent(evt)
      setEvents(previous => previous.some(item => item.seq === evt.seq) ? previous : mergeRunEvents(previous, [event]))
      if (evt.kind === 'run-finished' || evt.kind === 'run-cancelled' || evt.kind === 'run-failed') {
        void refresh()
        onTicketMutated?.()
      }
    })
    const timer = setInterval(() => { void refresh() }, 3500)
    return () => {
      active = false
      refreshSnapshot.current = null
      unsubscribe()
      clearInterval(timer)
    }
  }, [client, ticketId, onRunLogLoaded, onArtifactsLoaded, onTicketMutated])

  const { timeline, contextUsage } = useMemo(() => {
    const items: TimelineItem[] = []
    const toolMap = new Map<string, number>()
    let latestUsage: { used: number; window: number } | null = null

    for (const ev of events) {
      if (ev.kind === 'context-usage') {
        const used = typeof ev.payload['estimatedPromptTokens'] === 'number' ? ev.payload['estimatedPromptTokens'] : 0
        const win = typeof ev.payload['contextWindow'] === 'number' ? ev.payload['contextWindow'] : 0
        if (win > 0) latestUsage = { used, window: win }
      } else if (ev.kind === 'reasoning-delta') {
        const chunk = typeof ev.payload['text'] === 'string' ? ev.payload['text'] : ''
        const prev = items[items.length - 1]
        if (prev?.kind === 'reasoning' && prev.step === ev.step) {
          items[items.length - 1] = { ...prev, text: prev.text + chunk }
        } else {
          items.push({ kind: 'reasoning', key: `r-${String(ev.seq)}`, step: ev.step, text: chunk, streaming: true })
        }
      } else if (ev.kind === 'text-delta') {
        const chunk = typeof ev.payload['text'] === 'string' ? ev.payload['text'] : ''
        const prev = items[items.length - 1]
        if (prev?.kind === 'reasoning') {
          items[items.length - 1] = { ...prev, streaming: false }
        }
        const currLast = items[items.length - 1]
        if (currLast?.kind === 'assistant' && currLast.step === ev.step) {
          items[items.length - 1] = { ...currLast, text: currLast.text + chunk }
        } else {
          items.push({ kind: 'assistant', key: `a-${String(ev.seq)}`, step: ev.step, text: chunk, streaming: true })
        }
      } else if (ev.kind === 'tool-start') {
        const toolCallId = typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : `tool-${String(ev.seq)}`
        const toolName = typeof ev.payload['toolName'] === 'string' ? ev.payload['toolName'] : 'tool'
        const args = typeof ev.payload['arguments'] === 'string' ? ev.payload['arguments'] : ''
        toolMap.set(toolCallId, items.length)
        items.push({
          kind: 'tool',
          key: `t-${toolCallId}-${String(ev.seq)}`,
          toolCallId,
          toolName,
          argumentsText: args,
          streamOutput: '',
          finished: false,
          ok: true,
          outputPreview: '',
        })
      } else if (ev.kind === 'tool-output') {
        const idx = toolMap.get(typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : '')
        const cur = idx !== undefined ? items[idx] : undefined
        if (cur?.kind === 'tool' && idx !== undefined) {
          const chunk = typeof ev.payload['text'] === 'string' ? ev.payload['text'] : ''
          items[idx] = { ...cur, streamOutput: cur.streamOutput + chunk }
        }
      } else if (ev.kind === 'tool-end') {
        const idx = toolMap.get(typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : '')
        const cur = idx !== undefined ? items[idx] : undefined
        if (cur?.kind === 'tool' && idx !== undefined) {
          items[idx] = {
            ...cur,
            finished: true,
            ok: ev.payload['ok'] !== false,
            durationMs: typeof ev.payload['durationMs'] === 'number' ? ev.payload['durationMs'] : undefined,
            outputPreview: typeof ev.payload['outputPreview'] === 'string' ? ev.payload['outputPreview'] : cur.streamOutput,
            error: typeof ev.payload['error'] === 'string' ? ev.payload['error'] : undefined,
            receipt: ev.payload['receipt'] as ToolReceipt | undefined,
          }
        }
      } else if (ev.kind === 'compaction') {
        items.push({
          kind: 'compaction',
          key: `cmp-${String(ev.seq)}`,
          initialTokens: typeof ev.payload['initialTokens'] === 'number' ? ev.payload['initialTokens'] : 0,
          finalTokens: typeof ev.payload['finalTokens'] === 'number' ? ev.payload['finalTokens'] : 0,
        })
      } else if (ev.kind === 'steer-received') {
        items.push({
          kind: 'steer',
          key: `st-${String(ev.seq)}`,
          text: typeof ev.payload['text'] === 'string' ? ev.payload['text'] : '',
        })
      } else if (ev.kind === 'run-finished' || ev.kind === 'run-cancelled' || ev.kind === 'run-failed') {
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i]!
          if ((it.kind === 'assistant' || it.kind === 'reasoning') && it.streaming) {
            items[i] = { ...it, streaming: false }
          }
        }
        const summary =
          typeof ev.payload['summary'] === 'string'
            ? ev.payload['summary']
            : typeof ev.payload['error'] === 'string'
              ? ev.payload['error']
              : typeof ev.payload['reason'] === 'string'
                ? ev.payload['reason']
                : ''
        if (summary.length > 0 && ev.kind !== 'run-finished') {
          items.push({ kind: 'terminal-state', key: `end-${String(ev.seq)}`, summary })
        }
      }
    }
    return { timeline: items, contextUsage: latestUsage }
  }, [events])

  const gitDiffHunks = useMemo(() => (runLog?.git?.diff ? parseGitDiffToHunks(runLog.git.diff) : []), [runLog?.git?.diff])

  const sendReplyOrSteer = async (): Promise<void> => {
    const text = replyText.trim()
    if (text.length === 0 || busy || detail === null) return
    setBusy(true)
    setActionError(null)
    try {
      const answering = detail.stage.stage === 'person' && detail.stage.action === 'answer'
      if (answering) {
        await client.request('POST', `/api/v1/tickets/${encodeURIComponent(ticketId)}/decide`, { action: 'answer', text })
      } else {
        await client.request('POST', `/api/v1/tickets/${encodeURIComponent(ticketId)}/input`, { text })
      }
      setReplyText('')
      await refreshSnapshot.current?.()
      onTicketMutated?.()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const performDecide = async (action: 'accept' | 'rework' | 'drop'): Promise<void> => {
    if (busy || detail?.ticketId !== ticketId || (action === 'accept' && detail.acceptanceEligible !== true)) return
    setBusy(true)
    setActionError(null)
    try {
      await client.request(
        'POST',
        `/api/v1/tickets/${encodeURIComponent(ticketId)}/decide`,
        { action },
        { 'if-match': String(detail.revision) },
      )
      setDropModalOpen(false)
      setDropAck(false)
      await refreshSnapshot.current?.()
      onTicketMutated?.()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleStop = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setActionError(null)
    try {
      await client.post(`/api/v1/tickets/${encodeURIComponent(ticketId)}/stop`, {
        reason: zh ? '用户在工作台手动停止' : 'Stopped by user from workbench',
      })
      await refreshSnapshot.current?.()
      onTicketMutated?.()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const isRunning = detail?.stage.stage === 'working'
  const isEnded = detail?.stage.stage === 'ended'
  const canAccept = detail?.ticketId === ticketId && detail.acceptanceEligible === true
  const checks = detail?.ticketId === ticketId ? detail.verification?.checks ?? [] : []
  const isWaitingPerson = detail?.stage.stage === 'person'
  const workspaceDir = runLog?.config?.workspaceDir ?? ''

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div
        style={{
          padding: '8px 24px',
          borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          background: 'var(--dsw-alias-bg-base)',
          fontSize: 12.5,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <StateDot state={isRunning ? 'active' : isWaitingPerson ? 'waiting' : isEnded ? 'done' : 'idle'} />
          <span style={{ fontWeight: 500 }}>
            {isRunning
              ? detail?.stage.action === 'queued'
                ? zh ? '排队中' : 'Queued'
                : zh ? '执行中' : 'Running'
              : isWaitingPerson
                ? zh ? '等待确认 / 回复' : 'Needs your attention'
                : isEnded
                  ? zh ? '已结束' : 'Ended'
                  : zh ? '就绪' : 'Idle'}
          </span>
          {runLog?.config !== undefined && (
            <>
              <Tag tone="neutral">{`${runLog.config.provider} · ${runLog.config.modelId}`}</Tag>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--dsw-alias-label-tertiary)' }}>
                <IconFolderOpenRegular size={13} />
                {runLog.config.workspaceDir}
              </span>
            </>
          )}
          {contextUsage !== null && (
            <Tag tone="info">
              {`Ctx ${Math.round((contextUsage.used / contextUsage.window) * 100)}% (${contextUsage.used.toLocaleString()} / ${contextUsage.window.toLocaleString()})`}
            </Tag>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {gitDiffHunks.length > 0 && onOpenDiffTab !== undefined && (
            <Button variant="ghost" size="sm" onClick={onOpenDiffTab}>
              {zh ? `查看变更 (${String(gitDiffHunks.length)})` : `Diff (${String(gitDiffHunks.length)})`}
            </Button>
          )}
          {!isEnded && (
            <>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || !canAccept}
                aria-describedby={!canAccept ? 'tzs-delivery-status' : undefined}
                onClick={() => void performDecide('accept')}
              >
                <IconCheckCircleOutlineRegular size={14} />
                <span style={{ marginLeft: 4 }}>{zh ? '验收通过' : 'Accept'}</span>
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void performDecide('rework')}>
                {zh ? '退回重做' : 'Rework'}
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setDropModalOpen(true)}>
                {zh ? '放弃' : 'Drop'}
              </Button>
            </>
          )}
          {isRunning && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleStop()}>
              <IconStopFillRegular size={13} />
              <span style={{ marginLeft: 4 }}>{zh ? '停止' : 'Stop'}</span>
            </Button>
          )}
        </div>
      </div>

      <div className="tzs-conv-stream">
        <div className="tzs-conv-inner">
          {detail?.ticketId === ticketId && ((!isEnded && !canAccept) || checks.length > 0) && (
            <div id="tzs-delivery-status" role="status">
              {!isEnded && !canAccept && (zh ? '交付尚未达到验收条件。' : 'Delivery is not ready for acceptance.')}
              {checks.map(check => (
                <div key={check.path}>
                  {check.path} · {check.status === 'passed' ? (zh ? '验证通过' : 'Verified') : check.errorCode}
                </div>
              ))}
            </div>
          )}
          {detail !== null && (
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <UserMessageBubble>{detail.title}</UserMessageBubble>
            </div>
          )}

          {timeline.length === 0 && (
            <div style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 13.5, padding: '12px 0' }}>
              {isRunning
                ? zh ? 'Tzs 正在分析工作区并规划执行步骤...' : 'Tzs is analyzing the workspace and planning...'
                : zh ? '暂无执行事件日志。' : 'No execution events recorded yet.'}
            </div>
          )}

          {timeline.map((item) => {
            if (item.kind === 'reasoning') {
              const isOpen = reasoningOpenMap[item.key] ?? item.streaming
              return (
                <DisclosureRow
                  key={item.key}
                  icon={<IconThinkOutlineRegular size={15} />}
                  title={item.streaming ? (zh ? '深度思考中...' : 'Thinking...') : zh ? '思考过程' : 'Reasoning'}
                  open={isOpen}
                  expandable
                  running={item.streaming}
                  onToggle={() => setReasoningOpenMap((prev) => ({ ...prev, [item.key]: !isOpen }))}
                >
                  <div
                    style={{
                      padding: '8px 12px',
                      fontSize: 13,
                      lineHeight: 1.6,
                      color: 'var(--dsw-alias-label-secondary)',
                      borderLeft: '2px solid var(--dsw-alias-border-l3)',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {item.text}
                  </div>
                </DisclosureRow>
              )
            }
            if (item.kind === 'assistant') {
              const checkpoint = checkpointByRow.get(item.key)
              return (
                <div key={item.key} style={{ padding: '2px 0' }}>
                  {checkpoint && <CheckpointControls key={checkpoint.checkpointId} api={client.wave2} checkpoint={checkpoint} zh={zh} />}
                  <ViewportMessage text={item.text} streaming={item.streaming} labels={labels.markdown} />
                </div>
              )
            }
            if (item.kind === 'tool') {
              return <ToolEventCard key={item.key} entry={item} workspaceDir={workspaceDir} locale={locale} />
            }
            if (item.kind === 'compaction') {
              return (
                <div
                  key={item.key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 12px',
                    borderRadius: 10,
                    background: 'var(--dsw-alias-bg-layer-2)',
                    fontSize: 12.5,
                    color: 'var(--dsw-alias-label-secondary)',
                  }}
                >
                  <IconCompactOutlineRegular size={14} />
                  <span>
                    {zh
                      ? `ContextForge 自动压缩上下文 (${item.initialTokens.toLocaleString()} → ${item.finalTokens.toLocaleString()} tokens)`
                      : `ContextForge compacted context (${item.initialTokens.toLocaleString()} → ${item.finalTokens.toLocaleString()} tokens)`}
                  </span>
                </div>
              )
            }
            if (item.kind === 'steer') {
              return (
                <div key={item.key} style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <UserMessageBubble>{item.text}</UserMessageBubble>
                </div>
              )
            }
            return (
              <div
                key={item.key}
                style={{
                  padding: '8px 12px',
                  borderRadius: 10,
                  background: 'var(--dsw-alias-interactive-bg-hover-danger)',
                  color: 'var(--dsw-alias-state-error-primary)',
                  fontSize: 13,
                }}
              >
                {item.summary}
              </div>
            )
          })}

          {gitDiffHunks.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--dsw-alias-label-secondary)', marginBottom: 6 }}>
                {zh ? '工作区代码变更' : 'Workspace Diff'}
              </div>
              <DiffBlock diffs={gitDiffHunks} labels={labels.diff} />
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      <div className="tzs-conv-composer-dock">
        <div className="tzs-composer-card" style={{ maxWidth: 820 }}>
          {actionError !== null && (
            <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-error-primary)' }}>{actionError}</div>
          )}
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10 }}>
            <textarea
              className="tzs-composer-textarea"
              style={{ minHeight: 36 }}
              rows={2}
              disabled={busy || isEnded}
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault()
                  void sendReplyOrSteer()
                }
              }}
              placeholder={
                isEnded
                  ? zh ? '此任务已结束，请新建任务继续。' : 'Ticket has ended. Start a new task.'
                  : detail?.stage.stage === 'person' && detail.stage.action === 'answer'
                    ? zh ? '输入回答内容以继续执行...' : 'Type your answer to resume...'
                    : zh ? '发送追加指令或运行中引导 (Ctrl+Enter)...' : 'Send follow-up or live steer (Ctrl+Enter)...'
              }
            />
            <button
              type="button"
              className="tzs-send-btn"
              disabled={busy || isEnded || replyText.trim().length === 0}
              onClick={() => void sendReplyOrSteer()}
              title={zh ? '发送' : 'Send'}
            >
              <IconSendOutlineRegular size={15} />
            </button>
          </div>
        </div>
      </div>

      <RiskConfirmation
        open={dropModalOpen}
        title={zh ? '确认放弃当前任务？' : 'Drop this ticket?'}
        description={
          zh
            ? '放弃后将终止本次工单流转并标记为已放弃，工作区已落盘文件不会被删除。'
            : 'Dropping ends this ticket permanently. Files already written inside the workspace remain on disk.'
        }
        acknowledgeLabel={zh ? '我确认不再继续推进此任务' : 'I confirm dropping this ticket'}
        cancelLabel={zh ? '取消' : 'Cancel'}
        closeLabel={zh ? '关闭' : 'Close'}
        confirmLabel={zh ? '确认放弃' : 'Confirm Drop'}
        acknowledged={dropAck}
        disabled={busy}
        onAcknowledgedChange={setDropAck}
        onCancel={() => {
          setDropModalOpen(false)
          setDropAck(false)
        }}
        onConfirm={() => void performDecide('drop')}
      />
    </div>
  )
}
