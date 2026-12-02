/**
 * The panel's presentational layer: given state, draw it.
 *
 * Every string a person reads comes from `copy.ts`, keyed by a code — never from `error.message`
 * (`00-specification.md:8`). Every component here is pure: no fetching, no timers, no clock. The
 * hook that loads data lives in `usePanel.ts`, so a component test needs nothing but props.
 * @module @tzs/panel/components
 */

import type { ReactNode } from 'react'
import type {
  AssignmentView,
  FindingView,
  HealthResponse,
  InputView,
  StateResponse,
  TicketDetail,
  TicketSummary,
} from '@tzs/contracts'
import { describeCheck, describeError, describeStage, label, type Locale } from './copy.ts'
import {
  PanelError,
  type DecideAction,
  type PanelLlmModelSummary,
  type PanelLlmProviderSummary,
  type PanelTicketRunEvent,
  type PanelWorkBuddyOAuthPoll,
  type PanelWorkBuddyOAuthStart,
} from './client.ts'
import type { Loaded } from './store.ts'
import { errorOf, isLoading, valueOf } from './store.ts'

/** Props every view needs: the interface language and optional display timezone (`§7.2`). */
export interface Localised {
  readonly locale: Locale
  readonly timeZone?: string
}

/**
 * Format an ISO 8601 UTC instant in the user's local timezone (`§7.2`).
 *
 * Falls back safely to the raw `iso` string if the timestamp cannot be parsed or the
 * supplied timezone is invalid, so malformed wire data never breaks a render.
 * @param iso - ISO 8601 UTC timestamp from the Host.
 * @param locale - the interface language.
 * @param timeZone - optional IANA timezone override; defaults to the runtime's local timezone.
 * @returns the formatted wall-clock string, or `iso` on fallback.
 */
export function formatLocalInstant(iso: string, locale: Locale, timeZone?: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(date)
  } catch {
    return iso
  }
}

/** Read the reply input text from a submitted form, working in both browsers and Node tests. */
function readReplyText(form: HTMLFormElement): string {
  const named = form.elements.namedItem('text')
  if (named !== null && 'value' in named && typeof named.value === 'string') {
    return named.value
  }
  const data = new FormData(form)
  const entry = data.get('text')
  return typeof entry === 'string' ? entry : ''
}

/**
 * One ticket's stage, as a badge.
 * @param props - the stage and the language.
 */
export function StageBadge({ stage, locale }: Localised & { readonly stage: TicketSummary['stage'] }) {
  return (
    <span className={`tzs-stage tzs-stage-${stage.stage}`} data-action={stage.action}>
      {describeStage(stage, locale)}
    </span>
  )
}

/**
 * A failure, in the reader's language, with the trace id a support request needs.
 * @param props - the failure and the language.
 */
export function ErrorNote({ error, locale }: Localised & { readonly error: PanelError }) {
  return (
    <div className="tzs-error" role="alert">
      <p>{describeError(error.code, locale)}</p>
      {error.retryAfterMs === undefined ? null : (
        <p className="tzs-hint">{label('retryIn', locale, { seconds: Math.ceil(error.retryAfterMs / 1_000) })}</p>
      )}
      {error.traceId === '' ? null : (
        <p className="tzs-trace">
          {label('traceId', locale)}: <code>{error.traceId}</code>
        </p>
      )}
    </div>
  )
}

/**
 * A loaded slot: the spinner, the failure, or the content.
 *
 * Written once so no view has to remember the three states. A view that forgot the failure case
 * would show an empty list after an error, which reads as "there is nothing" instead of "the
 * question was not answered".
 * @param props - the slot, the language, and the renderer for the ready case.
 */
export function Slot<T>({
  slot,
  locale,
  children,
}: Localised & { readonly slot: Loaded<T>; readonly children: (value: T) => ReactNode }) {
  const value = valueOf(slot)
  if (value !== undefined) return <>{children(value)}</>
  const error = errorOf(slot)
  if (error !== undefined) return <ErrorNote error={error} locale={locale} />
  if (isLoading(slot)) return <p className="tzs-loading" aria-busy="true" />
  return null
}

/**
 * The list of tickets, in the order it was given.
 * @param props - the page, the language, and what to do when a row is clicked.
 */
