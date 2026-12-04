// reuse-exempt: Shares these Direct Chat decision cards between the standalone view and native composer.
import React, { useState } from "react"
import { Button, IconCheckOutlineRegular, IconCloseOutlineRegular, IconSendOutlineRegular, IconShieldOutlineRegular, JsonTree, Tag } from "@tzs/client-ui-primitives"
import type { PendingApprovalView, PendingQuestionView } from "../api/host-client.ts"
import { getPrimitiveLabels } from "../components/primitive-labels.ts"
import type { Locale } from "../shell/AppShell.tsx"

export function ApprovalPromptCard({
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

export function QuestionPromptCard({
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
