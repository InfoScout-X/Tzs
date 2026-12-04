/**
 * Full DSH-grade Direct Chat Interactive View (`DirectChatView`) wired to
 * `@tzs/desktop-host`'s `/api/v1/sessions/*` and `/api/v1/attachments/*` HTTP + SSE routes.
 *
 * Strictly uses `--dsw-*` tokens and `@tzs/client-ui-primitives`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  DiffBlock,
  DisclosureRow,
  FileTypeIcon,
  IconApiOutlineRegular,
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconCompactOutlineRegular,
  IconEditOutlineRegular,
  IconFolderOpenRegular,
  IconGlobeOutlineRegular,
  IconPaperclipOutlineRegular,
  IconSearchOutlineRegular,
  IconSendOutlineRegular,
  IconShieldOutlineRegular,
  IconStopFillRegular,
  IconThinkOutlineRegular,
  IconTrashOutlineRegular,
  ImageLightbox,
  InlineEditor,
  JsonTree,
  MarkdownText,
  PermissionIconAutoReviewRegular,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteRegular,
  ReadBlock,
  SearchBlock,
  StateDot,
  Tag,
  TerminalBlock,
  UserMessageBubble,
  languageForPath,
  type StateDotState,
  type TagTone,
} from '@tzs/client-ui-primitives'
import type {
  AttachmentDescriptor,
  DirectMessageDelivery,
  DirectSessionDetail,
  DirectSessionSummary,
  DirectTurnState,
  LlmCatalogModel,
  PendingApprovalView,
  PendingQuestionView,
  PermissionPreset,
  TzsHostClient,
  WorkspaceFileEntry,
} from '../api/host-client.ts'
import { CheckpointControls, checkpointAnchors, useCheckpoints } from './CheckpointControls.tsx'
import { ChatFailureBanner } from './ChatFailureBanner.tsx'
import { PagedHistory, ViewportMessage } from './ViewportHistory.tsx'
import { chatFailure, type ChatFailure, type ModelRoute } from '../api/wave2.ts'
import type { Locale } from '../shell/AppShell.tsx'
import type { WorkbenchTabKind } from './RightWorkbench.tsx'
import { getPrimitiveLabels } from '../components/primitive-labels.ts'

export interface SlashCommandOption {
  readonly command: string
  readonly template: string
  readonly labelZh: string
  readonly labelEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
}

export const DIRECT_CHAT_SLASH_COMMANDS: readonly SlashCommandOption[] = [
  {
    command: '/help',
    template: '/help',
    labelZh: '帮助',
    labelEn: 'Help',
    descriptionZh: '查看所有 Direct Chat 斜杠命令说明',
    descriptionEn: 'Show available Direct Chat slash commands',
  },
  {
    command: '/clear',
    template: '/clear',
    labelZh: '清空对话',
    labelEn: 'Clear',
    descriptionZh: '清空当前会话时间线并重置消息计数',
    descriptionEn: 'Clear visible timeline and reset message count',
  },
  {
    command: '/compact',
    template: '/compact',
    labelZh: '压缩上下文',
    labelEn: 'Compact',
    descriptionZh: '立即压缩当前上下文窗口释放空间',
    descriptionEn: 'Compact context window immediately',
  },
  {
    command: '/model',
    template: '/model ',
    labelZh: '切换模型',
    labelEn: 'Switch Model',
    descriptionZh: '按 <provider::modelId> 切换当前会话模型',
    descriptionEn: 'Switch session model via <provider::modelId>',
  },
  {
    command: '/permission',
    template: '/permission ',
    labelZh: '切换权限',
    labelEn: 'Permission Preset',
    descriptionZh: '设置 read-only / workspace-write / auto-review / full-access',
    descriptionEn: 'Set read-only / workspace-write / auto-review / full-access',
  },
  {
    command: '/plan',
    template: '/plan ',
    labelZh: '结构化规划',
    labelEn: 'Plan Mode',
    descriptionZh: '发起分步骤规划与方案设计回合',
    descriptionEn: 'Start structured planning turn',
  },
  {
    command: '/goal',
    template: '/goal ',
    labelZh: '多步目标',
    labelEn: 'Multi-step Goal',
    descriptionZh: '发起多步骤目标自主执行回合',
    descriptionEn: 'Start multi-step autonomous goal turn',
  },
]

export interface PermissionPresetOption {
  readonly value: PermissionPreset
  readonly labelZh: string
  readonly labelEn: string
  readonly descriptionZh: string
  readonly descriptionEn: string
}

export const PERMISSION_PRESET_OPTIONS: readonly PermissionPresetOption[] = [
  {
    value: 'read-only',
    labelZh: '只读模式',
    labelEn: 'Read Only',
    descriptionZh: '仅允许读取与检索，禁止写入文件或执行命令',
    descriptionEn: 'Read & search only; file edits and shell commands blocked',
  },
  {
    value: 'workspace-write',
    labelZh: '工作区可写',
    labelEn: 'Workspace Write',
    descriptionZh: '允许工作区内修改文件，执行 Shell 命令需审批确认',
    descriptionEn: 'Workspace edits allowed; shell commands require approval',
  },
  {
    value: 'auto-review',
    labelZh: '变更逐项审批',
    labelEn: 'Auto Review',
    descriptionZh: '所有文件写入与 Shell 命令均弹出交互审批卡',
    descriptionEn: 'Every file edit and shell command asks for confirmation',
  },
  {
    value: 'full-access',
    labelZh: '完全权限',
    labelEn: 'Full Access',
    descriptionZh: '自动执行所有工作区读写与 Shell 工具',
    descriptionEn: 'Allow all workspace tools and shell commands automatically',
  },
]

export const REASONING_EFFORT_OPTIONS: readonly {
  readonly value: string
  readonly labelZh: string
  readonly labelEn: string
}[] = [
  { value: 'off', labelZh: '默认思考', labelEn: 'Default Effort' },
  { value: 'low', labelZh: '低强度', labelEn: 'Low' },
  { value: 'medium', labelZh: '中强度', labelEn: 'Medium' },
  { value: 'high', labelZh: '高强度', labelEn: 'High' },
]

export interface ComposerTrigger {
  readonly kind: 'slash' | 'mention'
  readonly query: string
  readonly start: number
  readonly end: number
}

/**
 * Detect active `/` slash command or `@` file/session mention trigger at the caret position.
 * Ignores mid-word `@` (such as email addresses) and mid-URL `/`.
 */