export function TicketList({
  tickets,
  locale,
  timeZone,
  selectedTicketId,
  onOpen,
}: Localised & {
  readonly tickets: readonly TicketSummary[]
  readonly selectedTicketId?: string
  readonly onOpen?: (ticketId: string) => void
}) {
  if (tickets.length === 0) return <p className="tzs-empty">{label('emptyList', locale)}</p>
  return (
    <ul className="tzs-tickets">
      {tickets.map(ticket => (
        <li key={ticket.ticketId}>
          <button
            type="button"
            className="tzs-ticket"
            data-selected={selectedTicketId === ticket.ticketId ? 'true' : undefined}
            onClick={() => onOpen?.(ticket.ticketId)}
          >
            <span className="tzs-title">{ticket.title}</span>
            <StageBadge stage={ticket.stage} locale={locale} />
            {ticket.latestReport === undefined ? null : (
              <span className="tzs-report">
                {ticket.latestReport.state} ·{' '}
                <time dateTime={ticket.latestReport.at}>
                  {formatLocalInstant(ticket.latestReport.at, locale, timeZone)}
                </time>
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  )
}

/**
 * The attempts a ticket has had.
 *
 * An attempt with no `endedAt` is still running; one with an end and no report was interrupted,
 * which is why the two facts are shown side by side rather than as a status word.
 * @param props - the attempts and the language.
 */
export function AssignmentList({
  assignments,
  locale,
  timeZone,
}: Localised & { readonly assignments: readonly AssignmentView[] }) {
  if (assignments.length === 0) return null
  return (
    <section className="tzs-assignments">
      <h3>{label('assignments', locale)}</h3>
      <ul>
        {assignments.map(assignment => {
          const when = assignment.endedAt ?? assignment.startedAt
          return (
            <li key={assignment.assignmentId} data-state={assignment.state}>
              <span className="tzs-attempt">
                {label('attempt', locale)} {assignment.attempt}
              </span>
              <span className="tzs-state">{assignment.state}</span>
              <span className="tzs-when">
                {when === null ? '—' : <time dateTime={when}>{formatLocalInstant(when, locale, timeZone)}</time>}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/**
 * What the person has typed into this ticket.
 * @param props - the deliveries and the language.
 */
export function InputList({
  inputs,
  locale,
  timeZone,
}: Localised & { readonly inputs: readonly InputView[] }) {
  if (inputs.length === 0) return null
  return (
    <section className="tzs-inputs">
      <h3>{label('inputs', locale)}</h3>
      <ul>
        {inputs.map(input => (
          <li key={input.inputId} data-status={input.deliveryStatus}>
            <span className="tzs-when">
              <time dateTime={input.at}>{formatLocalInstant(input.at, locale, timeZone)}</time>
            </span>
            <span className="tzs-status">{input.deliveryStatus}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * One ticket, in full, with the buttons a person can press.
 *
 * The buttons are refused for an ended ticket rather than hidden: a person who opened the
 * detail before it ended should be told why the controls are inert, not watch them vanish.
 * @param props - the detail, the language, whether a write is in flight, and the callbacks.
 */
export function TicketDetailPanel({
  detail,
  locale,
  timeZone,
  busy,
  onDecide,
  onAnswer,
  onStop,
  onInput,
}: Localised & {
  readonly detail: TicketDetail
  readonly busy: boolean
  readonly onDecide?: (action: DecideAction, text?: string) => void
  readonly onAnswer?: (text: string) => void
  readonly onStop?: () => void
  readonly onInput?: (text: string) => void
}) {
  const ended = detail.stage.stage === 'ended'
  const answering = detail.stage.stage === 'person' && detail.stage.action === 'answer'
  const tzProps = timeZone === undefined ? {} : { timeZone }
  return (
    <article className="tzs-detail">
      <header>
        <h2>{detail.title}</h2>
        <StageBadge stage={detail.stage} locale={locale} />
      </header>
      <dl className="tzs-mandate">
        <dt>{label('outcome', locale)}</dt>
        <dd>{detail.outcome ?? '—'}</dd>
        <dt>{label('traceId', locale)}</dt>
        <dd>
          <code>{detail.traceId}</code>
        </dd>
      </dl>
      <AssignmentList assignments={detail.assignments} locale={locale} {...tzProps} />
      <InputList inputs={detail.inputs} locale={locale} {...tzProps} />
      <section className="tzs-actions">
        <button type="button" disabled={busy || ended} onClick={() => onDecide?.('accept')}>
          {label('actionAccept', locale)}
        </button>
        <button type="button" disabled={busy || ended} onClick={() => onDecide?.('rework')}>
          {label('actionRework', locale)}
        </button>
        <button type="button" disabled={busy || ended} onClick={() => onDecide?.('drop')}>
          {label('actionDrop', locale)}
        </button>
        <button type="button" disabled={busy || ended} onClick={() => onStop?.()}>
          {label('actionStop', locale)}
        </button>
      </section>
      <form
        className="tzs-reply"
        data-mode={answering ? 'answer' : 'input'}
        onSubmit={event => {
          event.preventDefault()
          const form = event.currentTarget
          const text = readReplyText(form)
          if (text.trim() !== '') {
            if (answering) {
              if (onAnswer !== undefined) onAnswer(text)
              else onDecide?.('answer', text)
            } else {
              onInput?.(text)
            }
          }
          form.reset()
        }}
      >
        <input name="text" placeholder={label('replyPlaceholder', locale)} disabled={busy || ended} />
        <button type="submit" disabled={busy || ended}>
          {label(answering ? 'actionAnswer' : 'actionSend', locale)}
        </button>
      </form>
    </article>
  )
}

/**
 * The three checks `/health` reports, each with the sentence a person can act on.
 * @param props - the health answer and the language.
 */
export function HealthBoard({ health, locale }: Localised & { readonly health: HealthResponse }) {
  return (
    <section className="tzs-health" data-status={health.status}>
      <h3>{health.status === 'ok' ? label('healthOk', locale) : label('healthDegraded', locale)}</h3>
      <ul>
        {health.checks.map(check => {
          const localizedStatus =
            check.status === 'ok'
              ? label('healthOk', locale)
              : check.status === 'degraded'
                ? label('healthDegraded', locale)
                : check.status === 'down'
                  ? label('healthDown', locale)
                  : check.status
          return (
            <li key={check.name} data-status={check.status}>
              <span className="tzs-check">{describeCheck(check.name, locale)}</span>
              <span className="tzs-status">{localizedStatus}</span>
              {check.detail === undefined ? null : <span className="tzs-detail-text">{check.detail}</span>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/**
 * The counts `/state` reports. No ticket ids, no message bodies — `§8.11` forbids a state
 * response from carrying another Origin's content, and a board that only shows numbers cannot.
 * @param props - the state answer and the language.
 */
export function StateBoard({ state, locale }: Localised & { readonly state: StateResponse }) {
  return (
    <section className="tzs-state">
      <dl>
        {Object.entries(state.tickets.byStage).map(([stage, count]) => (
          <div key={stage}>
            <dt>{describeStage({ stage: stage as TicketSummary['stage']['stage'] }, locale)}</dt>
            <dd>{count}</dd>
          </div>
        ))}
        <div>
          <dt>{label('queueDepth', locale)}</dt>
          <dd>{state.queueDepth}</dd>
        </div>
        <div>
          <dt>{label('effectsLabel', locale)}</dt>
          <dd>
            {state.effects.pending}/{state.effects.running}/{state.effects.failed}
          </dd>
        </div>
      </dl>
      {state.residuals.length === 0 ? null : (
        <ul className="tzs-residuals">
          {state.residuals.map(residual => (
            <li key={residual}>{residual}</li>
          ))}
        </ul>
      )}
    </section>
  )
}

/**
 * Findings, with the severity the watchdog assigned.
 * @param props - the findings and the language.
 */
export function FindingList({ findings, locale }: Localised & { readonly findings: readonly FindingView[] }) {
  if (findings.length === 0) return <p className="tzs-empty">{label('emptyFindings', locale)}</p>
  return (
    <ul className="tzs-findings">
      {findings.map(finding => (
        <li key={finding.findingId} data-severity={finding.severity} data-status={finding.status}>
          <span className="tzs-kind">{finding.kind}</span>
          <span className="tzs-severity">
            {label('severity', locale)}: {finding.severity}
          </span>
          <span className="tzs-count">
            {label('occurrences', locale)}: {finding.occurrenceCount}
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Live Coding Agent execution timeline & Git diff viewer (`GET /tickets/{id}/run-log` + SSE).
 */
export function RunTimeline({
  events,
  workspaceDir,
  provider,
  modelId,
  gitStatus,
  gitDiff,
  locale,
  timeZone,
  onRefresh,
}: Localised & {
  readonly events: readonly PanelTicketRunEvent[]
  readonly workspaceDir?: string
  readonly provider?: string
  readonly modelId?: string
  readonly gitStatus?: string
  readonly gitDiff?: string
  readonly onRefresh?: () => void
}) {
  return (
    <section className="tzs-run-timeline">
      <header className="tzs-run-timeline-header">
        <h3>{label('runTimeline', locale)}</h3>
        {onRefresh === undefined ? null : (
          <button type="button" className="tzs-secondary-btn" onClick={onRefresh}>
            {label('refreshRunLog', locale)}
          </button>
        )}
      </header>
      {workspaceDir === undefined && provider === undefined ? null : (
        <div className="tzs-run-meta">
          {workspaceDir === undefined ? null : (
            <span className="tzs-run-meta-pill">
              <strong>{label('workspaceDir', locale)}:</strong> <code>{workspaceDir}</code>
            </span>
          )}
          {provider === undefined || modelId === undefined ? null : (
            <span className="tzs-run-meta-pill">
              <strong>{label('selectModel', locale)}:</strong> <code>{provider}/{modelId}</code>
            </span>
          )}
        </div>
      )}
      {events.length === 0 ? (
        <p className="tzs-empty">{label('noEventsYet', locale)}</p>
      ) : (
        <ol className="tzs-event-list">
          {events.map((event) => {
            const payload = event.payload
            const text = typeof payload['text'] === 'string' ? payload['text'] : undefined
            const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : undefined
            const summary = typeof payload['summary'] === 'string' ? payload['summary'] : undefined
            const outputPreview =
              typeof payload['outputPreview'] === 'string' ? payload['outputPreview'] : undefined
            const errorText = typeof payload['error'] === 'string' ? payload['error'] : undefined
            return (
              <li key={event.seq} className={`tzs-event tzs-event-${event.kind}`} data-kind={event.kind}>
                <div className="tzs-event-head">
                  <span className="tzs-event-badge">{event.kind}</span>
                  {toolName === undefined ? null : <code className="tzs-tool-name">{toolName}</code>}
                  <span className="tzs-event-step">#{event.step}</span>
                  <time className="tzs-when" dateTime={event.at}>
                    {formatLocalInstant(event.at, locale, timeZone)}
                  </time>
                </div>
                {text === undefined ? null : <pre className="tzs-event-pre">{text}</pre>}
                {summary === undefined ? null : <p className="tzs-event-summary">{summary}</p>}
                {errorText === undefined ? null : <p className="tzs-event-error">{errorText}</p>}
                {outputPreview === undefined ? null : (
                  <details className="tzs-event-details">
                    <summary>{toolName ?? event.kind}</summary>
                    <pre className="tzs-event-pre">{outputPreview}</pre>
                  </details>
                )}
              </li>
            )
          })}
        </ol>
      )}
      <section className="tzs-git-diff">
        <h4>{label('gitDiff', locale)}</h4>
        {gitStatus !== undefined && gitStatus.trim().length > 0 ? (
          <pre className="tzs-event-pre">{gitStatus}</pre>
        ) : null}
        {gitDiff !== undefined && gitDiff.trim().length > 0 ? (
          <pre className="tzs-event-pre tzs-diff-pre">{gitDiff}</pre>
        ) : (
          <p className="tzs-empty">{label('noDiff', locale)}</p>
        )}
      </section>
    </section>
  )
}

/**
 * Pure form component for creating a new workspace-bound coding task (`POST /tasks`).
 */
export function TaskComposer({
  locale,
  logoSrc,
  workspaceDir,
  promptText,
  providers,
  models,
  selectedProvider,
  selectedModelId,
  maxSteps,
  busy,
  onWorkspaceChange,
  onPromptChange,
  onProviderChange,
  onModelChange,
  onMaxStepsChange,
  onPickDirectory,
  onSubmit,
}: Localised & {
  readonly logoSrc?: string
  readonly workspaceDir: string
  readonly promptText: string
  readonly providers: readonly PanelLlmProviderSummary[]
  readonly models: readonly PanelLlmModelSummary[]
  readonly selectedProvider: string
  readonly selectedModelId: string
  readonly maxSteps: number
  readonly busy: boolean
  readonly onWorkspaceChange: (value: string) => void
  readonly onPromptChange: (value: string) => void
  readonly onProviderChange: (provider: string) => void
  readonly onModelChange: (modelId: string) => void
  readonly onMaxStepsChange: (steps: number) => void
  readonly onPickDirectory?: () => void
  readonly onSubmit: () => void
}) {
  const providerModels = models.filter((m) => m.provider === selectedProvider)
  const activeModel = providerModels.find((m) => m.id === selectedModelId) ?? providerModels[0]
  const canSubmit = !busy && workspaceDir.trim().length > 0 && promptText.trim().length > 0

  return (
    <form
      className="tzs-task-composer"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSubmit) onSubmit()
      }}
    >
      <div className="tzs-hero-headline">
        {logoSrc === undefined ? null : (
          <img className="tzs-brand-avatar" src={logoSrc} alt="Tzs" width={36} height={36} />
        )}
        <h2>{label('heroHeadline', locale)}</h2>
        <span className="tzs-hero-badge">{label('navNewTask', locale)}</span>
      </div>

      <div className="tzs-hero-workspace-row">
        <label className="tzs-workspace-chip" htmlFor="tzs-workspace-dir">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M2 4.5C2 3.67 2.67 3 3.5 3H6.2L7.6 4.5H12.5C13.33 4.5 14 5.17 14 6V11.5C14 12.33 13.33 13 12.5 13H3.5C2.67 13 2 12.33 2 11.5V4.5Z"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
          </svg>
          <span>{label('workspaceDir', locale)}</span>
        </label>
        <input
          id="tzs-workspace-dir"
          className="tzs-workspace-input"
          name="workspaceDir"
          type="text"
          value={workspaceDir}
          onChange={(e) => {
            onWorkspaceChange(e.target.value)
          }}
          placeholder="my-java-fullstack-app"
          disabled={busy}
          required
        />
        {onPickDirectory === undefined ? null : (
          <button type="button" className="tzs-secondary-btn" disabled={busy} onClick={onPickDirectory}>
            {label('pickFolder', locale)}
          </button>
        )}
      </div>

      <div className="tzs-composer-card">
        <textarea
          id="tzs-task-prompt"
          className="tzs-composer-textarea"
          name="text"
          rows={3}
          value={promptText}
          disabled={busy}
          aria-label={label('taskPrompt', locale)}
          placeholder={label('taskPromptPlaceholder', locale)}
          onChange={(e) => {
            onPromptChange(e.target.value)
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canSubmit) {
              e.preventDefault()
              onSubmit()
            }
          }}
          required
        />

        <div className="tzs-composer-toolbar">
          <div className="tzs-composer-tools">
            {onPickDirectory === undefined ? null : (
              <button
                type="button"
                className="tzs-circle-tool-btn"
                title={label('pickFolder', locale)}
                aria-label={label('pickFolder', locale)}
                disabled={busy}
                onClick={onPickDirectory}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M8 3.5V12.5M3.5 8H12.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
            <label className="tzs-steps-chip" htmlFor="tzs-task-max-steps">
              <span>{label('maxSteps', locale)}</span>
              <input
                id="tzs-task-max-steps"
                type="number"
                min={1}
                max={100}
                value={maxSteps}
                disabled={busy}
                onChange={(e) => {
                  const parsed = Number(e.target.value)
                  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100) {
                    onMaxStepsChange(parsed)
                  }
                }}
              />
            </label>
          </div>

          <div className="tzs-composer-trailing">
            <select
              id="tzs-task-provider"
              className="tzs-pill-select"
              aria-label={label('selectProvider', locale)}
              value={selectedProvider}
              disabled={busy}
              onChange={(e) => {
                onProviderChange(e.target.value)
              }}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName} ({p.id})
                </option>
              ))}
            </select>

            <select
              id="tzs-task-model"
              className="tzs-pill-select"
              aria-label={label('selectModel', locale)}
              value={activeModel?.id ?? selectedModelId}
              disabled={busy}
              onChange={(e) => {
                onModelChange(e.target.value)
              }}
            >
              {providerModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.id})
                </option>
              ))}
            </select>

            <button
              type="submit"
              className="tzs-send-circle-btn"
              title={busy ? label('creatingTask', locale) : label('createTask', locale)}
              aria-label={busy ? label('creatingTask', locale) : label('createTask', locale)}
              disabled={!canSubmit}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 12.5V3.5M8 3.5L4 7.5M8 3.5L12 7.5"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {activeModel === undefined ? null : (
        <p className="tzs-model-meta">
          {label('contextWindow', locale)}: <code>{activeModel.contextWindow.toLocaleString()}</code> · maxOutput:{' '}
          <code>{activeModel.maxOutputTokens.toLocaleString()}</code>
        </p>
      )}
    </form>
  )
}

/**
 * Pure LLM provider switcher, WorkBuddy OAuth login, and Channel-Pack account pool manager.
 */
export function LlmSettingsPanel({
  locale,
  providers,
  models,
  defaultProvider,
  defaultModelId,
  pools,
  oauthRegion,
  oauthSession,
  oauthPoll,
  cpProvider,
  cpAccountId,
  cpNickname,
  cpSecret,
  busy,
  notice,
  onDefaultProviderChange,
  onDefaultModelChange,
  onSaveDefault,
  onProbePools,
  onOAuthRegionChange,
  onStartOAuth,
  onOpenExternal,
  onCpProviderChange,
  onCpAccountIdChange,
  onCpNicknameChange,
  onCpSecretChange,
  onAddCpAccount,
  onRemoveCpAccount,
}: Localised & {
  readonly providers: readonly PanelLlmProviderSummary[]
  readonly models: readonly PanelLlmModelSummary[]
  readonly defaultProvider: string
  readonly defaultModelId: string
  readonly pools: Readonly<Record<string, unknown>>
  readonly oauthRegion: 'cn' | 'global'
  readonly oauthSession?: PanelWorkBuddyOAuthStart
  readonly oauthPoll?: PanelWorkBuddyOAuthPoll
  readonly cpProvider: string
  readonly cpAccountId: string
  readonly cpNickname: string
  readonly cpSecret: string
  readonly busy: boolean
  readonly notice?: string
  readonly onDefaultProviderChange: (provider: string) => void
  readonly onDefaultModelChange: (modelId: string) => void
  readonly onSaveDefault: () => void
  readonly onProbePools: () => void
  readonly onOAuthRegionChange: (region: 'cn' | 'global') => void
  readonly onStartOAuth: () => void
  readonly onOpenExternal?: (url: string) => void
  readonly onCpProviderChange: (provider: string) => void
  readonly onCpAccountIdChange: (id: string) => void
  readonly onCpNicknameChange: (name: string) => void
  readonly onCpSecretChange: (secret: string) => void
  readonly onAddCpAccount: () => void
  readonly onRemoveCpAccount: (provider: string, accountId: string) => void
}) {
  const defaultModels = models.filter((m) => m.provider === defaultProvider)
  const poolEntries = Object.entries(pools)

  return (
    <div className="tzs-llm-settings">
      <header className="tzs-section-header">
        <h2>{label('llmSettingsTitle', locale)}</h2>
        <button type="button" className="tzs-secondary-btn" disabled={busy} onClick={onProbePools}>
          {label('probePools', locale)}
        </button>
      </header>

      {notice === undefined ? null : <p className="tzs-notice">{notice}</p>}

      <section className="tzs-card">
        <h3>{label('defaultModelTitle', locale)}</h3>
        <div className="tzs-field-grid">
          <div className="tzs-field">
            <label htmlFor="tzs-def-provider">{label('selectProvider', locale)}</label>
            <select
              id="tzs-def-provider"
              value={defaultProvider}
              disabled={busy}
              onChange={(e) => {
                onDefaultProviderChange(e.target.value)
              }}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName} ({p.id})
                </option>
              ))}
            </select>
          </div>
          <div className="tzs-field">
            <label htmlFor="tzs-def-model">{label('selectModel', locale)}</label>
            <select
              id="tzs-def-model"
              value={defaultModelId}
              disabled={busy}
              onChange={(e) => {
                onDefaultModelChange(e.target.value)
              }}
            >
              {defaultModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName} ({m.id})
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="tzs-actions">
          <button type="button" className="tzs-primary-btn" disabled={busy} onClick={onSaveDefault}>
            {label('saveDefaultModel', locale)}
          </button>
        </div>
      </section>

      <section className="tzs-card">
        <h3>{label('poolSummaryTitle', locale)}</h3>
        <ul className="tzs-pool-grid">
          {poolEntries.map(([poolKey, raw]) => {
            const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
            const usable =
              typeof obj['usableAccounts'] === 'number'
                ? obj['usableAccounts']
                : typeof obj['usableCount'] === 'number'
                  ? obj['usableCount']
                  : 0
            const total =
              typeof obj['totalAccounts'] === 'number'
                ? obj['totalAccounts']
                : typeof obj['memberCount'] === 'number'
                  ? obj['memberCount']
                  : 0
            const accounts = Array.isArray(obj['accounts'])
              ? (obj['accounts'] as ReadonlyArray<Record<string, unknown>>)
              : []
            return (
              <li key={poolKey} className="tzs-pool-card">
                <div className="tzs-pool-head">
                  <span className="tzs-pool-identity">
                    <span className="tzs-credential-dot" data-ok={usable > 0 ? 'true' : 'false'} aria-hidden="true" />
                    <strong>{poolKey}</strong>
                  </span>
                  <span>
                    {label('poolUsable', locale)}: {usable} / {label('poolTotal', locale)}: {total}
                  </span>
                </div>
                {accounts.length === 0 ? null : (
                  <ul className="tzs-pool-accounts">
                    {accounts.map((acc) => {
                      const accId = typeof acc['id'] === 'string' ? acc['id'] : ''
                      const nick = typeof acc['nickname'] === 'string' ? acc['nickname'] : accId
                      if (accId === '') return null
                      return (
                        <li key={accId}>
                          <span>{nick}</span>
                          {['qoder', 'qodercn', 'trae', 'zcode'].includes(poolKey) ? (
                            <button
                              type="button"
                              className="tzs-danger-btn"
                              disabled={busy}
                              onClick={() => {
                                onRemoveCpAccount(poolKey, accId)
                              }}
                            >
                              {label('removeAccount', locale)}
                            </button>
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      </section>

      <section className="tzs-card">
        <h3>{label('workbuddyLoginTitle', locale)}</h3>
        <div className="tzs-input-row">
          <select
            value={oauthRegion}
            disabled={busy}
            onChange={(e) => {
              onOAuthRegionChange(e.target.value === 'global' ? 'global' : 'cn')
            }}
          >
            <option value="cn">{label('workbuddyRegionCn', locale)}</option>
            <option value="global">{label('workbuddyRegionGlobal', locale)}</option>
          </select>
          <button type="button" className="tzs-primary-btn" disabled={busy} onClick={onStartOAuth}>
            {label('startQrLogin', locale)}
          </button>
        </div>
        {oauthSession === undefined ? null : (
          <div className="tzs-oauth-box">
            <p>
              <a
                href={oauthSession.authUrl}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  if (onOpenExternal !== undefined) {
                    e.preventDefault()
                    onOpenExternal(oauthSession.authUrl)
                  }
                }}
              >
                {label('openLoginUrl', locale)}
              </a>
            </p>
            <code className="tzs-oauth-url">{oauthSession.authUrl}</code>
            {oauthPoll === undefined || !oauthPoll.done ? (
              <p className="tzs-hint">{label('oauthPending', locale)}</p>
            ) : oauthPoll.status === 'authenticated' ? (
              <p className="tzs-success">{label('oauthSuccess', locale)}</p>
            ) : (
              <p className="tzs-event-error">{oauthPoll.error ?? oauthPoll.status}</p>
            )}
          </div>
        )}
      </section>

      <section className="tzs-card">
        <h3>{label('channelPackTitle', locale)}</h3>
        <form
          className="tzs-cp-form"
          onSubmit={(e) => {
            e.preventDefault()
            onAddCpAccount()
          }}
        >
          <div className="tzs-field-grid">
            <div className="tzs-field">
              <label htmlFor="tzs-cp-provider">{label('selectProvider', locale)}</label>
              <select
                id="tzs-cp-provider"
                value={cpProvider}
                disabled={busy}
                onChange={(e) => {
                  onCpProviderChange(e.target.value)
                }}
              >
                <option value="qoder">qoder</option>
                <option value="qodercn">qodercn</option>
                <option value="trae">trae</option>
                <option value="zcode">zcode</option>
              </select>
            </div>
            <div className="tzs-field">
              <label htmlFor="tzs-cp-id">{label('accountIdLabel', locale)}</label>
              <input
                id="tzs-cp-id"
                type="text"
                value={cpAccountId}
                disabled={busy}
                onChange={(e) => {
                  onCpAccountIdChange(e.target.value)
                }}
                required
              />
            </div>
            <div className="tzs-field">
              <label htmlFor="tzs-cp-nick">{label('accountNicknameLabel', locale)}</label>
              <input
                id="tzs-cp-nick"
                type="text"
                value={cpNickname}
                disabled={busy}
                onChange={(e) => {
                  onCpNicknameChange(e.target.value)
                }}
              />
            </div>
            <div className="tzs-field">
              <label htmlFor="tzs-cp-secret">{label('credentialFieldLabel', locale)}</label>
              <input
                id="tzs-cp-secret"
                type="password"
                value={cpSecret}
                disabled={busy}
                onChange={(e) => {
                  onCpSecretChange(e.target.value)
                }}
                required
              />
            </div>
          </div>
          <div className="tzs-actions">
            <button
              type="submit"
              className="tzs-primary-btn"
              disabled={busy || cpAccountId.trim().length === 0 || cpSecret.trim().length === 0}
            >
              {label('addAccount', locale)}
            </button>
          </div>
        </form>
      </section>
    </div>
  )
}

/**
 * One `shortcut:` row, as the ledger draws it.
 *
 * Declared here rather than imported: the panel's only dependency is
 * `@tzs/contracts`, and the shape is four fields. The producing side
 * (`@tzs/agent-tool-presentation/report`) is structurally identical, so the two
 * still meet without a build edge between them.
 */
export interface WorkReportShortcutView {
  readonly relPath: string
  readonly line: number
  readonly text: string
}

/** The three fixed blocks and the ledger, as the panel receives them. */
export interface WorkReportView {
  readonly skipped: readonly string[]
  readonly unverified: readonly string[]
  readonly risks: readonly string[]
  readonly editedWithoutValidation: boolean
  readonly editedFiles: number
  readonly shortcuts: readonly WorkReportShortcutView[]
  readonly truncated: boolean
}

/**
 * What a turn did, in the three blocks ponytail used to ask the model to write.
 *
 * The blocks are always drawn, empty or not: a structure that vanishes when it
 * has nothing to say is a structure nobody learns to trust. When the turn edited
 * files and proved nothing, the unverified block says so whether or not the model
 * mentioned it.
 * @param props - the report, the language, and how many ledger rows to show.
 */
export function WorkReportPanel({
  report,
  locale,
  ledgerRows = 50,
}: Localised & {
  readonly report: WorkReportView
  readonly ledgerRows?: number
}) {
  const rows = report.shortcuts.slice(0, Math.max(0, ledgerRows))
  const hidden = report.shortcuts.length - rows.length
  const block = (title: string, items: readonly string[], empty: boolean, extra?: ReactNode) => (
    <section className="tzs-report-block" data-block={title}>
      <h4>{title}</h4>
      {items.length === 0 ? null : (
        <ul>
          {items.map(item => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      )}
      {empty ? <p className="tzs-empty">{label('reportEmpty', locale)}</p> : null}
      {extra}
    </section>
  )
  const reminder = report.editedWithoutValidation ? (
    <p className="tzs-report-warning" role="note">
      {label('reportUnverifiedReminder', locale, { files: report.editedFiles })}
    </p>
  ) : undefined
  return (
    <section className="tzs-work-report">
      {block(label('reportSkipped', locale), report.skipped, report.skipped.length === 0)}
      {block(
        label('reportUnverified', locale),
        report.unverified,
        report.unverified.length === 0 && reminder === undefined,
        reminder,
      )}
      {block(label('reportRisks', locale), report.risks, report.risks.length === 0)}
      <section className="tzs-report-ledger">
        <h4>{label('reportShortcuts', locale)}</h4>
        {rows.length === 0 ? (
          <p className="tzs-empty">{label('reportShortcutsEmpty', locale)}</p>
        ) : (
          <ul>
            {rows.map(row => (
              <li key={`${row.relPath}:${row.line}:${row.text}`}>
                <code>
                  {row.relPath}:{row.line}
                </code>{' '}
                {row.text}
              </li>
            ))}
          </ul>
        )}
        {hidden > 0 ? <p className="tzs-more">{label('reportMore', locale, { count: hidden })}</p> : null}
        {report.truncated ? (
          <p className="tzs-more">{label('reportTruncated', locale, { rows: report.shortcuts.length })}</p>
        ) : null}
      </section>
    </section>
  )
}
