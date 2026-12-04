// reuse-exempt: 会话错误提示展示 Host 返回的候选，切换与重发由用户明确触发。
import { Button } from '@tzs/client-ui-primitives'
import React, { useState } from 'react'
import type { ChatFailure, ModelRoute } from '../api/wave2.ts'

export function ChatFailureBanner({ text, failure, zh, onSwitch, onRetry }: {
  readonly text: string
  readonly failure: ChatFailure
  readonly zh: boolean
  readonly onSwitch: (route: ModelRoute) => Promise<void>
  readonly onRetry?: () => Promise<void>
}): React.ReactElement {
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<ModelRoute>()
  const [error, setError] = useState('')
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action() } catch {
      setError(zh ? '操作失败，请重试。' : 'The operation failed. Try again.')
    } finally { setBusy(false) }
  }
  const code = failure.code === 'PROVIDER_ALL_EXHAUSTED' ? 'E20 · PROVIDER_ALL_EXHAUSTED' : failure.code
  return <div className="tzs-chat-error-banner tzs-wave2-panel">
    <div>{code && <strong>{code} </strong>}{text}</div>
    {failure.manualCandidates.length > 0 && <div className="tzs-wave2-controls">
      {failure.manualCandidates.map(route => <Button size="sm" variant="outline" key={JSON.stringify([route.providerId, route.modelId])} type="button" disabled={busy}
        onClick={() => void run(async () => { await onSwitch(route); setSelected(route) })}>
        {zh ? '切换到' : 'Switch to'} {route.providerId} · {route.modelId}
      </Button>)}
      {selected !== undefined && onRetry !== undefined && <Button size="sm" variant="primary" type="button" disabled={busy} onClick={() => void run(onRetry)}>
        {zh ? '使用所选模型重发' : 'Resend with selected model'}
      </Button>}
    </div>}
    {selected && <span role="status">{zh ? '已切换' : 'Selected'} {selected.modelId}</span>}
    {error && <span role="alert">{error}</span>}
  </div>
}
