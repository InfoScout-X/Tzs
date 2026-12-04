// reuse-exempt: Regression for the Chat target visibility contract with local command rows.
import { expect, it } from 'vitest'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import { chatViewDefinition, ChatSnapshotBuilder } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'

it('opens Chat for a visible local command without a model turn, but not hidden receipts', () => {
  const help: ChatConversationViewNode = {
    id: 'cmd-help', key: 'command:help', kind: 'command', target: 'chat',
    visibility: 'visible', anchorSeq: 2, location: { kind: 'session' },
    data: {
      kind: 'command', commandId: 'cmd-help', seq: 2, time: 1, name: 'help', args: '',
      outcome: { kind: 'success', text: 'Available Direct Chat slash commands' },
    },
  }
  const permission = {
    ...help, id: 'cmd-permission', key: 'command:permission',
    data: { kind: 'command', commandId: 'cmd-permission', name: 'permission', args: '', outcome: { kind: 'success' } },
  }
  const builder = new ChatSnapshotBuilder()
  const timeline = builder.empty.timeline
  const isActive = chatViewDefinition.isActive!
  expect(isActive(builder.empty)).toBe(false)
  expect(isActive(builder.replace({ nodes: [permission], timeline }))).toBe(false)
  const live = builder.apply({ upserts: [help], timeline })
  expect(live.order).toEqual([help.key])
  expect(isActive(live)).toBe(true)
  expect(isActive(new ChatSnapshotBuilder().replace({ nodes: [help], timeline }))).toBe(true)
})
