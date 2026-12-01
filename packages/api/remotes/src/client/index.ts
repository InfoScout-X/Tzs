/** Platform-neutral assembly of generated Host Remote contributions. */

import type { Context } from '@tzs/cordis'
import productAnalyticsRemote from '@tzs/client-product-analytics/remote'
export type {} from '@tzs/client-product-analytics/remote'
import agentPresetsRemote from '@tzs/agent-preset-registry/remote'
import userQuestionsRemote from '@tzs/user-questions/remote'
import commandsRemote from '@tzs/commands/remote'
import agentTeamsRemote from '@tzs/agent-team/remote'
export type {} from '@tzs/agent-team/remote'
import accountRemote from '@tzs/deepseek-account/remote'
import settingsControllerRemote from '@tzs/api-settings-controller/remote'
import officeKitRemote from '@tzs/office-kit/remote'
import goalsRemote from '@tzs/goal/remote'
import scheduleRemote from '@tzs/schedule/remote'
import llmRemote from '@tzs/llm/remote'
import dynamicRemote from '@tzs/cordis-host-runner/remote'
import pluginManagerRemote from '@tzs/plugin-manager/remote'
import mcpManagerRemote from '@tzs/mcp-manager/remote'
import toolResultsRemote from '@tzs/client-ui-trajectory/remote'
import pluginRegistryProbeRemote from '@tzs/client-ui-plugin-manager/remote'
import connectorAccountsRemote from '@tzs/client-ui-connector-account/remote'
import pluginMarketRemote from '@tzs/plugin-market/remote'
import pluginInventoryRemote from '@tzs/host-plugin-inventory/remote'
import messageFeedbackRemote from '@tzs/message-feedback/remote'
import permissionPresetsRemote from '@tzs/permission-presets/remote'
import sessionFeedbackRemote from '@tzs/command-feedback/remote'
import fileUploadsRemote from '@tzs/client-file-upload/remote'
import sessionReferencesRemote from '@tzs/session-reference/remote'
import subagentsRemote from '@tzs/subagent/remote'
import sessionStatusRemote from '@tzs/client-ui-session-status/remote'
export type {} from '@tzs/client-ui-session-status/remote'
import sessionRemote from '@tzs/api-session-controller/remote'
import jobRemote from '@tzs/api-job-controller/remote'
import workspaceRemote from '@tzs/api-workspace-controller/remote'
import terminalRemote from '@tzs/api-terminal-controller/remote'
import workspaceFilesRemote from '@tzs/api-workspace-files/remote'
import webRemote from '@tzs/web/remote'
import type { ClientRemote } from '@tzs/api-gateway/client'

