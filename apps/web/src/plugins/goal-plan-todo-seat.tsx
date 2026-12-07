// reuse-exempt: Mounts the Goal/Plan/Todo panel in the shipped native Direct Chat composer.
import React, { useEffect, useState } from 'react'
import type { Context } from '@tzs/cordis'
import type { InputZone } from '../../../../packages/client/ui-conversation/src/client/contract/slots.ts'
import { TzsHostClient, type HostConnection } from '../api/host-client.ts'
import { GoalPlanTodoPanel } from '../views/GoalPlanTodoPanel.tsx'

export function mountGoalPlanTodo(ctx: Context, connection: HostConnection): void {
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'tzs.direct-goal-plan-todo', order: 20,
  }, function GoalPlanTodoSeat({ session }: InputZone) {
    const [current, setCurrent] = useState(() => ({ client: new TzsHostClient(connection), generation: 0 }))
    useEffect(() => window.tzsShell?.onHostChanged?.(next => {
      setCurrent(previous => ({ client: new TzsHostClient(next), generation: previous.generation + 1 }))
    }), [])
    return session.sessionId.startsWith('dc-') && session.subagent === null && !session.removed
      ? <GoalPlanTodoPanel key={session.sessionId + ':' + String(current.generation)}
        client={current.client} sessionId={session.sessionId} zh={document.documentElement.lang.startsWith('zh')} />
      : null
  }))
}
