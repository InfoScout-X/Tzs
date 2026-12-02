/**
 * 复用形态: F5 | 来源: TZS-SPEC-34 handbook-v03/03-ARCHITECTURE-AND-CODE-ORG.md:103-186
 * Shared Wave 0 contracts for S23–S34. Persisted and transport shapes use only built-in TypeScript types.
 */

/** S23: Turn-level workspace checkpoints. */
export interface TurnCheckpointPort {
  beginTurn(sessionId: string, turnSeq: number, workspaceRoot: string): Promise<string>
  captureBeforeEdit(checkpointId: string, filePaths: readonly string[]): Promise<void>
  commitTurn(checkpointId: string): Promise<TurnCheckpointManifest>
  rollback(
    sessionId: string,
    targetTurnSeq: number,
    opts?: { files?: readonly string[]; force?: boolean },
  ): Promise<RollbackOutcome>
  redo(sessionId: string, checkpointId: string): Promise<RollbackOutcome>
}

export interface TurnCheckpointManifest {
  readonly checkpointId: string
  readonly sessionId: string
  readonly turnSeq: number
  readonly workspaceRoot: string
  readonly createdAt: string
  readonly entries: readonly { path: string; preHash: string | null; postHash: string | null; binary: boolean }[]
}

export interface RollbackOutcome {
  readonly restoredFiles: readonly string[]
  readonly deletedFiles: readonly string[]
  readonly conflicts: readonly { path: string; reason: 'modified-externally' }[]
  readonly undoCheckpointId: string
}

/** S24: OS-backed sealing. The backend exchanges the serialized envelope. */
export interface OsSealBackend {
  readonly kind: SealedCredentialEnvelope['backend'] | 'unavailable'
  isAvailable(): Promise<boolean>
  seal(plaintextUtf8: string): Promise<string>
  unseal(envelopeJson: string): Promise<string>
}

export type OsSealPolicyMode = 'strict' | 'warn-plaintext'

export interface SealedCredentialEnvelope {
  readonly format: 'tzs-os-sealed/v1'
  readonly backend: 'electron-safe-storage' | 'win32-dpapi'
  readonly keyScope: string
  readonly payloadBase64: string
  readonly sealedAt: string
}

/** S25: Provider cooldown and request capability requirements. */
export interface ProviderHealthState {
  readonly providerId: string
  readonly modelId: string
  readonly status: 'healthy' | 'cooldown' | 'disabled'
  /** UTC instant after normalizing provider limits and retry delays. */
  readonly cooldownUntil?: string
  readonly consecutiveFailures: number
}

export interface ProviderCapabilityRequirements {
  readonly requiresTools?: boolean
  readonly requiresVision?: boolean
  readonly minContextWindow?: number
}

export type FailoverDecision =
  | { readonly action: 'keep' | 'switch'; readonly providerId: string; readonly modelId: string }
  | { readonly action: 'reject'; readonly code: 'PROVIDER_ALL_EXHAUSTED' | 'PROVIDER_CAPABILITY_MISMATCH' }

/** S26: Signed update artifact and Host boot verification. */
export interface UpdateManifestV1 {
  readonly version: string
  readonly channel: string
  readonly releaseDate: string
  readonly artifactUrl: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly minHostSchemaVersion: number
  readonly ed25519SignatureBase64: string
}

export interface UpdateSlotState {
  readonly activeSlot: 'A' | 'B'
  readonly pendingVerification: boolean
  readonly bootAttempts: number
  readonly version: string
}

export interface UpdateBootGuardPort {
  readActiveSlotState(): Promise<UpdateSlotState>
  recordBootSuccess(): Promise<void>
  recordBootFailureAndMaybeRollback(): Promise<{ rolledBackTo?: 'A' | 'B'; disabledVersion?: string }>
}

/** S27: Automation cards, run state and lineage. FYI is a notification card mode. */
export type AutoloopCardKind = 'ask' | 'notice'
export type AutoloopRunState = 'queued' | 'claimed' | 'done' | 'nothing' | 'cancelled' | 'unknown'

export interface AutoloopHopEnvelope {
  readonly rootEventId: string
  readonly parentEventId?: string
  /** Increases for each derived event and survives card answers and timer wakeups. */
  readonly hops: number
}

/** S28: Provenance and approval decisions across tool boundaries. */
export type TrustLevel = 'trusted-owner' | 'workspace-file' | 'untrusted-external'
export type TaintOrigin = 'web' | 'mcp' | 'feishu' | 'github' | 'external-file' | 'tool-output'

export interface TaintLabel {
  readonly id: string
  readonly trustLevel: TrustLevel
  readonly origin: TaintOrigin
  readonly capturedAt: string
  readonly matchedPatterns: readonly string[]
}

export type TaintPolicyDecision =
  | { readonly decision: 'allow' }
  | { readonly decision: 'require-approval'; readonly labelIds: readonly string[] }
  | { readonly decision: 'deny'; readonly code: 'TAINT_POLICY_BLOCKED'; readonly labelIds: readonly string[] }

