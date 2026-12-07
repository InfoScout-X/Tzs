// 复用形态: F2 | 来源: apps/web/src/views/AutomationsView.tsx
import { lazy, Suspense, useEffect, useState } from 'react'
import type { Context } from '@tzs/cordis'
import { IconClockOutlineRegular } from '@tzs/client-ui-primitives'
import type { MainPanelId } from '../../../../packages/client/ui-layout/src/client/index.ts'
import type {} from '../../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
import { TzsHostClient, type HostConnection } from '../api/host-client.ts'

export const AUTOMATIONS_PANEL = 'tzs.automations' as MainPanelId
const Automations = lazy(async () => ({ default: (await import('../views/AutomationsView.tsx')).AutomationsView }))

function currentLocale(): 'zh-Hans' | 'en' {
  return document.documentElement.lang.startsWith('zh') ? 'zh-Hans' : 'en'
}

export function mountAutomationsSeat(ctx: Context, connection: HostConnection): void {
  // Keep the latest Host even when the panel isn't mounted (after a Host restart).
  let current = new TzsHostClient(connection)
  const listeners = new Set<(client: TzsHostClient) => void>()
  ctx.effect(() => window.tzsShell?.onHostChanged?.(next => {
    current = new TzsHostClient(next)
    for (const listen of listeners) listen(current)
  }), 'Automations Host connection')

  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: AUTOMATIONS_PANEL }, function AutomationsSeat() {
    const [client, setClient] = useState(() => current)
    useEffect(() => {
      listeners.add(setClient)
      setClient(current)
      return () => { listeners.delete(setClient) }
    }, [])
    const locale = currentLocale()
    return <Suspense fallback={<p role="status">{locale === 'zh-Hans' ? '正在加载计划任务…' : 'Loading scheduled tasks…'}</p>}>
      <Automations client={client} locale={locale} />
    </Suspense>
  }))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: AUTOMATIONS_PANEL,
    order: 10,
    label: () => currentLocale() === 'zh-Hans' ? '计划任务' : 'Scheduled tasks',
  }, function AutomationsIcon() {
    return <IconClockOutlineRegular size={16} aria-hidden="true" />
  }))
}
