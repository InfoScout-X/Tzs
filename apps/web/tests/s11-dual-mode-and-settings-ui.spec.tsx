import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import { TzsHostClient } from '../src/api/host-client.ts'
import {
  SuperAgentTelemetryBar,
  createInitialModeViews,
  switchAgentModePreservingViews,
} from '../src/shell/AppShell.tsx'
import { SettingsModal } from '../src/views/SettingsModal.tsx'

const CLIENT = new TzsHostClient({
  origin: 'http://127.0.0.1:43210',
  token: '0123456789abcdef0123456789abcdef',
})

describe('Slice S11 Dual-Mode Switcher, SuperAgent Telemetry, and 800×800 Settings Center', () => {
  it('switches Direct Chat <-> SuperAgent while preserving each mode active view', () => {
    const start = createInitialModeViews('direct-chat')
    const inChat = {
      ...start,
      activeView: { kind: 'chat' as const, sessionId: 'dc-42' },
      lastDirectView: { kind: 'chat' as const, sessionId: 'dc-42' },
    }
    const switchedToSa = switchAgentModePreservingViews(inChat, 'superagent')
    expect(switchedToSa.mode).toBe('superagent')
    expect(switchedToSa.activeView).toEqual({ kind: 'home' })
    expect(switchedToSa.lastDirectView).toEqual({ kind: 'chat', sessionId: 'dc-42' })

    const inTicket = {
      ...switchedToSa,
      activeView: { kind: 'ticket' as const, ticketId: 't-99' },
      lastSuperAgentView: { kind: 'ticket' as const, ticketId: 't-99' },
    }
    const backToDirect = switchAgentModePreservingViews(inTicket, 'direct-chat')
    expect(backToDirect.mode).toBe('direct-chat')
    expect(backToDirect.activeView).toEqual({ kind: 'chat', sessionId: 'dc-42' })
    expect(backToDirect.lastSuperAgentView).toEqual({ kind: 'ticket', ticketId: 't-99' })

    const backToSuper = switchAgentModePreservingViews(backToDirect, 'superagent')
    expect(backToSuper.activeView).toEqual({ kind: 'ticket', ticketId: 't-99' })
  })

  it('renders SuperAgentTelemetryBar with live Queue, Effects, Attention count, and Watchdog metrics', () => {
    const html = renderToStaticMarkup(
      <SuperAgentTelemetryBar
        locale="en"
        telemetry={{
          queueDepth: 3,
          effects: { pending: 1, running: 2, failed: 0 },
          watchdogStatus: 'healthy',
          activeFindings: 1,
          attentionTickets: 2,
        }}
        onOpenAutomations={() => {}}
      />,
    )
    expect(html).toContain('SuperAgent')
    expect(html).toContain('3')
    expect(html).toContain('1/2/0')
    expect(html).toContain('Attention tickets: 2')
    expect(html).toContain('Watchdog (1)')
  })

  it('renders 800×800 SettingsModal SSR across general, mcp, schedules, and diagnostics panes', () => {
    const ctx = new Context()
    const baseProps = {
      open: true,
      onClose: () => {},
      client: CLIENT,
      ctx,
      locale: 'en' as const,
      onLocaleChange: () => {},
      dark: false,
      onDarkChange: () => {},
      models: [{ id: 'hy4-preview', provider: 'workbuddy', displayName: 'hy4-preview' }],
      selectedModelKey: 'workbuddy::hy4-preview',
      onSelectedModelKeyChange: () => {},
      onRefreshCatalog: () => {},
      preferences: {
        defaultMode: 'direct-chat' as const,
        lastActiveMode: 'direct-chat' as const,
        defaultPermissionPreset: 'workspace-write' as const,
        theme: 'light' as const,
        locale: 'en' as const,
      },
    }

    const generalHtml = renderToStaticMarkup(<SettingsModal {...baseProps} initialTab="general" />)
    expect(generalHtml).toContain('Default Startup Mode')
    expect(generalHtml).toContain('Default Permission Preset')
    expect(generalHtml).toContain('4-Domain Isolation')

    const mcpHtml = renderToStaticMarkup(<SettingsModal {...baseProps} initialTab="mcp" />)
    expect(mcpHtml).toContain('Add MCP Server')
    expect(mcpHtml).toContain('Configured MCP Servers')

    const schedulesHtml = renderToStaticMarkup(<SettingsModal {...baseProps} initialTab="schedules" />)
    expect(schedulesHtml).toContain('Create Scheduled Task')
    expect(schedulesHtml).toContain('Registered Schedules')

    const diagHtml = renderToStaticMarkup(<SettingsModal {...baseProps} initialTab="diagnostics" />)
    expect(diagHtml).toContain('System Health')
    expect(diagHtml).toContain('LSP &amp; Browser-Use Discovery')
    expect(diagHtml).toContain('Watchdog Findings')
  })
})
