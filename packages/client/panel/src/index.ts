/**
 * The panel base: a typed client for `§8`, the copy that turns codes into sentences, the rules
 * that decide what a click means, and the pure components that draw the result.
 *
 * Nothing in here imports `electron` or reaches for the filesystem. The Shell hands the panel an
 * origin and a token (`§8.13`) and the panel speaks HTTP from there, which is what lets every
 * piece below be tested by a plain Node process.
 * @module @tzs/panel
 */

export {
  PanelError,
  PanelClient,
  READ_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  WRITE_TIMEOUT_MS,
  commandKey,
  type DecideAction,
  type DecideArguments,
  type FetchLike,
  type PanelAddChannelPackAccountInput,
  type PanelChannelPackAccountSummary,
  type PanelClientOptions,
  type PanelCreateTaskInput,
  type PanelCreateTaskResponse,
  type PanelLlmDefaultSelection,
  type PanelLlmModelQuery,
  type PanelLlmModelSummary,
  type PanelLlmProviderSummary,
  type PanelTicketRunEvent,
  type PanelTicketRunLogResponse,
  type PanelWorkBuddyOAuthPoll,
  type PanelWorkBuddyOAuthStart,
} from './client.ts'

export { LOCALES, describeCheck, describeError, describeStage, label, type Locale } from './copy.ts'

export { needPerson, oldestFirst, personCount, personQueue } from './order.ts'

export {
  INITIAL,
  errorOf,
  isIdle,
  isLoading,
  reduce,
  valueOf,
  type Loaded,
  type PanelEvent,
  type PanelState,
} from './store.ts'

export {
  loadDetail,
  loadHealth,
  loadState,
  loadTickets,
  runWrite,
  submitDecision,
  submitInput,
  submitStop,
  type ControllerDeps,
  type WriteOutcome,
} from './controller.ts'

export {
  AssignmentList,
  ErrorNote,
  FindingList,
  HealthBoard,
  InputList,
  LlmSettingsPanel,
  RunTimeline,
  StageBadge,
  StateBoard,
  Slot,
  TaskComposer,
  TicketDetailPanel,
  TicketList,
  WorkReportPanel,
  formatLocalInstant,
  type Localised,
  type WorkReportShortcutView,
  type WorkReportView,
} from './components.tsx'

export { usePanel, type Panel } from './usePanel.ts'
