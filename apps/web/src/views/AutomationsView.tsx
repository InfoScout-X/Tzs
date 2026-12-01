/**
 * Background Automations, Queue Metrics, Watchdog Findings & Interventions (`AutomationsView`).
 */

import React, { useCallback, useEffect, useState } from 'react'
import {
  Button,
  IconRefreshOutlineRegular,
  StateDot,
  Tag,
} from '@tzs/client-ui-primitives'
import { label as panelLabel } from '@tzs/panel'
import type { TzsHostClient } from '../api/host-client.ts'
import type { Locale } from '../shell/AppShell.tsx'

export interface AutomationsViewProps {
  readonly client: TzsHostClient
  readonly locale: Locale
}

interface StateSnapshot {
  readonly queueDepth: number
  readonly effects: { readonly pending: number; readonly running: number; readonly failed: number }
  readonly tickets: { readonly byStage: Readonly<Record<string, number>> }
  readonly watchdog?: { readonly status: string; readonly activeFindings: number } | undefined
}

interface WatchdogFinding {
  readonly findingId: string
  readonly kind: string
  readonly severity: string
  readonly status: string
  readonly occurrenceCount: number
  readonly ticketId?: string | undefined
  readonly interventionRequestId?: string | undefined
  readonly lastSeenAt?: string | undefined
}

export function AutomationsView({ client, locale }: AutomationsViewProps): React.ReactElement {
  const zh = locale === 'zh-Hans'
  const [stateSnap, setStateSnap] = useState<StateSnapshot | null>(null)
  const [findings, setFindings] = useState<readonly WatchdogFinding[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [st, fd] = await Promise.all([
        client.get<StateSnapshot>('/api/v1/state'),
        client.get<{ readonly items?: readonly WatchdogFinding[] }>('/api/v1/watchdog/findings?limit=50'),
      ])
      setStateSnap(st)
      setFindings(fd.items ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const decideIntervention = async (requestId: string, approve: boolean): Promise<void> => {
    setBusyId(requestId)
    setError(null)
    try {
      await client.post(`/api/v1/watchdog/interventions/${encodeURIComponent(requestId)}/decide`, { approve })
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="tzs-page-scroll">
      <div className="tzs-page-inner">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
              {zh ? '后台任务、看门狗巡检与人工介入' : 'Automations, Watchdog & Interventions'}
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
              {zh
                ? '实时监控 Orchestrator 队列、后台副作用任务执行状态以及 Watchdog 异常发现。'
                : 'Monitor queue depth, background effects, and watchdog intervention requests.'}
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
            <IconRefreshOutlineRegular size={14} />
            <span style={{ marginLeft: 4 }}>{zh ? '刷新' : 'Refresh'}</span>
          </Button>
        </div>

        {error !== null && (
          <div style={{ fontSize: 13, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</div>
        )}

        {stateSnap !== null && (
          <div className="tzs-card-grid">
            <div className="tzs-settings-card">
              <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                {panelLabel('queueDepth', locale)}
              </div>
              <div style={{ fontSize: 22, fontWeight: 600 }}>{stateSnap.queueDepth}</div>
            </div>
            <div className="tzs-settings-card">
              <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                {panelLabel('effects', locale)}
              </div>
              <div style={{ fontSize: 14, fontWeight: 500 }}>
                {`${panelLabel('effectPending', locale)} ${stateSnap.effects.pending} / ${panelLabel('effectRunning', locale)} ${stateSnap.effects.running} / ${panelLabel('effectFailed', locale)} ${stateSnap.effects.failed}`}
              </div>
            </div>
            <div className="tzs-settings-card">
              <div style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary)' }}>
                {panelLabel('checkWatchdog', locale)}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 500 }}>
                <StateDot state={stateSnap.watchdog?.activeFindings ? 'warning' : 'done'} />
                <span>
                  {`${stateSnap.watchdog?.status ?? 'idle'} · ${String(stateSnap.watchdog?.activeFindings ?? 0)}`}
                </span>
              </div>
            </div>
          </div>
        )}

        <div className="tzs-settings-card">
          <div style={{ fontWeight: 600, fontSize: 14 }}>
            {panelLabel('watchdogHeading', locale)}
          </div>
          {findings.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' }}>
              {panelLabel('emptyFindings', locale)}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {findings.map((finding) => (
                <div
                  key={finding.findingId}
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    border: '0.5px solid var(--dsw-alias-border-l2)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Tag tone={finding.severity === 'critical' || finding.severity === 'high' ? 'warning' : 'neutral'}>
                        {finding.severity}
                      </Tag>
                      <strong style={{ fontSize: 13.5 }}>{finding.kind}</strong>
                      <Tag tone="info">{finding.status}</Tag>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-caption)' }}>
                      {`Finding ${finding.findingId} · ${String(finding.occurrenceCount)}x`}
                      {finding.ticketId ? ` · Ticket ${finding.ticketId}` : ''}
                    </div>
                  </div>

                  {finding.interventionRequestId !== undefined && (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busyId === finding.interventionRequestId}
                        onClick={() => void decideIntervention(finding.interventionRequestId!, true)}
                      >
                        {zh ? '批准干预' : 'Approve'}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busyId === finding.interventionRequestId}
                        onClick={() => void decideIntervention(finding.interventionRequestId!, false)}
                      >
                        {zh ? '拒绝' : 'Reject'}
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
