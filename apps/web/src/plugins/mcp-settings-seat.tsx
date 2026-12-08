// 复用形态: F2 | 来源: apps/web/src/plugins/superagent-seat.tsx:19
/** MCP summary and detail for the desktop shell's Plugins page. */

import type { Context } from '@tzs/cordis'
import type { PluginConfigViewProps } from '@tzs/client-ui-plugin-manager/client'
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
  }, function McpSettingsCard({ view }: PluginConfigViewProps) {
    if (view === 'summary') {
      return locale() === 'zh-Hans' ? '管理 MCP 服务器与连接。' : 'Manage MCP servers and connections.'
    }
    return <McpServersPanel client={client} locale={locale()} />
  }))
}