export type { ClientRemote } from '@tzs/api-gateway/client'
export type {
  BundleDetail, BundleInfo, BundleRowInfo, ChangeResult, IncompatiblePlugin, InspectOptions, InstallBundleOptions, InstallSpecKind,
  ManagementError, PackageResult,
  PluginChange, PluginEntryId, PluginInfo, PluginInspectProblem, PluginInstallCancellation, PluginInstallFailureKind,
  PluginInstallLogChunk, PluginInstallProgress, PluginInstallRequestId, PluginRegistries, PluginSpecInspection,
  PluginUpdateProgress, PluginUpdateResult, PluginUpdateStep, PluginVersion, PluginVersionList, RegistryAttempt,
  ReadOnlyReason, Registry, RestartReason,
} from '@tzs/plugin-manager/types'
export type { McpManagedServerStatus, McpManagedServerView } from '@tzs/mcp-manager/types'
export type {} from '@tzs/plugin-manager/remote'
export type {} from '@tzs/mcp-manager/remote'
export type {} from '@tzs/client-ui-plugin-manager/remote'
export type {} from '@tzs/client-ui-connector-account/remote'
export type {} from '@tzs/client-ui-trajectory/remote'
export type {} from '@tzs/plugin-market/remote'
export type {
  MarketCompatibility, MarketIndexSummary, MarketInstallation, MarketInstallationStatus, MarketListingEntry, MarketListingVersion,
  MarketQuery, MarketSearchResult, MarketSort, PluginDetail, PluginDetailDocumentId, PluginDetailOrigin,
} from '@tzs/plugin-market/types'
export type { PluginInventorySnapshot } from '@tzs/host-plugin-inventory/types'
export type {} from '@tzs/agent-preset-registry/remote'
export type {} from '@tzs/user-questions/remote'
export type {} from '@tzs/commands/remote'
export type {} from '@tzs/web/remote'
export type {} from '@tzs/api-settings-controller/remote'
export type {} from '@tzs/deepseek-account/remote'
export type {} from '@tzs/goal/remote'
export type {} from '@tzs/schedule/remote'
export type {} from '@tzs/office-kit/remote'
export type {} from '@tzs/llm/remote'
export type {} from '@tzs/host-plugin-inventory/remote'
export type {} from '@tzs/message-feedback/remote'
export type {} from '@tzs/permission-presets/remote'
export type {} from '@tzs/command-feedback/remote'
export type {} from '@tzs/client-file-upload/remote'
export type {} from '@tzs/session-reference/remote'
export type {} from '@tzs/subagent/remote'
export type * from '@tzs/subagent/client'
export type {} from '@tzs/api-session-controller/remote'
export type * from '@tzs/api-session-controller/types'
export type {} from '@tzs/api-job-controller/remote'
export type * from '@tzs/api-job-controller/types'
export type {} from '@tzs/api-workspace-controller/remote'
export type * from '@tzs/api-workspace-controller/types'
export type {} from '@tzs/api-workspace-files/remote'
export type * from '@tzs/api-workspace-files/types'
export type {} from '@tzs/api-terminal-controller/remote'
export type * from '@tzs/api-terminal-controller/types'
// The forwarded-event allowlist's selection seat: without it in the consumer's
// compilation face `TypertRemoteEvent` is `never` and every `$on` call fails.
export type { ApiRemoteForwardedEvent } from '../types.ts'
// The owner packages' client-safe `./types` exports supply the `Events`
// signatures `$on` hands to a listener, so a consumer reads the very
// declaration the Host emits rather than a flattened restatement of it.
export type {} from '@tzs/commands/types'
export type {} from '@tzs/web/types'
export type {} from '@tzs/cordis-host-runner/types'
export type {} from '@tzs/credentials/types'
export type {} from '@tzs/llm/types'
export type {} from '@tzs/agent-preset-registry/types'
export type {} from '@tzs/permission-presets/types'
export type {} from '@tzs/settings/types'
export type {} from '@tzs/user-approval/types'
export type {} from '@tzs/user-questions/types'
export type {} from '@tzs/api-session-controller/types'

/**
 * The carrier's Client-facing types, re-exported so a business package names one
 * assembly package instead of both this facade and the Connection plugin. Type-only:
 * the carrier's runtime values stay behind their own module edge.
 */
export type {
  ConnectionHandle, ConnectionSinks, ContentBlock,
  MessageId,
  RpcId, RpcRequest, RpcResponse, RpcResult, SessionId,
  StreamChunk,
} from '@tzs/client-connection/client'
export type {} from '@tzs/api-gateway/client'
export type {} from '@tzs/cordis-host-runner/remote'