export function detectComposerTrigger(
  draft: string,
  caretIndex: number = draft.length,
): ComposerTrigger | null {
  const safeCaret = Math.max(0, Math.min(draft.length, caretIndex))
  const before = draft.slice(0, safeCaret)

  const slashMatch = /^(\s*)(\/[^\s]*)$/u.exec(before)
  if (slashMatch !== null) {
    const leadingLen = slashMatch[1]?.length ?? 0
    const token = slashMatch[2] ?? ''
    return {
      kind: 'slash',
      query: token.slice(1).toLowerCase(),
      start: leadingLen,
      end: safeCaret,
    }
  }

  const mentionMatch = /(^|\s)(@[^\s]*)$/u.exec(before)
  if (mentionMatch !== null) {
    const spaceLen = mentionMatch[1]?.length ?? 0
    const token = mentionMatch[2] ?? ''
    return {
      kind: 'mention',
      query: token.slice(1).toLowerCase(),
      start: mentionMatch.index + spaceLen,
      end: safeCaret,
    }
  }

  return null
}

export interface DirectChatViewProps {
  readonly client: TzsHostClient
  readonly sessionId: string
  readonly locale: Locale
  readonly models: readonly LlmCatalogModel[]
  readonly sessions: readonly DirectSessionSummary[]
  readonly initialDetail?: DirectSessionDetail | undefined
  readonly onSessionMutated?: () => void
  readonly onSessionDeleted?: (sessionId: string) => void
  readonly onOpenWorkbenchTab?: (tab: WorkbenchTabKind) => void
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
  readonly outputPreview: string
  readonly error?: string | undefined
}

type ChatTimelineItem =
  | {
      readonly kind: 'user'
      readonly key: string
      readonly text: string
      readonly attachments: readonly AttachmentDescriptor[]
      readonly fileReferences: readonly string[]
    }
  | { readonly kind: 'reasoning'; readonly key: string; readonly step: number; readonly text: string; readonly streaming: boolean }
  | { readonly kind: 'assistant'; readonly key: string; readonly step: number; readonly text: string; readonly streaming: boolean }
  | GroupedToolEntry
  | { readonly kind: 'compaction'; readonly key: string; readonly initialTokens: number; readonly finalTokens: number }
  | { readonly kind: 'system'; readonly key: string; readonly command: string; readonly text: string }
  | { readonly kind: 'steer'; readonly key: string; readonly text: string }
  | { readonly kind: 'followup'; readonly key: string; readonly text: string }
  | { readonly kind: 'error'; readonly key: string; readonly text: string; readonly failure: ChatFailure }
  | { readonly kind: 'cancelled'; readonly key: string; readonly text: string }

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

export function turnStateToDot(state: DirectTurnState): StateDotState {
  switch (state) {
    case 'awaiting_approval':
    case 'awaiting_user_question':
      return 'warning'
    case 'error':
      return 'error'
    case 'idle':
      return 'idle'
    case 'cancelled':
      return 'done'
    default:
      return 'ongoing'
  }
}

function turnStateLabel(state: DirectTurnState, zh: boolean): string {
  switch (state) {
    case 'idle':
      return zh ? '就绪' : 'Idle'
    case 'preparing_context':
      return zh ? '准备上下文' : 'Preparing Context'
    case 'streaming_llm':
      return zh ? '生成响应中' : 'Streaming'
    case 'awaiting_approval':
      return zh ? '等待授权审批' : 'Awaiting Approval'
    case 'awaiting_user_question':
      return zh ? '等待回答问题' : 'Awaiting Answer'
    case 'executing_tools':
      return zh ? '执行工具中' : 'Running Tools'
    case 'running_subagents':
      return zh ? '子智能体运行中' : 'Subagents Running'
    case 'compacting':
      return zh ? '上下文压缩中' : 'Compacting'
    case 'cancelled':
      return zh ? '已取消' : 'Cancelled'
    case 'error':
      return zh ? '执行错误' : 'Error'
  }
}

function turnStateTagTone(state: DirectTurnState): TagTone {
  switch (state) {
    case 'awaiting_approval':
    case 'awaiting_user_question':
      return 'warning'
    case 'error':
      return 'danger'
    case 'idle':
    case 'cancelled':
      return 'neutral'
    default:
      return 'info'
  }
}

function renderPermissionIcon(preset: PermissionPreset, size = 14): React.ReactElement {
  switch (preset) {
    case 'read-only':
      return <PermissionIconReadOnlyRegular size={size} />
    case 'workspace-write':
      return <PermissionIconWorkspaceWriteRegular size={size} />
    case 'auto-review':
      return <PermissionIconAutoReviewRegular size={size} />
    case 'full-access':
      return <PermissionIconFullAccessRegular size={size} />
  }
}

function isTurnBusy(state: DirectTurnState | undefined): boolean {
  return state !== undefined && state !== 'idle' && state !== 'cancelled' && state !== 'error'
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const commaIdx = result.indexOf(',')
      resolvePromise(commaIdx >= 0 ? result.slice(commaIdx + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsDataURL(file)
  })
}

