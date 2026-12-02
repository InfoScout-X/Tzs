/**
 * `@tzs/sources` — trigger sources, multi-channel outbox transport, and external CLI agent probing.
 *
 * Each source wraps the same narrow `EngineForSources` contract (`§8.12`) and adds what its
 * channel needs: `local` mints ids, GitHub reconciles pull requests around a CLI that may be
 * missing, and Feishu answers in the thread's own language (`Line 8`). {@link ChannelOutboxTransport}
 * routes durable outbound messages across `'local'`, `'github'`, and `'feishu'` while enforcing
 * `§9.6` minimal attention, and {@link ExternalAgentRegistry} probes optional external CLI agent
 * providers without blocking local workers (`§5.1`, `§11.4`, Sample H).
 * @module @tzs/sources
 */
export {
  LocalSource,
  deriveIdempotencyKey,
  type LocalSender,
  type LocalSourceOptions,
  type LocalTriggerParams,
} from './local.ts'
export {
  GITHUB_DEGRADED_DETAIL,
  GITHUB_HEALTH_CHECK,
  GitHubSource,
  NodeGhCliPort,
  SourceCliError,
  githubPrThreadKey,
  type GhCliPort,
  type GhCliProbeResult,
  type GitHubComment,
  type GitHubCommentReceipt,
  type GitHubCreatePrParams,
  type GitHubFollowsDoneResult,
  type GitHubIntakeOptions,
  type GitHubPollResult,
  type GitHubPrBinding,
  type GitHubPrFilter,
  type GitHubPrReconcileResult,
  type GitHubPullRequest,
  type GitHubSourceOptions,
  type GitHubSourceStatus,
  type NodeGhCliPortOptions,
  type SourceCliFailure,
} from './github.ts'
export {
  FEISHU_DEGRADED_DETAIL,
  FEISHU_HEALTH_CHECK,
  FeishuAuthorizationError,
  FeishuSource,
  NodeLarkCliPort,
  detectThreadLanguage,
  feishuTopicThreadKey,
  resolveThreadLanguageText,
  type FeishuIntakeOptions,
  type FeishuPollResult,
  type FeishuReplyOptions,
  type FeishuReplyResult,
  type FeishuSourceOptions,
  type FeishuSourceStatus,
  type FeishuTopicMessage,
  type LarkCliPort,
  type LarkCliProbeResult,
  type LarkReplyReceipt,
  type LocalizedReplyText,
  type NodeLarkCliPortOptions,
} from './feishu.ts'
export {
  deliverFeishuCard,
  feishuCallbackCardId,
  parseFeishuCardCallback,
  renderFeishuCardV2,
  type FeishuCard,
  type FeishuCardAction,
  type FeishuCardCliPort,
} from './feishu-card.ts'
export {
  ChannelOutboxTransport,
  SUPPRESSED_NOTICE_RECEIPT,
  evaluateOutboxNotification,
  extractNoticeInput,
  resolveChannelKind,
  type ChannelKind,
  type ChannelNotificationDecision,
  type ChannelOutboxTransportOptions,
  type ChannelSender,
} from './channels.ts'
export {
  EXTERNAL_AGENT_HEALTH_PREFIX,
  ExternalAgentRegistry,
  probeExternalAgentBinary,
  type ExternalAgentProbe,
  type ExternalAgentProbeOutcome,
  type ExternalAgentProviderSpec,
  type ExternalAgentRegistryOptions,
  type ExternalAgentStatus,
} from './external-agents.ts'
