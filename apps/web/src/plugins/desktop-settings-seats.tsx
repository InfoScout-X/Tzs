// 复用形态: F2 | 来源: apps/web/src/plugins/automations-seat.tsx:17
import { lazy, Suspense, useSyncExternalStore } from 'react'
import type { Context } from '@tzs/cordis'
import type {} from '../../../../packages/client/ui-settings/src/client/contract/slots.ts'
import { TzsHostClient, type HostConnection } from '../api/host-client.ts'

const FeishuAutoloopSettings = lazy(async () => ({ default: (await import('../views/FeishuAutoloopSettings.tsx')).FeishuAutoloopSettings }))
const CuaSettings = lazy(async () => ({ default: (await import('../views/CuaSettings.tsx')).CuaSettings }))

export function mountDesktopSettingsSeats(ctx: Context, connection: HostConnection): void {
  let client = new TzsHostClient(connection)
  const listeners = new Set<() => void>()
  ctx.effect(() => window.tzsShell?.onHostChanged?.(next => {
    client = new TzsHostClient(next)
    for (const notify of listeners) notify()
  }), 'Desktop settings Host connection')
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const getClient = () => client
  const subscribeLocale = (listener: () => void) => ctx.locale.subscribe(listener)
  const zh = () => ctx.locale.getSnapshot().active.startsWith('zh')
  const fallback = (isZh: boolean) => <p role="status">{isZh ? '正在读取设置…' : 'Loading settings…'}</p>

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'tzs-feishu-autoloop', order: 60,
    label: () => zh() ? '飞书与自动循环' : 'Feishu & Autoloop',
  }, function FeishuSeat() {
    const host = useSyncExternalStore(subscribe, getClient, getClient)
    const isZh = useSyncExternalStore(subscribeLocale, zh, zh)
    return <Suspense fallback={fallback(isZh)}><FeishuAutoloopSettings client={host} zh={isZh} /></Suspense>
  }))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'tzs-cua', order: 61,
    label: () => zh() ? '桌面控制（CUA）' : 'Desktop control (CUA)',
  }, function CuaSeat() {
    const isZh = useSyncExternalStore(subscribeLocale, zh, zh)
    return <Suspense fallback={fallback(isZh)}><CuaSettings zh={isZh} /></Suspense>
  }))
}
