// reuse-exempt: Binds existing Direct Chat decisions to the native session's composer.
import React, { useEffect, useRef, useState } from 'react'
import type { Context } from '@tzs/cordis'
import type { InputZone } from '../../../../packages/client/ui-conversation/src/client/contract/slots.ts'
import { TzsHostClient, type DirectSessionDetail, type HostConnection } from '../api/host-client.ts'
import { ApprovalPromptCard, QuestionPromptCard } from '../views/DirectInteractionCards.tsx'

type Pending = Pick<DirectSessionDetail, 'sessionId' | 'pendingApprovals' | 'pendingQuestions'>

function PendingDecisions({ client, sessionId, running }: {
  readonly client: TzsHostClient
  readonly sessionId: string
  readonly running: boolean
}): React.ReactElement | null {
  const [pending, setPending] = useState<Pending>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const submitting = useRef(false)
  const handled = useRef<string | undefined>(undefined)
  const lifetime = useRef<AbortController | null>(null)
  const endpoint = '/api/v1/sessions/' + encodeURIComponent(sessionId)
  const zh = document.documentElement.lang.startsWith('zh')
  const locale = zh ? 'zh-Hans' : 'en'

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => {
      controller.abort()
      lifetime.current = null
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh(): Promise<void> {
      try {
        const snapshot = await client.get<Pending>(endpoint + '/interactions',
          AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]))
        if (!controller.signal.aborted) {
          setPending(snapshot.sessionId === sessionId ? snapshot : undefined)
        }
      } catch {
        if (!controller.signal.aborted) setPending(undefined)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void refresh() }, running ? 350 : 1800)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [client, endpoint, running, sessionId])

  async function decide(path: string, id: string, body: unknown): Promise<void> {
    const signal = lifetime.current?.signal
    if (submitting.current || handled.current === id || signal === undefined || signal.aborted) return
    submitting.current = true
    setBusy(true)
    setError(false)
    try {
      // The session's existing write routes perform all entitlement and request-id checks.
      // Never replay a human decision automatically on refresh, timeout or Host reconnect.
      await client.request('POST', endpoint + path + encodeURIComponent(id), body, undefined,
        AbortSignal.any([signal, AbortSignal.timeout(8_000)]))
      if (!signal.aborted) handled.current = id
    } catch {
      if (!signal.aborted) setError(true)
    } finally {
      submitting.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  const approval = pending?.pendingApprovals.find(a => a.sessionId === sessionId && a.approvalId !== handled.current)
  const question = pending?.pendingQuestions.find(q => q.sessionId === sessionId && q.questionId !== handled.current)
  if (approval === undefined && question === undefined) return null
  return (
    <div data-direct-interactions="">
      {approval !== undefined
        ? <ApprovalPromptCard key={approval.approvalId} approval={approval} locale={locale} busy={busy}
          onDecide={(id, outcome) => { void decide('/approvals/', id, { outcome }) }} />
        : question !== undefined && <QuestionPromptCard key={question.questionId} question={question} locale={locale} busy={busy}
          onSubmit={(id, selectedOptionIds, text) => { void decide('/questions/', id, { selectedOptionIds, text }) }} />}
      {error && <p role="alert">{zh ? '未能提交。请检查请求是否仍待处理。' : 'Could not submit. Check whether the request is still pending.'}</p>}
    </div>
  )
}

export function mountDirectInteractions(ctx: Context, connection: HostConnection): void {
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'tzs.direct-interactions', order: 10,
  }, function DirectInteractionsSeat({ session }: InputZone) {
    const [current, setCurrent] = useState(() => ({ client: new TzsHostClient(connection), generation: 0 }))
    useEffect(() => window.tzsShell?.onHostChanged?.(next => {
      setCurrent(previous => ({ client: new TzsHostClient(next), generation: previous.generation + 1 }))
    }), [])
    // DirectChatService creates dc-* sessions. Generic/native and Worker sessions
    // already have their own scoped approval and question handlers.
    return session.sessionId.startsWith('dc-') && session.subagent === null && !session.removed
      ? <PendingDecisions key={session.sessionId + ':' + String(current.generation)} client={current.client}
        sessionId={session.sessionId} running={session.running} />
      : null
  }))
}
