import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TzsHostClient, type DirectSessionDetail } from '../src/api/host-client.ts'
import {
  DIRECT_CHAT_SLASH_COMMANDS,
  DirectChatView,
  PERMISSION_PRESET_OPTIONS,
  detectComposerTrigger,
} from '../src/views/DirectChatView.tsx'
import { RightWorkbench } from '../src/views/RightWorkbench.tsx'

const CLIENT = new TzsHostClient({
  origin: 'http://127.0.0.1:43210',
  token: '0123456789abcdef0123456789abcdef',
})

const SAMPLE_DETAIL: DirectSessionDetail = {
  sessionId: 'dc-sample-1',
  ownerKind: 'direct',
  title: 'Inspect workspace build pipeline',
  workspaceDir: 'd:/sample-workspace',
  provider: 'workbuddy',
  modelId: 'hy4-preview',
  reasoningEffort: 'medium',
  permissionPreset: 'workspace-write',
  maxSteps: 30,
  turnState: 'awaiting_approval',
  messageCount: 1,
  pendingApprovalCount: 1,
  pendingQuestionCount: 1,
  createdAt: '2026-11-28T07:00:00.000Z',
  updatedAt: '2026-11-28T07:01:00.000Z',
  events: [
    {
      seq: 1,
      sessionId: 'dc-sample-1',
      kind: 'user-message',
      step: 0,
      payload: {
        text: 'Please inspect @README.md and run tests.',
        attachments: [],
        fileReferences: ['README.md'],
      },
      at: '2026-11-28T07:00:10.000Z',
    },
    {
      seq: 2,
      sessionId: 'dc-sample-1',
      kind: 'text-delta',
      step: 1,
      payload: { text: 'I found the build script and need confirmation to run it.' },
      at: '2026-11-28T07:00:20.000Z',
    },
  ],
  pendingApprovals: [
    {
      approvalId: 'apr-1',
      sessionId: 'dc-sample-1',
      toolName: 'run_command',
      summary: 'Run shell command: pnpm test',
      riskLevel: 'high',
      arguments: { command: 'pnpm test' },
      createdAt: '2026-11-28T07:00:30.000Z',
      expiresAt: '2026-11-28T07:02:30.000Z',
    },
  ],
  pendingQuestions: [
    {
      questionId: 'q-1',
      sessionId: 'dc-sample-1',
      prompt: 'Which target suite should be executed?',
      multiSelect: false,
      allowFreeText: true,
      options: [
        { id: 'unit', label: 'Unit tests', description: 'Run fast unit specs only' },
        { id: 'full', label: 'Full suite', description: 'Run unit, contract, and conformance' },
      ],
      createdAt: '2026-11-28T07:00:40.000Z',
    },
  ],
}

describe('Slice S10 Direct Chat UI primitives & composer triggers', () => {
  it('detects `/` slash commands and `@` mentions while ignoring mid-word tokens', () => {
    expect(detectComposerTrigger('/comp')).toEqual({
      kind: 'slash',
      query: 'comp',
      start: 0,
      end: 5,
    })
    expect(detectComposerTrigger('Check @src/index.ts')).toEqual({
      kind: 'mention',
      query: 'src/index.ts',
      start: 6,
      end: 19,
    })
    expect(detectComposerTrigger('Compare with @session:dc-1')).toEqual({
      kind: 'mention',
      query: 'session:dc-1',
      start: 13,
      end: 26,
    })
    expect(detectComposerTrigger('email user@example.com')).toBeNull()
    expect(detectComposerTrigger('visit https://example.com/path')).toBeNull()
  })

  it('ships complete slash command and 4-level permission preset catalogs', () => {
    const cmds = DIRECT_CHAT_SLASH_COMMANDS.map((c) => c.command)
    expect(cmds).toEqual(['/help', '/clear', '/compact', '/model', '/permission', '/plan', '/goal'])
    expect(PERMISSION_PRESET_OPTIONS.map((p) => p.value)).toEqual([
      'read-only',
      'workspace-write',
      'auto-review',
      'full-access',
    ])
  })

  it('renders DirectChatView SSR with markdown reply, approval card, ask_user card, and controls', () => {
    const html = renderToStaticMarkup(
      <DirectChatView
        client={CLIENT}
        sessionId={SAMPLE_DETAIL.sessionId}
        locale="en"
        models={[{ id: 'hy4-preview', provider: 'workbuddy', displayName: 'hy4-preview' }]}
        sessions={[SAMPLE_DETAIL]}
        initialDetail={SAMPLE_DETAIL}
      />,
    )
    expect(html).toContain('Inspect workspace build pipeline')
    expect(html).toContain('I found the build script and need confirmation to run it.')
    expect(html).toContain('Approve Once')
    expect(html).toContain('Approve Session')
    expect(html).toContain('Deny')
    expect(html).toContain('Which target suite should be executed?')
    expect(html).toContain('Unit tests')
    expect(html).toContain('Workspace Write')
    expect(html).toContain('hy4-preview')
  })

  it('renders RightWorkbench SSR with all 5 tabs (Files, Diff, Terminal, Browser, Outputs)', () => {
    const html = renderToStaticMarkup(
      <RightWorkbench
        client={CLIENT}
        workspaceDir="d:/sample-workspace"
        runLog={null}
        ticketArtifacts={[]}
        locale="en"
        onClose={() => {}}
      />,
    )
    expect(html).toContain('Files')
    expect(html).toContain('Diff')
    expect(html).toContain('Terminal')
    expect(html).toContain('Browser')
    expect(html).toContain('Outputs')
  })
})
