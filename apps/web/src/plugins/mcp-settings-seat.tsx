// 复用形态: F2 | 来源: apps/web/src/plugins/superagent-seat.tsx:19
/**
 * MCP connector settings card for the desktop shell's Plugins page.
 *
 * The release shell renders the bundle's own `plugins.item` slot, not the legacy
 * `AppShell` view; this seat puts the same `McpServersPanel` there so the
 * configuration → connect → tools → call → disconnect path is reachable in the
 * shipped window.
 */

import type { Context } from '@tzs/cordis'
// Type-only: merges the Plugins page's `plugins.item` slot into this context.
import type {} from '@tzs/client-ui-plugin-manager/client'
import { TzsHostClient, type HostConnection } from '../api/host-client.ts'
import { McpServersPanel } from '../views/McpServersPanel.tsx'

export function mountMcpSettingsSeat(ctx: Context, connection: HostConnection): void {
  const client = new TzsHostClient(connection)
  const locale = (): 'zh-Hans' | 'en' => (document.documentElement.lang.startsWith('zh') ? 'zh-Hans' : 'en')
  ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item',
    id: 'mcp-servers',
    order: 60,
    label: () => (locale() === 'zh-Hans' ? '技能与 MCP / MCP 连接' : 'Skills & MCP / MCP connections'),
  }, function McpSettingsCard() {
    return <McpServersPanel client={client} locale={locale()} />
  }))
}
