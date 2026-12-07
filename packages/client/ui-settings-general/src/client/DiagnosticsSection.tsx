/** The `settings.section` page for Host capabilities and health: the read-only diagnostics view. */
import type { ReactNode } from 'react'
import { useEffect } from 'react'
import { Button } from '@tzs/client-ui-primitives'
import type { SnapshotStore } from '@tzs/client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@tzs/client-ui-slots'
import { diagnosticsView, type DiagnosticsState, type MissingReason } from './diagnostics-store.ts'
import type { DiagnosticsKey } from './diagnostics-locales.ts'
import css from './DiagnosticsSection.module.css'

/** Section actions and controller state. */
export interface DiagnosticsSectionInjected {
  hooks: {
    diagnostics: SnapshotStore<DiagnosticsState>
  }
  /** Read the capability report and the health board again. */
  load: () => Promise<void>
}

/** Props assembled by the settings renderer. */
export type DiagnosticsSectionProps =
  PropsRuntime<'settings.section'> & PropsLocale<'settings.diagnostics'> & InjectFace<DiagnosticsSectionInjected>

/** Health rows the Host names; unknown tokens fall back to the token itself. */
const CHECK_KEYS: Readonly<Record<string, DiagnosticsKey>> = {
  store: 'checkStore',
  effects: 'checkEffects',
  outbox: 'checkOutbox',
  watchdog: 'checkWatchdog',
  capabilities: 'checkCapabilities',
}

const STATUS_KEYS: Readonly<Record<string, DiagnosticsKey>> = {
  ok: 'statusOk',
  degraded: 'statusDegraded',
  down: 'statusDown',
}

const REASON_KEYS: Readonly<Record<MissingReason, DiagnosticsKey>> = {
  'not-registered': 'reasonNotRegistered',
  'service-not-mounted': 'reasonServiceNotMounted',
  'unknown': 'reasonUnknown',
}

/**
 * Render the capability report and the health board.
 *
 * A Host that says `failed`, or one that answers nothing, never renders as
 * healthy: the unreadable branch is a warning with a retry, and the failed
 * branch lists the missing endpoints and why.
 * @param props - controller actions, snapshot hook and localized text.
 * @returns the diagnostics section.
 */
export function DiagnosticsSection({ useDiagnostics, load, t }: DiagnosticsSectionProps): ReactNode {
  const state = useDiagnostics(value => value)
  useEffect(() => { if (state.status === 'idle') void load() }, [state.status, load])
  const view = diagnosticsView(state)
  const cordisUnavailable = view.optional.some(row => row.endpoint.startsWith('dynamicCordisRunner/'))
  const failed = view.readiness === 'failed'
  const time = view.checkedAt === null ? undefined : new Date(view.checkedAt)
  return (
    <div className={css.section}>
      <h2 className={css.title}>{t('nav')}</h2>
      {state.status === 'unreadable'
        ? <p className={css.alert} role="alert">{t('unreadable')}</p>
        : view.readiness === 'unknown'
          ? null
          : (
            <p className={failed ? css.alert : css.ok} role={failed ? 'alert' : undefined}>
              {failed
                ? t('failed', { count: String(view.missing.length) })
                : t('ready', { ready: String(view.requiredReady), total: String(view.requiredTotal) })}
            </p>
          )}
      {view.missing.length === 0 ? null : (
        <ul className={css.rows} data-diagnostics-missing>
          {view.missing.map(row => (
            <li key={row.endpoint} className={css.row}>
              <code>{row.endpoint}</code>
              <span className={css.why}>{t(REASON_KEYS[row.reason])}</span>
            </li>
          ))}
        </ul>
      )}
      {view.checks.length === 0 ? null : (
        <section className={css.block}>
          <h3 className={css.subtitle}>{t('health')}</h3>
          <ul className={css.rows}>
            {view.checks.map(check => (
              <li key={check.name} className={css.row}>
                <span>{CHECK_KEYS[check.name] === undefined ? check.name : t(CHECK_KEYS[check.name] as DiagnosticsKey)}</span>
                <span className={check.status === 'ok' ? css.badgeOk : css.badgeBad}>
                  {STATUS_KEYS[check.status] === undefined ? check.status : t(STATUS_KEYS[check.status] as DiagnosticsKey)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {view.optional.length === 0 ? null : (
        <section className={css.block}>
          <h3 className={css.subtitle}>{t('optional')}</h3>
          {cordisUnavailable && <p className={css.why} data-cordis-unavailable>{t('cordisUnavailable')}</p>}
          <ul className={css.rows} data-diagnostics-optional>
            {view.optional.map(row => (
              <li key={row.endpoint} className={css.row}>
                <code>{row.endpoint}</code>
                <span className={css.why}>{t('optionalOff')}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className={css.actions}>
        <Button variant="outline" onClick={() => { void load() }}>{t('retry')}</Button>
        {time === undefined ? null : <span className={css.time}>{t('checkedAt', { time: time.toLocaleString() })}</span>}
      </div>
    </div>
  )
}