/** S29: Decay inputs and the identifiers needed to reverse a consolidation. */
export interface MemoryDecayPolicy {
  readonly halfLifeMs: number
  readonly threshold: number
}

export interface MemoryConsolidationResult {
  readonly operationId: string
  readonly consolidatedEntryId: string
  readonly archivedEntryIds: readonly string[]
}

/** S30: Redacted system check and bundle summary. */
export type DoctorCheckCategory = 'env' | 'sqlite' | 'credentials' | 'providers' | 'channels' | 'plugins' | 'crashpad' | 'debt'

export interface DoctorCheckResult {
  readonly id: string
  readonly category: DoctorCheckCategory
  readonly status: 'pass' | 'warn' | 'fail'
  readonly summary: string
  readonly remediation?: string
}

export interface DoctorBundleSummary {
  readonly generatedAt: string
  readonly checks: readonly DoctorCheckResult[]
  readonly bundlePath?: string
}

/** S31: Backup inventory and restore result. Inventory paths are relative to the archive root. */
export interface StateBackupManifest {
  readonly format: 'tzs-state-backup/v1'
  readonly createdAt: string
  readonly sourceStateDir: string
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly sizeBytes: number }[]
  readonly schemaVersions: Readonly<Record<string, number>>
}

export interface StateRestoreOptions {
  readonly targetStateDir: string
  readonly workspacePathMap?: Readonly<Record<string, string>>
}

export interface StateRestoreResult {
  readonly restoredFiles: readonly string[]
  readonly safetyDir: string
  readonly missingWorkspaces: readonly string[]
}

/** S32: Serializable offline case, run metrics and regression outcome. */
export type EvalJsonValue =
  | null | boolean | number | string
  | readonly EvalJsonValue[]
  | { readonly [key: string]: EvalJsonValue }

export interface EvalCaseV1 {
  readonly version: 1
  readonly id: string
  readonly prompt: string
  readonly toolFixtures: readonly {
    readonly toolName: string
    readonly argsHash: string
    readonly output: EvalJsonValue
  }[]
  readonly llmResponses: readonly EvalJsonValue[]
  readonly expectedTools: readonly string[]
  readonly finalAssertions: readonly ({ readonly contains: string } | { readonly regex: string })[]
  readonly maxSteps: number
  readonly maxTokens?: number
  readonly maxLatencyMs?: number
}

export interface EvalRunReport {
  readonly cases: readonly {
    readonly caseId: string
    readonly status: 'pass' | 'fail'
    readonly toolSequence: readonly string[]
    readonly toolSequenceSimilarity: number
    readonly tokens: number
    readonly latencyMs: number
  }[]
}

export type EvalRegressionDiff =
  | { readonly status: 'pass' }
  | {
      readonly status: 'fail'
      readonly code: 'EVAL_REGRESSION_FAILED'
      readonly regressions: readonly {
        readonly caseId: string
        readonly reason: 'case-failed' | 'missing-tool' | 'token-budget' | 'latency-budget'
      }[]
    }

/** S33: Window and control coordinates are scoped to the current authorized target. */
export interface DesktopCuaTarget {
  readonly windowHandle: string
  readonly processName: string
  readonly windowTitle: string
  readonly automationId?: string
}

export type DesktopCuaAction =
  | { readonly kind: 'inspect' | 'screenshot' }
  | { readonly kind: 'click'; readonly x: number; readonly y: number }
  | { readonly kind: 'typeText'; readonly text: string }
  | { readonly kind: 'pressKey'; readonly key: string }

export type DesktopCuaGuardDecision =
  | { readonly decision: 'allow' }
  | { readonly decision: 'require-approval'; readonly reason: 'tainted-context' }
  | {
      readonly decision: 'deny'
      readonly code: 'CUA_KILLED_OR_DENIED'
      readonly reason: 'not-armed' | 'killed' | 'target-denied' | 'password-control' | 'secure-desktop' | 'rate-limited'
    }

/** S34: Public byte limits are on the encoded response, before any transport compression. */
export interface PagedSessionBudget {
  readonly maxResponseBytes: 524_288
  readonly maxMessageBytes: 131_072
  readonly maxTextBytes: 65_536
  readonly maxToolFieldBytes: 8_192
  readonly previewChars: 280
}

export const PAGED_SESSION_BUDGET = {
  maxResponseBytes: 524_288,
  maxMessageBytes: 131_072,
  maxTextBytes: 65_536,
  maxToolFieldBytes: 8_192,
  previewChars: 280,
} as const satisfies PagedSessionBudget

export interface PagedSessionIndexEntry {
  readonly seq: number
  readonly kind: string
  readonly preview: string
  readonly parentSeq?: number
}

export interface PagedSessionMessage extends PagedSessionIndexEntry {
  readonly parts: readonly (
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'tool'; readonly toolName: string; readonly args?: string; readonly result?: string }
  )[]
  readonly truncated: boolean
}

export type PagedSessionPage =
  | { readonly kind: 'index'; readonly items: readonly PagedSessionIndexEntry[]; readonly nextCursor: string | null }
  | { readonly kind: 'full'; readonly items: readonly PagedSessionMessage[]; readonly nextCursor: string | null }
