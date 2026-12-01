/**
 * Slot contract table generated from the upstream client tree.
 *
 * Do not edit by hand: regenerate with `node tools/slots/scan-slot-map.mjs`.
 * Every entry carries the upstream kind/scope axes; the untagged tail
 * (`declaredIn` empty) is rendered somewhere but never typed upstream, so it
 * takes the conservative single/root defaults and still must be renderable.
 */
/* oxlint-disable typescript/no-redundant-type-constituents -- see index.ts */
export interface GeneratedSlotMap {
  'contextMenu.content': { kind: 'keyed'; scope: 'root'; owner: object }
  'contextMenu.icon': { kind: 'keyed'; scope: 'root'; inline: true; owner: object }
  'conversation.approval.detail': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.chat.aside': { kind: 'single'; scope: 'session' }
  'conversation.chat.assistant-actions': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.chat.commandview': { kind: 'keyed'; scope: 'session'; owner: object }
  'conversation.chat.flow': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.chat.markdown.fence': { kind: 'hoc'; scope: 'session'; owner: object }
  'conversation.chat.message.images': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.chat.node': { kind: 'keyed'; scope: 'session'; owner: object; keyProps: Record<string, object> }
  'conversation.chat.reasoning.body': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.chat.text-interaction': { kind: 'keyed'; scope: 'session'; owner: object }
  'conversation.chat.turnTail': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.chat.user.before': { kind: 'chain'; scope: 'session'; owner: object }
  'conversation.chat.user.images': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.composer': { kind: 'chain'; scope: 'session'; owner: object }
  'conversation.composer.bar': { kind: 'single'; scope: 'session-maybe'; owner: object }
  'conversation.composer.dock': { kind: 'list'; scope: 'session' }
  'conversation.header': { kind: 'single'; scope: 'session-maybe' }
  'conversation.header.leading': { kind: 'single'; scope: 'root'; owner: object }
  'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe'; owner: object }
  'conversation.hero.brand.mark': { kind: 'single'; scope: 'root'; owner: object }
  'conversation.hero.frame': { kind: 'hoc'; scope: 'root'; owner: object }
  'conversation.hero.options': { kind: 'list'; scope: 'session' }
  'conversation.hero.workspace': { kind: 'single'; scope: 'root'; owner: object }
  'conversation.hero.workspace.directoryFlow': { kind: 'single'; scope: 'root'; owner: object }
  'conversation.input.activity': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.input.attachments': { kind: 'single'; scope: 'session-maybe'; owner: object }
  'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.input.left': { kind: 'list'; scope: 'session' }
  'conversation.input.model': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.input.model.label': { kind: 'single'; scope: 'session'; inline: true; owner: object }
  'conversation.input.model.options': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.input.model.pane': { kind: 'keyed'; scope: 'session'; owner: object }
  'conversation.input.overlay': { kind: 'list'; scope: 'session' }
  'conversation.input.permission': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.input.plan': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.input.right': { kind: 'list'; scope: 'session' }
  'conversation.plan-review.actions': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.session': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.session.header': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.session.header.actions': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.session.header.corner': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.session.header.lineage': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.session.header.utilities': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.session.header.views.actions': { kind: 'list'; scope: 'root'; owner: object }
  'conversation.session.panel.environment.row': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.session.panel.indicator': { kind: 'list'; scope: 'session'; inline: true; owner: object }
  'conversation.session.panel.section': { kind: 'list'; scope: 'session'; owner: object }
  'conversation.session.panel.section.actions': { kind: 'keyed'; scope: 'session' }
  'conversation.trajectory.images': { kind: 'single'; scope: 'session'; owner: object }
  'conversation.user.text.node': { kind: 'keyed'; scope: 'session'; inline: true; owner: object; keyProps: Record<string, object> }
  'conversation.view': { kind: 'list'; scope: 'session'; owner: object }
  'deliverables.file.actions': { kind: 'list'; scope: 'session'; owner: object }
  'deliverables.review.file.actions': { kind: 'list'; scope: 'session'; owner: object }
  'main': { kind: 'keyed'; scope: 'root' }
  'main.conversation': { kind: 'single'; scope: 'session-maybe' }
  'plugins.add.actions': { kind: 'list'; scope: 'root'; owner: object }
  'plugins.bundle.activation': { kind: 'keyed'; scope: 'root'; owner: object }
  'plugins.bundle.config': { kind: 'keyed'; scope: 'root'; owner: object }
  'plugins.detail.actions': { kind: 'list'; scope: 'root'; owner: object }
  'plugins.detail.badge': { kind: 'list'; scope: 'root'; owner: object }
  'plugins.detail.section': { kind: 'list'; scope: 'root'; owner: object }
  'plugins.item': { kind: 'list'; scope: 'root'; owner: object }
  'plugins.row.config': { kind: 'keyed'; scope: 'root'; owner: object }
  'plugins.tab': { kind: 'list'; scope: 'root'; owner: object }
  'rightbar': { kind: 'single'; scope: 'root'; owner: object }
  'rightbar.session': { kind: 'single'; scope: 'session'; owner: object }
  'root': { kind: 'single'; scope: 'root'; owner: object }
  'settings.action': { kind: 'list'; scope: 'root'; owner: object }
  'settings.close': { kind: 'single'; scope: 'root'; owner: object }
  'settings.general.item': { kind: 'list'; scope: 'root'; owner: object }
  'settings.header': { kind: 'single'; scope: 'root'; owner: object }
  'settings.launcher': { kind: 'single'; scope: 'root'; owner: object }
  'settings.launcher.notifications': { kind: 'single'; scope: 'root'; owner: object }
  'settings.models.footer': { kind: 'list'; scope: 'root'; owner: object }
  'settings.models.provider-card': { kind: 'keyed'; scope: 'root'; owner: object }
  'settings.models.sign-in': { kind: 'single'; scope: 'root'; owner: object }
  'settings.notice': { kind: 'single'; scope: 'root'; owner: object }
  'settings.onboarding': { kind: 'list'; scope: 'root'; owner: object }
  'settings.section': { kind: 'list'; scope: 'root'; owner: object }
  'settings.section.icon': { kind: 'list'; scope: 'root'; inline: true; owner: object }
  'settings.trigger': { kind: 'single'; scope: 'root'; owner: object }
  'shell.bottom': { kind: 'single'; scope: 'root' }
  'shell.leading': { kind: 'single'; scope: 'root' }
  'shell.overlay': { kind: 'list'; scope: 'root' }
  'shell.quota-notice': { kind: 'chain'; scope: 'root'; owner: object }
  'sidebar': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.brand.mark': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.brand.name': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.chat.conversation': { kind: 'single'; scope: 'session' }
  'sidebar.footer.action': { kind: 'list'; scope: 'root'; owner: object }
  'sidebar.panellist': { kind: 'list'; scope: 'root'; owner: object }
  'sidebar.panellist.actions': { kind: 'list'; scope: 'root'; owner: object }
  'sidebar.panellist.trailing': { kind: 'list'; scope: 'root'; inline: true; owner: object }
  'sidebar.right.pane.tab': { kind: 'keyed'; scope: 'session' }
  'sidebar.right.pane.tab.title': { kind: 'keyed'; scope: 'session' }
  'sidebar.right.tab.document': { kind: 'keyed'; scope: 'session'; owner: object }
  'sidebar.right.tab.document.action': { kind: 'keyed'; scope: 'session'; owner: object }
  'sidebar.right.tab.document.actions': { kind: 'list'; scope: 'session'; owner: object }
  'sidebar.right.tab.document.office.pdf': { kind: 'keyed'; scope: 'session'; owner: object }
  'sidebar.right.tab.document.unpreviewable': { kind: 'list'; scope: 'session'; owner: object }
  'sidebar.right.tab.files.actions': { kind: 'list'; scope: 'session'; owner: object }
  'sidebar.right.tab.guide': { kind: 'chain'; scope: 'session' }
  'sidebar.right.tab.guide.actions': { kind: 'list'; scope: 'root'; owner: object }
  'sidebar.right.tab.guide.entry': { kind: 'keyed'; scope: 'session'; owner: object }
  'sidebar.right.tab.menu.item': { kind: 'list'; scope: 'session'; owner: object }
  'sidebar.session.action': { kind: 'hoc'; scope: 'root'; owner: object }
  'sidebar.session.row.hover': { kind: 'list'; scope: 'root'; owner: object }
  'sidebar.session.row.leading': { kind: 'list'; scope: 'root'; inline: true; owner: object }
  'sidebar.session.row.trailing': { kind: 'list'; scope: 'root'; inline: true; owner: object }
  'sidebar.settings': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.toggle.badge': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.workspaces': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.workspaces.directoryFlow': { kind: 'single'; scope: 'root'; owner: object }
  'sidebar.workspaces.session.menu.item': { kind: 'list'; scope: 'root'; owner: object }
  'sidebar.workspaces.session.row.action': { kind: 'list'; scope: 'root'; owner: object }
  'tool.call.images': { kind: 'single'; scope: 'session'; owner: object }
  'tool.call.toolview': { kind: 'keyed'; scope: 'session'; owner: object }
  'workspace.picker.directoryFlow': { kind: 'single'; scope: 'root'; owner: object }
  'workspace.toast': { kind: 'keyed'; scope: 'root'; owner: object; keyProps: Record<string, object> }
}