function ToolCallCard({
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
    if (entry.toolName === 'ask_user') {
      return zh ? '向用户提问 (ask_user)' : 'Ask User (ask_user)'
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
          {...(entry.finished ? { exitCode: entry.ok ? 0 : 1 } : {})}
          labels={labels.terminal}
        />
      )
    }
    if (entry.toolName === 'read_file' && typeof argsObj?.['path'] === 'string') {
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
    if ((entry.toolName === 'edit_file' || entry.toolName === 'write_file') && typeof argsObj?.['path'] === 'string') {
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
    if (entry.toolName === 'search_text') {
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
      collapsedContent={
        entry.finished ? (
          <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
            {entry.ok ? (zh ? '完成' : 'OK') : zh ? '失败' : 'Failed'}
            {entry.durationMs !== undefined ? ` · ${String(entry.durationMs)}ms` : ''}
          </span>
        ) : undefined
      }
    >
      <div style={{ paddingTop: 6 }}>{renderedBody}</div>
    </DisclosureRow>
  )
}

function ApprovalRequestCard({
  approval,
  locale,
  busy,
  onDecide,
}: {
  readonly approval: PendingApprovalView
  readonly locale: Locale
  readonly busy: boolean
  readonly onDecide: (approvalId: string, outcome: 'approve-once' | 'approve-session' | 'deny') => void
}): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const labels = getPrimitiveLabels(locale)
  return (
    <div className="tzs-approval-card" role="region" aria-label={zh ? '权限审批请求' : 'Command approval request'}>
      <div className="tzs-card-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <IconShieldOutlineRegular size={16} />
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>
            {zh ? '等待授权审批' : 'Approval Required'} · {approval.toolName}
          </span>
        </div>
        <Tag tone={approval.riskLevel === 'high' ? 'danger' : approval.riskLevel === 'medium' ? 'warning' : 'neutral'}>
          {approval.riskLevel.toUpperCase()}
        </Tag>
      </div>
      <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-primary)' }}>{approval.summary}</div>
      <JsonTree data={approval.arguments} label="arguments" labels={labels.jsonTree} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => onDecide(approval.approvalId, 'deny')}>
          <IconCloseOutlineRegular size={13} />
          <span style={{ marginLeft: 4 }}>{zh ? '拒绝执行' : 'Deny'}</span>
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => onDecide(approval.approvalId, 'approve-session')}>
          <span style={{ marginLeft: 2 }}>{zh ? '本会话始终允许' : 'Approve Session'}</span>
        </Button>
        <Button variant="primary" size="sm" disabled={busy} onClick={() => onDecide(approval.approvalId, 'approve-once')}>
          <IconCheckOutlineRegular size={13} />
          <span style={{ marginLeft: 4 }}>{zh ? '允许一次' : 'Approve Once'}</span>
        </Button>
      </div>
    </div>
  )
}

function QuestionPromptCard({
  question,
  locale,
  busy,
  onSubmit,
}: {
  readonly question: PendingQuestionView
  readonly locale: Locale
  readonly busy: boolean
  readonly onSubmit: (questionId: string, selectedOptionIds: readonly string[], text: string) => void
}): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])
  const [freeText, setFreeText] = useState('')

  const toggleOption = (id: string): void => {
    setSelectedIds((prev) => {
      if (question.multiSelect) {
        return prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
      }
      return prev.includes(id) ? [] : [id]
    })
  }

  const canSubmit = selectedIds.length > 0 || freeText.trim().length > 0

  return (
    <div className="tzs-question-card" role="region" aria-label={zh ? '结构化提问' : 'Agent question'}>
      <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--dsw-alias-label-primary)' }}>
        {question.prompt}
      </div>
      {question.options.length > 0 && (
        <div className="tzs-question-options">
          {question.options.map((opt) => {
            const active = selectedIds.includes(opt.id)
            return (
              <button
                key={opt.id}
                type="button"
                className="tzs-question-option-btn"
                data-selected={active ? 'true' : undefined}
                disabled={busy}
                onClick={() => toggleOption(opt.id)}
              >
                <div style={{ fontWeight: 500, fontSize: 13 }}>{opt.label}</div>
                {opt.description && (
                  <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', marginTop: 2 }}>
                    {opt.description}
                  </div>
                )}
              </button>
            )
          })}
        </div>
      )}
      {question.allowFreeText && (
        <input
          type="text"
          className="tzs-question-input"
          value={freeText}
          onChange={(e) => setFreeText(e.target.value)}
          disabled={busy}
          placeholder={zh ? '或输入自定义补充说明...' : 'Or type a custom response...'}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && canSubmit && !busy) {
              e.preventDefault()
              onSubmit(question.questionId, selectedIds, freeText)
            }
          }}
        />
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button
          variant="primary"
          size="sm"
          disabled={busy || !canSubmit}
          onClick={() => onSubmit(question.questionId, selectedIds, freeText)}
        >
          <IconSendOutlineRegular size={13} />
          <span style={{ marginLeft: 4 }}>{zh ? '提交回答' : 'Submit Answer'}</span>
        </Button>
      </div>
    </div>
  )
}