// The payload vocabulary of the selected namespaces, re-exported so a Client
// contribution can name what it sends and receives without importing a Host
// package: this assembly is the one place both planes legitimately meet.
export type {
  ApprovalRequestId,
  CordisHalfState,
  CordisDynamicPackageId,
  CordisDynamicPluginId,
  CordisDynamicPluginRunId,
  CordisDynamicRunMode,
  CordisInspectMethodManifest,
  CordisInspectPlatform,
  CordisInspectProviderManifest,
  CordisInspectProviderView,
  CordisInspectQueryRequest,
  CordisInspectQueryResolution,
  CordisInspectQueryResolved,
  CordisInspectRequestId,
  CordisInspectResolveAck,
  CordisRunDiagnostic,
  CordisRunStatus,
  DynamicCordisClientSource,
  DynamicCordisHostHalfResult,
  DynamicCordisInventoryRow,
  DynamicCordisInvokeResult,
  DynamicCordisPackage,
  DynamicCordisRequestResolved,
  DynamicCordisResolveAck,
  DynamicCordisRetracted,
  DynamicCordisRunRequest,
  DynamicCordisRunResolution,
  DynamicCordisRunAttempt,
  DynamicCordisRunResponse,
  DynamicCordisStopResponse,
  DynamicCordisUndefineReceipt,
  RequestRunOutcome,
} from '@tzs/cordis-host-runner/types'
// Credential state vocabulary for the credentials namespace (values never ride it).
export type { CredentialInfo } from '@tzs/credentials/types'
// Redacted namespace vocabulary for the settings namespace (secrets never ride
// it). It travels with its seam, whose `./types` the Client face already reads.
export type {
  SettingsDescribeValue, SettingsNamespaceView, SettingsPathOpView, SettingsSecretView,
} from '@tzs/settings/types'
// Provider registry and discovery vocabulary for the llm namespace.
export type {
  LlmConfigurableProvider, LlmDiscoveredModel,
  LlmModelDiscoveryRequest, LlmNativeAuth, LlmProviderInfo,
} from '@tzs/llm/types'
// Reference-discovery result vocabulary for the fileReferences and
// sessionReferenceResolver namespaces.
export type { FileReferenceCandidate } from '@tzs/file-reference/types'
export type { SessionReferenceMentionCandidate } from '@tzs/session-reference/types'

// The Remote failure vocabulary, re-exported so business packages keep naming
// this assembly alone. Types only: a value export would make spec imports load
// this module's owner /remote artifacts; specs take RemoteError from
// dsh-client-test-runtime instead.
export type {
  RemoteErrorCode, RemoteErrorDetailsMap, RemoteFailure, RemoteResult,
} from '@tzs/typert-protocol'
export type { RemoteHostFacts } from '@tzs/api-gateway/client'

declare module '@tzs/cordis' {
  interface Context {
    /** Generated Remote namespaces selected by this Client assembly. */
    remote: ClientRemote
  }
}

/** Required service: the typed Client Remote contribution mount. */
export const inject = ['remote']

/**
 * Mount the Host capabilities explicitly selected for this Client assembly.
 * @param ctx - Client Cordis root carrying the typed API service.
 * @returns disposer after every selected Remote namespace is ready.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  const disposers: Array<() => Promise<void>> = []
  try {
    for (const contribution of [
      productAnalyticsRemote, agentPresetsRemote, commandsRemote, agentTeamsRemote, settingsControllerRemote, accountRemote,
      goalsRemote, llmRemote, dynamicRemote, scheduleRemote,
      pluginInventoryRemote, pluginManagerRemote, mcpManagerRemote, pluginMarketRemote, pluginRegistryProbeRemote,
      connectorAccountsRemote,
      toolResultsRemote,
      messageFeedbackRemote, sessionFeedbackRemote,
      fileUploadsRemote, sessionReferencesRemote,
      permissionPresetsRemote, subagentsRemote, sessionRemote, sessionStatusRemote, jobRemote,
      workspaceRemote, workspaceFilesRemote, terminalRemote,
      officeKitRemote, userQuestionsRemote, webRemote,
    ]) {
      disposers.push(await ctx.remote.$mount(contribution))
    }
  } catch (error) {
    for (const dispose of disposers.reverse()) await dispose()
    throw error
  }
  // Unwound in reverse mount order, so a namespace never outlives one mounted
  // after it.
  return async () => {
    for (const dispose of disposers.reverse()) await dispose()
  }
}
