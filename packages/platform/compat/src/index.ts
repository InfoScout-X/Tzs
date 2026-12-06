/**
 * `@tzs/compat` — DSH 0.2.2-rc.5 plugin compatibility layer (`§2.1 #3/#8/#12`, `§7.1`, `§8.10`, `07`, `10 §3`).
 *
 * Exports the locked baseline catalog, explicit degraded shims for stripped DSH services,
 * plugin permission declarations and runtime guard, compatibility preflight evaluator,
 * and the `§8.10 POST /plugins/install` coordinator.
 * @module @tzs/compat
 */

export {
  BANNED_CLIENT_UI_PRIMITIVES,
  BASELINE_SERVICES,
  BASELINE_SERVICE_SET,
  CORDIS_BASELINE_VERSION,
  DSH_BASELINE_VERSION,
  RESERVED_APIS,
  STRIPPED_DSH_SERVICES,
  STRIPPED_DSH_SERVICE_SET,
  isBaselineService,
  isReservedApi,
  isStrippedDshService,
  type BaselineServiceName,
  type ReservedApiPattern,
  type StrippedDshServiceName,
} from './baseline.ts'

export {
  LocalCredentialsShim,
  LocalTelemetryShim,
  MARKETPLACE_STRIPPED_REASON,
  MarketplaceShim,
  createStrippedServiceShims,
  type LocalCredentialRecord,
  type LocalCredentialStore,
  type LocalCredentialsShimOptions,
  type LocalCredentialsStatus,
  type LocalTelemetryEvent,
  type LocalTelemetryRecordResult,
  type LocalTelemetryShimOptions,
  type LocalTelemetrySink,
  type MarketplaceUnavailableResult,
  type ShimDescriptor,
  type StrippedServiceShims,
} from './shims.ts'

export {
  PluginPermissionError,
  PluginPermissionsSchema,
  SENSITIVE_SERVICES,
  assertPluginPermission,
  checkPluginPermission,
  parsePluginPermissions,
  requiresInstallApproval,
  type PermissionCheckRequest,
  type PermissionCheckResult,
  type PluginFsPermissions,
  type PluginNetPermissions,
  type PluginPermissions,
  type SensitiveService,
} from './permissions.ts'

export {
  COMPAT_LEVELS,
  assertCompatible,
  evaluateCompatibility,
  type CompatCandidate,
  type CompatEvaluationResult,
  type CompatIssue,
  type CompatIssueCode,
  type CompatLevel,
} from './preflight.ts'

export {
  PluginInstaller,
  buildCompatCandidate,
  createPluginInstallHandler,
  validatePluginSpec,
  type CompatPluginInstallHandler,
  type InstallRecord,
  type InstallRecordStatus,
  type InstallablePluginManifest,
  type PackageManifestResolver,
  type PluginInstallHandlerContext,
  type PluginInstallerOptions,
  type ResolvedPluginPackage,
} from './installer.ts'

export {
  compareSemVer,
  isValidSemVerRange,
  parseSemVer,
  satisfiesSemVer,
  type ParsedSemVer,
} from './semver.ts'

export {
  DSH_TO_TZS_PACKAGE_ALIASES,
  installDshModuleAliasHook,
  resolveDshPackageAlias,
  type DshModuleAliasHookOptions,
} from './module-aliases.ts'

export {
  describePluginIntegrityFailure,
  verifyPluginPackageIntegrity,
  type PluginIntegrityIssue,
  type PluginIntegrityReport,
} from './integrity.ts'

export {
  EXTERNAL_PLUGIN_STATES,
  ExternalPluginHostLoader,
  PluginWebServerService,
  resolvePluginEntrypoints,
  type ExternalPluginHostLoaderOptions,
  type ExternalPluginState,
  type LoadExternalPluginOptions,
  type LoadedExternalPluginRecord,
  type PluginWebRoute,
  type ResolvedPluginEntrypoints,
} from './host-loader.ts'

export {
  BundleManagementUnavailableError,
  DEFAULT_PROFILE_LOCK_STALE_MS,
  DEFAULT_PROFILE_LOCK_WAIT_MS,
  OPERATION_LOG_SCHEMA_VERSION,
  OPERATION_PHASES,
  OperationLogSchema,
  OperationRecordSchema,
  RETENTION_MS,
  BundleInstaller,
  captureSnapshot,
  createEmptyOperationsLog,
  isTerminalPhase,
  openAndValidateOperationsLog,
  operationSnapshotDir,
  operationsLogPath,
  readOperationsLog,
  readSnapshotManifest,
  reconcileOnBoot,
  writeOperationsLog,
  type BootReconciliation,
  type BundleApprovalDecision,
  type BundleHealthSummary,
  type BundleInstallRequest,
  type BundleInstallerOptions,
  type BundleListResult,
  type BundlePermissionResolver,
  type BundleReply,
  type BundleRequestContext,
  type BundleRow,
  type DiagnosticOptions,
  type ManagementUnavailable,
  type OpenOptions,
  type OpenedOperationsLog,
  type OperationLogDiagnostic,
  type OperationLogDiagnosticSink,
  type OperationPhase,
  type PendingRecovery,
  type ProfileLockOptions,
  type ProfileOperationRecord,
  type ProfileOperationsLog,
  type ReconcileOptions,
  type SnapshotFileEntry,
  type SnapshotManifest,
  type WriteOptions,
} from './bundle-installer.ts'

export {
  mountModHooks,
  redactSetting,
  type ModCommandDefinition,
  type ModEntry,
  type ModHook,
  type ModHookMount,
  type ModHookPorts,
  type ModHost,
  type ModProcessPort,
  type ModPromptPort,
  type ModRegistrar,
  type ModSettingsPort,
  type ModWorkspaceGuardPort,
} from './mod-hook-bridge.ts'