export function DirectChatView({
  client,
  sessionId,
  locale,
  models,
  sessions,
  initialDetail,
  onSessionMutated,
  onSessionDeleted,
  onOpenWorkbenchTab,
}: DirectChatViewProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const labels = getPrimitiveLabels(locale)

  const [detail, setDetail] = useState<DirectSessionDetail | null>(initialDetail ?? null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const checkpointRevision = detail?.events.findLast(event => event.kind === 'workspace/checkpoint_ready')?.seq ?? -1
  const checkpoints = useCheckpoints(client.wave2, sessionId, checkpointRevision)
  const checkpointByRow = useMemo(() => checkpointAnchors(detail?.events ?? [], checkpoints), [detail?.events, checkpoints])
  const attachedCheckpoints = new Set([...checkpointByRow.values()].map(item => item.checkpointId))
  const otherCheckpoints = checkpoints.filter(item => item.entries.length > 0 && !attachedCheckpoints.has(item.checkpointId))
  const [draft, setDraft] = useState('')
  const [caretIndex, setCaretIndex] = useState(0)
  const [deliveryMode, setDeliveryMode] = useState<DirectMessageDelivery>('steer')
  const [pendingAttachments, setPendingAttachments] = useState<readonly AttachmentDescriptor[]>([])
  const [uploading, setUploading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [reasoningOpenMap, setReasoningOpenMap] = useState<Readonly<Record<string, boolean>>>({})
  const [lightboxImage, setLightboxImage] = useState<{ readonly src: string; readonly alt: string } | null>(null)
  const [workspaceFiles, setWorkspaceFiles] = useState<readonly WorkspaceFileEntry[]>([])

  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const loadSession = useCallback(async () => {
    try {
      const next = await client.get<DirectSessionDetail>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`)
      setDetail(next)
      setErrorText(null)
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    }
  }, [client, sessionId])

  useEffect(() => {
    if (initialDetail !== undefined && initialDetail.sessionId === sessionId) {
      setDetail(initialDetail)
    } else {
      setDetail(null)
    }
    setPendingAttachments([])
    setEditingTitle(false)
    setErrorText(null)
    void loadSession()

    const unsub = client.subscribeSessionEvents(
      sessionId,
      (evt) => {
        setDetail((prev) => {
          if (prev === null) return prev
          const hasEvt = prev.events.some((e) => e.seq === evt.seq)
          const events = hasEvt ? prev.events : [...prev.events, evt]
          let turnState = prev.turnState
          let title = prev.title
          let pendingApprovals = prev.pendingApprovals
          let pendingQuestions = prev.pendingQuestions

          if (evt.kind === 'turn-state' && typeof evt.payload['turnState'] === 'string') {
            turnState = evt.payload['turnState'] as DirectTurnState
          } else if (evt.kind === 'title-updated' && typeof evt.payload['title'] === 'string') {
            title = evt.payload['title']
          } else if (evt.kind === 'approval-required' && evt.payload['approval'] !== undefined) {
            const apr = evt.payload['approval'] as PendingApprovalView
            if (!pendingApprovals.some((a) => a.approvalId === apr.approvalId)) {
              pendingApprovals = [...pendingApprovals, apr]
            }
          } else if (evt.kind === 'approval-resolved' && typeof evt.payload['approvalId'] === 'string') {
            pendingApprovals = pendingApprovals.filter((a) => a.approvalId !== evt.payload['approvalId'])
          } else if (evt.kind === 'question-required' && evt.payload['question'] !== undefined) {
            const q = evt.payload['question'] as PendingQuestionView
            if (!pendingQuestions.some((item) => item.questionId === q.questionId)) {
              pendingQuestions = [...pendingQuestions, q]
            }
          } else if (evt.kind === 'question-resolved' && typeof evt.payload['questionId'] === 'string') {
            pendingQuestions = pendingQuestions.filter((item) => item.questionId !== evt.payload['questionId'])
          }

          return {
            ...prev,
            title,
            turnState,
            events,
            pendingApprovals,
            pendingQuestions,
            pendingApprovalCount: pendingApprovals.length,
            pendingQuestionCount: pendingQuestions.length,
          }
        })

        if (
          evt.kind === 'turn-finished' ||
          evt.kind === 'turn-cancelled' ||
          evt.kind === 'turn-error' ||
          evt.kind === 'title-updated' ||
          evt.kind === 'workspace/checkpoint_ready'
        ) {
          void loadSession()
          onSessionMutated?.()
        }
      },
      () => {
        // SSE transient failure falls back to periodic refresh below.
      },
    )

    const timer = setInterval(() => {
      void loadSession()
    }, 5000)

    return () => {
      unsub()
      clearInterval(timer)
    }
  }, [client, sessionId, initialDetail, loadSession, onSessionMutated])

  // Load workspace entries when `@` mention completion is triggered.
  const composerTrigger = useMemo(
    () => detectComposerTrigger(draft, caretIndex),
    [draft, caretIndex],
  )

  useEffect(() => {
    if (composerTrigger?.kind !== 'mention' || !detail?.workspaceDir) return
    let active = true
    void client
      .get<{ readonly items?: readonly WorkspaceFileEntry[] }>(
        `/api/v1/workspaces/files?workspace=${encodeURIComponent(detail.workspaceDir)}&path=`,
      )
      .then((res) => {
        if (active) setWorkspaceFiles(res.items ?? [])
      })
      .catch(() => {
        if (active) setWorkspaceFiles([])
      })
    return () => {
      active = false
    }
  }, [composerTrigger?.kind, client, detail?.workspaceDir])

  const timeline = useMemo<readonly ChatTimelineItem[]>(() => {
    const items: ChatTimelineItem[] = []
    const toolMap = new Map<string, number>()

    for (const ev of detail?.events ?? []) {
      if (ev.kind === 'user-message') {
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i]!
          if ((it.kind === 'assistant' || it.kind === 'reasoning') && it.streaming) {
            items[i] = { ...it, streaming: false }
          }
        }
        items.push({
          kind: 'user',
          key: `u-${String(ev.seq)}`,
          text: typeof ev.payload['text'] === 'string' ? ev.payload['text'] : '',
          attachments: Array.isArray(ev.payload['attachments'])
            ? (ev.payload['attachments'] as readonly AttachmentDescriptor[])
            : [],
          fileReferences: Array.isArray(ev.payload['fileReferences'])
            ? (ev.payload['fileReferences'] as readonly string[])
            : [],
        })
      } else if (ev.kind === 'reasoning-delta') {
        const chunk = typeof ev.payload['text'] === 'string' ? ev.payload['text'] : ''
        const prev = items[items.length - 1]
        if (prev?.kind === 'reasoning' && prev.step === ev.step) {
          items[items.length - 1] = { ...prev, text: prev.text + chunk }
        } else {
          items.push({
            kind: 'reasoning',
            key: `r-${String(ev.seq)}`,
            step: ev.step,
            text: chunk,
            streaming: true,
          })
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
          items.push({
            kind: 'assistant',
            key: `a-${String(ev.seq)}`,
            step: ev.step,
            text: chunk,
            streaming: true,
          })
        }
      } else if (ev.kind === 'tool-start') {
        const toolCallId =
          typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : `tool-${String(ev.seq)}`
        const toolName = typeof ev.payload['toolName'] === 'string' ? ev.payload['toolName'] : 'tool'
        const argumentsText = typeof ev.payload['arguments'] === 'string' ? ev.payload['arguments'] : ''
        toolMap.set(toolCallId, items.length)
        items.push({
          kind: 'tool',
          key: `t-${toolCallId}-${String(ev.seq)}`,
          toolCallId,
          toolName,
          argumentsText,
          streamOutput: '',
          finished: false,
          ok: true,
          outputPreview: '',
        })
      } else if (ev.kind === 'tool-output') {
        const toolCallId = typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : ''
        const idx = toolMap.get(toolCallId)
        const cur = idx !== undefined ? items[idx] : undefined
        if (cur?.kind === 'tool' && idx !== undefined) {
          const chunk = typeof ev.payload['text'] === 'string' ? ev.payload['text'] : ''
          items[idx] = { ...cur, streamOutput: cur.streamOutput + chunk }
        }
      } else if (ev.kind === 'tool-end') {
        const toolCallId = typeof ev.payload['toolCallId'] === 'string' ? ev.payload['toolCallId'] : ''
        const idx = toolMap.get(toolCallId)
        const cur = idx !== undefined ? items[idx] : undefined
        if (cur?.kind === 'tool' && idx !== undefined) {
          items[idx] = {
            ...cur,
            finished: true,
            ok: ev.payload['ok'] !== false,
            durationMs: typeof ev.payload['durationMs'] === 'number' ? ev.payload['durationMs'] : undefined,
            outputPreview:
              typeof ev.payload['outputPreview'] === 'string' ? ev.payload['outputPreview'] : cur.streamOutput,
            error: typeof ev.payload['error'] === 'string' ? ev.payload['error'] : undefined,
          }
        }
      } else if (ev.kind === 'compaction') {
        items.push({
          kind: 'compaction',
          key: `cmp-${String(ev.seq)}`,
          initialTokens: typeof ev.payload['initialTokens'] === 'number' ? ev.payload['initialTokens'] : 0,
          finalTokens: typeof ev.payload['finalTokens'] === 'number' ? ev.payload['finalTokens'] : 0,
        })
      } else if (ev.kind === 'system-notice') {
        items.push({
          kind: 'system',
          key: `sys-${String(ev.seq)}`,
          command: typeof ev.payload['command'] === 'string' ? ev.payload['command'] : 'system',
          text: typeof ev.payload['text'] === 'string' ? ev.payload['text'] : '',
        })
      } else if (ev.kind === 'steer-received') {
        items.push({
          kind: 'steer',
          key: `steer-${String(ev.seq)}`,
          text: typeof ev.payload['text'] === 'string' ? ev.payload['text'] : '',
        })
      } else if (ev.kind === 'followup-queued') {
        items.push({
          kind: 'followup',
          key: `flw-${String(ev.seq)}`,
          text: typeof ev.payload['text'] === 'string' ? ev.payload['text'] : '',
        })
      } else if (ev.kind === 'turn-error') {
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i]!
          if ((it.kind === 'assistant' || it.kind === 'reasoning') && it.streaming) {
            items[i] = { ...it, streaming: false }
          }
        }
        items.push({
          kind: 'error',
          key: `err-${String(ev.seq)}`,
          text: typeof ev.payload['error'] === 'string' ? ev.payload['error'] : 'Direct Chat turn failed',
          failure: chatFailure(ev.payload),
        })
      } else if (ev.kind === 'turn-cancelled') {
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i]!
          if ((it.kind === 'assistant' || it.kind === 'reasoning') && it.streaming) {
            items[i] = { ...it, streaming: false }
          }
        }
        items.push({
          kind: 'cancelled',
          key: `can-${String(ev.seq)}`,
          text: typeof ev.payload['reason'] === 'string' ? ev.payload['reason'] : 'Cancelled',
        })
      } else if (ev.kind === 'turn-finished') {
        for (let i = 0; i < items.length; i += 1) {
          const it = items[i]!
          if ((it.kind === 'assistant' || it.kind === 'reasoning') && it.streaming) {
            items[i] = { ...it, streaming: false }
          }
        }
      }
    }
    return items
  }, [detail?.events])

  const patchSession = async (patch: Readonly<Record<string, unknown>>): Promise<void> => {
    setErrorText(null)
    try {
      const updated = await client.patch<DirectSessionDetail>(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}`,
        patch,
      )
      setDetail(updated)
      onSessionMutated?.()
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    }
  }

  const saveTitle = async (): Promise<void> => {
    const trimmed = titleDraft.trim()
    setEditingTitle(false)
    if (trimmed.length === 0 || trimmed === detail?.title) return
    await patchSession({ title: trimmed })
  }

  const handleDeleteSession = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErrorText(null)
    try {
      await client.delete(`/api/v1/sessions/${encodeURIComponent(sessionId)}`)
      onSessionDeleted?.(sessionId)
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const uploadFiles = async (files: FileList | readonly File[]): Promise<void> => {
    const list = Array.from(files)
    if (list.length === 0) return
    setUploading(true)
    setErrorText(null)
    try {
      const uploaded: AttachmentDescriptor[] = []
      for (const file of list) {
        const contentBase64 = await readFileAsBase64(file)
        const desc = await client.post<AttachmentDescriptor>('/api/v1/attachments', {
          name: file.name || `paste-${String(Date.now())}.png`,
          mimeType: file.type || 'application/octet-stream',
          contentBase64,
        })
        uploaded.push(desc)
      }
      setPendingAttachments((prev) => [...prev, ...uploaded].slice(0, 10))
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setUploading(false)
    }
  }

  const sendMessage = async (): Promise<void> => {
    const trimmed = draft.trim()
    if ((trimmed.length === 0 && pendingAttachments.length === 0) || busy || uploading) return
    const turnBusy = isTurnBusy(detail?.turnState)
    setBusy(true)
    setErrorText(null)
    try {
      const attachmentIds = pendingAttachments.map((a) => a.attachmentId)
      await client.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
        text: trimmed,
        delivery: turnBusy ? deliveryMode : 'prompt',
        ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
      })
      setDraft('')
      setCaretIndex(0)
      setPendingAttachments([])
      await loadSession()
      onSessionMutated?.()
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const selectCandidate = async (route: ModelRoute): Promise<void> => {
    const next = await client.wave2.selectSession(sessionId, route)
    setDetail(next)
    await client.wave2.selectDefault(route)
    onSessionMutated?.()
  }
  const previousPrompt = timeline.findLast(item => item.kind === 'user')
  const resend = async (): Promise<void> => {
    if (previousPrompt === undefined) return
    const attachments = previousPrompt.attachments.map(item => item.attachmentId)
    await client.post('/api/v1/sessions/' + encodeURIComponent(sessionId) + '/messages', {
      text: previousPrompt.text, delivery: 'prompt', attachments, fileReferences: previousPrompt.fileReferences,
    })
    await loadSession()
    onSessionMutated?.()
  }

  const handleCancelTurn = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErrorText(null)
    try {
      await client.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, {})
      await loadSession()
      onSessionMutated?.()
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleDecideApproval = async (
    approvalId: string,
    outcome: 'approve-once' | 'approve-session' | 'deny',
  ): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      await client.post(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
        { outcome },
      )
      await loadSession()
      onSessionMutated?.()
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleAnswerQuestion = async (
    questionId: string,
    selectedOptionIds: readonly string[],
    text: string,
  ): Promise<void> => {
    setBusy(true)
    setErrorText(null)
    try {
      await client.post(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}`,
        {
          selectedOptionIds,
          ...(text.trim().length > 0 ? { text: text.trim() } : {}),
        },
      )
      await loadSession()
      onSessionMutated?.()
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const applyTriggerCompletion = (insertion: string): void => {
    if (composerTrigger === null) return
    const nextDraft = `${draft.slice(0, composerTrigger.start)}${insertion}${draft.slice(composerTrigger.end)}`
    const nextCaret = composerTrigger.start + insertion.length
    setDraft(nextDraft)
    setCaretIndex(nextCaret)
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (node !== null) {
        node.focus()
        node.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  const slashSuggestions = useMemo(() => {
    if (composerTrigger?.kind !== 'slash') return []
    const q = composerTrigger.query
    return DIRECT_CHAT_SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.command.slice(1).includes(q) ||
        cmd.labelZh.toLowerCase().includes(q) ||
        cmd.labelEn.toLowerCase().includes(q),
    )
  }, [composerTrigger])

  const mentionFileSuggestions = useMemo(() => {
    if (composerTrigger?.kind !== 'mention') return []
    const q = composerTrigger.query
    return workspaceFiles
      .filter((entry) => entry.kind === 'file' && entry.path.toLowerCase().includes(q))
      .slice(0, 8)
  }, [composerTrigger, workspaceFiles])

  const mentionSessionSuggestions = useMemo(() => {
    if (composerTrigger?.kind !== 'mention') return []
    const q = composerTrigger.query
    return sessions
      .filter((s) => s.sessionId !== sessionId)
      .filter((s) => {
        const hay = `session:${s.sessionId} ${s.title}`.toLowerCase()
        return q.length === 0 || hay.includes(q)
      })
      .slice(0, 4)
  }, [composerTrigger, sessions, sessionId])

  const modelOptions: readonly LlmCatalogModel[] = useMemo(() => {
    const base = models.length > 0 ? models : [{ id: 'hy4-preview', provider: 'workbuddy', displayName: 'hy4-preview' }]
    if (
      detail !== null &&
      !base.some((m) => m.provider === detail.provider && m.id === detail.modelId)
    ) {
      return [{ id: detail.modelId, provider: detail.provider, displayName: detail.modelId }, ...base]
    }
    return base
  }, [models, detail])

  const activeTurnBusy = isTurnBusy(detail?.turnState)
  const currentModelKey = detail ? `${detail.provider}::${detail.modelId}` : ''
  const currentEffort = detail?.reasoningEffort ?? 'off'
  const currentPreset: PermissionPreset = detail?.permissionPreset ?? 'workspace-write'

  return (
    <div className="tzs-chat-root">
      {/* Header bar */}
      <div className="tzs-chat-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          <StateDot state={detail ? turnStateToDot(detail.turnState) : 'idle'} />
          {editingTitle && detail !== null ? (
            <div style={{ minWidth: 220, maxWidth: 420 }}>
              <InlineEditor
                value={titleDraft}
                label={zh ? '编辑对话标题' : 'Rename chat session'}
                onChange={setTitleDraft}
                onSave={() => void saveTitle()}
                onCancel={() => setEditingTitle(false)}
              />
            </div>
          ) : (
            <button
              type="button"
              className="tzs-chat-title-btn"
              onClick={() => {
                if (detail === null) return
                setTitleDraft(detail.title)
                setEditingTitle(true)
              }}
              title={zh ? '点击重命名对话' : 'Click to rename session'}
            >
              <span>{detail?.title ?? sessionId}</span>
              <IconEditOutlineRegular size={13} />
            </button>
          )}
          {detail !== null && (
            <>
              <Tag tone={turnStateTagTone(detail.turnState)}>
                {turnStateLabel(detail.turnState, zh)}
              </Tag>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>
                <IconFolderOpenRegular size={13} />
                {detail.workspaceDir}
              </span>
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {onOpenWorkbenchTab !== undefined && (
            <>
              <Button variant="ghost" size="sm" onClick={() => onOpenWorkbenchTab('session-map')}>
                {zh ? '会话地图' : 'Session map'}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => onOpenWorkbenchTab('terminal')}>
                <span>{zh ? '终端' : 'Terminal'}</span>
              </Button>
              <Button variant="ghost" size="sm" onClick={() => onOpenWorkbenchTab('browser')}>
                <IconGlobeOutlineRegular size={13} />
                <span style={{ marginLeft: 4 }}>{zh ? '浏览器' : 'Browser'}</span>
              </Button>
            </>
          )}
          {activeTurnBusy && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleCancelTurn()}>
              <IconStopFillRegular size={13} />
              <span style={{ marginLeft: 4 }}>{zh ? '停止' : 'Stop'}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void handleDeleteSession()}
            title={zh ? '删除对话' : 'Delete session'}
          >
            <IconTrashOutlineRegular size={14} />
          </Button>
        </div>
      </div>

      {/* Main conversation timeline */}
      <div className="tzs-conv-stream">
        <div className="tzs-conv-inner">
          {otherCheckpoints.length > 0 && <details className="tzs-wave2-disclosure">
            <summary>{zh ? '其他工作区检查点' : 'Other workspace checkpoints'}</summary>
            {otherCheckpoints.map(item => <CheckpointControls key={item.checkpointId} api={client.wave2}
              checkpoint={item} zh={zh} disabled={isTurnBusy(detail?.turnState)} />)}
          </details>}
          <details className="tzs-wave2-disclosure" onToggle={event => setHistoryOpen(event.currentTarget.open)}>
            <summary>{zh ? '分页历史' : 'Paged history'}</summary>
            {historyOpen && <PagedHistory key={sessionId} api={client.wave2} sessionId={sessionId} labels={labels.markdown} zh={zh} />}
          </details>
          {timeline.length === 0 && (
            <div className="tzs-chat-empty-hint">
              {zh
                ? 'Direct Chat 已就绪：支持多轮流式对话、@文件/会话引用、/斜杠命令、图片/文件附件与工具审批。'
                : 'Direct Chat ready: multi-turn streaming, @file/@session mentions, / commands, attachments, and interactive tool approvals.'}
            </div>
          )}

          {timeline.map((item) => {
            if (item.kind === 'user') {
              return (
                <div key={item.key} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                  <UserMessageBubble>{item.text}</UserMessageBubble>
                  {(item.attachments.length > 0 || item.fileReferences.length > 0) && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6 }}>
                      {item.attachments.map((att) =>
                        att.kind === 'image' ? (
                          <button
                            key={att.attachmentId}
                            type="button"
                            className="tzs-attachment-thumb-btn"
                            onClick={() => setLightboxImage({ src: client.attachmentUrl(att.attachmentId), alt: att.name })}
                            title={att.name}
                          >
                            <img
                              src={client.attachmentUrl(att.attachmentId)}
                              alt={att.name}
                              className="tzs-attachment-thumb-img"
                            />
                          </button>
                        ) : (
                          <Tag key={att.attachmentId} tone="neutral">
                            {att.name}
                          </Tag>
                        ),
                      )}
                      {item.fileReferences.map((ref) => (
                        <Tag key={ref} tone="info">{`@${ref}`}</Tag>
                      ))}
                    </div>
                  )}
                </div>
              )
            }
            if (item.kind === 'reasoning') {
              const isOpen = reasoningOpenMap[item.key] ?? item.streaming
              return (
                <DisclosureRow
                  key={item.key}
                  icon={<IconThinkOutlineRegular size={15} />}
                  title={item.streaming ? (zh ? '思考中...' : 'Thinking...') : zh ? '思考过程' : 'Reasoning'}
                  open={isOpen}
                  expandable
                  running={item.streaming}
                  onToggle={() => setReasoningOpenMap((prev) => ({ ...prev, [item.key]: !isOpen }))}
                >
                  <div className="tzs-chat-reasoning-body">{item.text}</div>
                </DisclosureRow>
              )
            }
            if (item.kind === 'assistant') {
              const checkpoint = checkpointByRow.get(item.key)
              return (
                <div key={item.key} style={{ padding: '2px 0' }}>
                  {checkpoint && <CheckpointControls key={checkpoint.checkpointId} api={client.wave2}
                    checkpoint={checkpoint} zh={zh} disabled={isTurnBusy(detail?.turnState)} />}
                  <ViewportMessage text={item.text} streaming={item.streaming} labels={labels.markdown} />
                </div>
              )
            }
            if (item.kind === 'tool') {
              return (
                <ToolCallCard
                  key={item.key}
                  entry={item}
                  workspaceDir={detail?.workspaceDir ?? ''}
                  locale={locale}
                />
              )
            }
            if (item.kind === 'compaction') {
              return (
                <div key={item.key} className="tzs-chat-notice-banner">
                  <IconCompactOutlineRegular size={14} />
                  <span>
                    {zh
                      ? `ContextForge 已压缩上下文 (${item.initialTokens.toLocaleString()} → ${item.finalTokens.toLocaleString()} tokens)`
                      : `ContextForge compacted context (${item.initialTokens.toLocaleString()} → ${item.finalTokens.toLocaleString()} tokens)`}
                  </span>
                </div>
              )
            }
            if (item.kind === 'system') {
              return (
                <div key={item.key} className="tzs-chat-system-note">
                  <Tag tone="info">{item.command}</Tag>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <MarkdownText text={item.text} labels={labels.markdown} />
                  </div>
                </div>
              )
            }
            if (item.kind === 'steer' || item.kind === 'followup') {
              return (
                <div key={item.key} style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 6 }}>
                  <Tag tone="neutral">{item.kind === 'steer' ? 'steer' : 'followup'}</Tag>
                  <UserMessageBubble>{item.text}</UserMessageBubble>
                </div>
              )
            }
            if (item.kind === 'cancelled') {
              return (
                <div key={item.key} className="tzs-chat-notice-banner">
                  <Tag tone="warning">{zh ? '已中断' : 'Cancelled'}</Tag>
                  <span>{item.text}</span>
                </div>
              )
            }
            const latest = timeline.at(-1) === item && !isTurnBusy(detail?.turnState)
            return <ChatFailureBanner key={item.key} text={item.text} zh={zh}
              failure={latest ? item.failure : { ...item.failure, manualCandidates: [] }}
              onSwitch={selectCandidate} {...(latest && previousPrompt !== undefined ? { onRetry: resend } : {})} />
          })}

          {/* Pending Approvals */}
          {(detail?.pendingApprovals ?? []).map((approval) => (
            <ApprovalRequestCard
              key={approval.approvalId}
              approval={approval}
              locale={locale}
              busy={busy}
              onDecide={(id, outcome) => void handleDecideApproval(id, outcome)}
            />
          ))}

          {/* Pending ask_user Questions */}
          {(detail?.pendingQuestions ?? []).map((q) => (
            <QuestionPromptCard
              key={q.questionId}
              question={q}
              locale={locale}
              busy={busy}
              onSubmit={(id, selectedOptionIds, text) => void handleAnswerQuestion(id, selectedOptionIds, text)}
            />
          ))}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Composer Dock */}
      <div className="tzs-conv-composer-dock">
        <div
          className="tzs-composer-card"
          style={{ maxWidth: 820, position: 'relative' }}
          data-dragover={dragOver ? 'true' : undefined}
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            if (e.dataTransfer.files.length > 0) {
              void uploadFiles(e.dataTransfer.files)
            }
          }}
        >
          {/* Completion Popover for `/` commands & `@` mentions */}
          {composerTrigger !== null && (
            <div className="tzs-popover-list" role="listbox" aria-label={zh ? '快捷补全' : 'Quick completion'}>
              {composerTrigger.kind === 'slash' &&
                slashSuggestions.map((cmd) => (
                  <button
                    key={cmd.command}
                    type="button"
                    className="tzs-popover-item"
                    onClick={() => applyTriggerCompletion(cmd.template)}
                  >
                    <span className="tzs-popover-code">{cmd.command}</span>
                    <span className="tzs-popover-desc">{zh ? cmd.descriptionZh : cmd.descriptionEn}</span>
                  </button>
                ))}
              {composerTrigger.kind === 'mention' && (
                <>
                  {mentionFileSuggestions.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      className="tzs-popover-item"
                      onClick={() => applyTriggerCompletion(`@${f.path} `)}
                    >
                      <FileTypeIcon path={f.name} size={15} />
                      <span className="tzs-popover-code">{`@${f.path}`}</span>
                      <span className="tzs-popover-desc">{zh ? '工作区文件' : 'Workspace file'}</span>
                    </button>
                  ))}
                  {mentionSessionSuggestions.map((s) => (
                    <button
                      key={s.sessionId}
                      type="button"
                      className="tzs-popover-item"
                      onClick={() => applyTriggerCompletion(`@session:${s.sessionId} `)}
                    >
                      <StateDot state={turnStateToDot(s.turnState)} />
                      <span className="tzs-popover-code">{`@session:${s.sessionId}`}</span>
                      <span className="tzs-popover-desc">{s.title}</span>
                    </button>
                  ))}
                  {mentionFileSuggestions.length === 0 && mentionSessionSuggestions.length === 0 && (
                    <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>
                      {zh ? '无匹配文件或会话引用' : 'No matching files or sessions'}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Staged attachments */}
          {pendingAttachments.length > 0 && (
            <div className="tzs-attachment-strip">
              {pendingAttachments.map((att) => (
                <div key={att.attachmentId} className="tzs-attachment-chip">
                  {att.kind === 'image' ? (
                    <img
                      src={client.attachmentUrl(att.attachmentId)}
                      alt={att.name}
                      className="tzs-attachment-chip-img"
                      onClick={() => setLightboxImage({ src: client.attachmentUrl(att.attachmentId), alt: att.name })}
                    />
                  ) : (
                    <FileTypeIcon path={att.name} size={14} />
                  )}
                  <span className="tzs-attachment-chip-name">{att.name}</span>
                  <button
                    type="button"
                    className="tzs-icon-mini"
                    aria-label={zh ? '移除附件' : 'Remove attachment'}
                    onClick={() =>
                      setPendingAttachments((prev) => prev.filter((item) => item.attachmentId !== att.attachmentId))
                    }
                  >
                    <IconCloseOutlineRegular size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {errorText !== null && (
            <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-state-error-primary)' }}>{errorText}</div>
          )}

          <textarea
            ref={textareaRef}
            className="tzs-composer-textarea"
            style={{ minHeight: 54 }}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              setCaretIndex(e.target.selectionStart ?? e.target.value.length)
            }}
            onClick={(e) => setCaretIndex(e.currentTarget.selectionStart ?? draft.length)}
            onKeyUp={(e) => setCaretIndex(e.currentTarget.selectionStart ?? draft.length)}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData.items)
              const imageFiles = items
                .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
                .map((it) => it.getAsFile())
                .filter((f): f is File => f !== null)
              if (imageFiles.length > 0) {
                e.preventDefault()
                void uploadFiles(imageFiles)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                void sendMessage()
              }
            }}
            placeholder={
              activeTurnBusy
                ? zh
                  ? '运行中可发送 Steer 纠偏或 Followup 排队指令... (Ctrl+Enter)'
                  : 'Send live steer or queued follow-up while running... (Ctrl+Enter)'
                : zh
                  ? '输入消息、@ 引用工作区文件或历史会话，/ 触发斜杠命令... (Ctrl+Enter 发送)'
                  : 'Ask anything, use @ to cite files/sessions, / for slash commands... (Ctrl+Enter)'
            }
          />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                void uploadFiles(e.target.files)
              }
              e.target.value = ''
            }}
          />

          <div className="tzs-composer-bar">
            <div className="tzs-composer-controls">
              <button
                type="button"
                className="tzs-chip-select"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                title={zh ? '上传图片或文件附件' : 'Attach image or file'}
              >
                <IconPaperclipOutlineRegular size={14} />
                <span>{uploading ? (zh ? '上传中...' : 'Uploading...') : zh ? '附件' : 'Attach'}</span>
              </button>

              <select
                aria-label={zh ? '选择模型' : 'Model selector'}
                className="tzs-chip-select"
                value={currentModelKey}
                onChange={(e) => {
                  const [provider, modelId] = e.target.value.split('::')
                  if (provider && modelId) {
                    void patchSession({ provider, modelId })
                  }
                }}
              >
                {modelOptions.map((m) => {
                  const key = `${m.provider}::${m.id}`
                  return (
                    <option key={key} value={key}>
                      {`${m.provider} · ${m.displayName ?? m.id}`}
                    </option>
                  )
                })}
              </select>

              <select
                aria-label={zh ? '思考深度' : 'Reasoning effort'}
                className="tzs-chip-select"
                value={currentEffort}
                onChange={(e) => void patchSession({ reasoningEffort: e.target.value })}
              >
                {REASONING_EFFORT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {zh ? opt.labelZh : opt.labelEn}
                  </option>
                ))}
              </select>

              <div className="tzs-permission-chip">
                {renderPermissionIcon(currentPreset, 14)}
                <select
                  aria-label={zh ? '权限预设' : 'Permission preset'}
                  className="tzs-permission-select"
                  value={currentPreset}
                  onChange={(e) => void patchSession({ permissionPreset: e.target.value as PermissionPreset })}
                >
                  {PERMISSION_PRESET_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {zh ? opt.labelZh : opt.labelEn}
                    </option>
                  ))}
                </select>
              </div>

              {activeTurnBusy && (
                <select
                  aria-label={zh ? '运行中投递方式' : 'Active turn delivery'}
                  className="tzs-chip-select"
                  value={deliveryMode}
                  onChange={(e) => setDeliveryMode(e.target.value as DirectMessageDelivery)}
                >
                  <option value="steer">{zh ? '即时引导 (Steer)' : 'Steer now'}</option>
                  <option value="followup">{zh ? '回合后排队 (Followup)' : 'Queue followup'}</option>
                </select>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {activeTurnBusy && (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleCancelTurn()}>
                  <IconStopFillRegular size={13} />
                </Button>
              )}
              <button
                type="button"
                className="tzs-send-btn"
                disabled={busy || uploading || (draft.trim().length === 0 && pendingAttachments.length === 0)}
                onClick={() => void sendMessage()}
                title={zh ? '发送消息' : 'Send message'}
              >
                <IconSendOutlineRegular size={15} />
              </button>
            </div>
          </div>
        </div>
      </div>

      {lightboxImage !== null && (
        <ImageLightbox
          src={lightboxImage.src}
          alt={lightboxImage.alt}
          labels={{
            dialog: zh ? '图片预览' : 'Image Preview',
            close: zh ? '关闭预览' : 'Close preview',
          }}
          onClose={() => setLightboxImage(null)}
        />
      )}
    </div>
  )
}
