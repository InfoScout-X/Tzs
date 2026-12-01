/**
 * `§8.10 POST /plugins/install` lifecycle implementation.
 *
 * Validates package specifiers, enforces `(spec, version)` idempotency and duplicate-name
 * conflict rejection, runs compatibility preflight (`422 compat-preflight-failed`), and
 * gates sensitive permissions behind operator approval (`pending-approval`).
 * @module @tzs/compat/installer
 */

import { randomUUID } from 'node:crypto'
import {
  ApiError,
  type PluginInstallRequest,
  type PluginInstallResponse,
} from '@tzs/contracts'
import type { TzsPackageManifest } from '@tzs/package-manifest'
import {
  parsePluginPermissions,
  requiresInstallApproval,
  type PluginPermissions,
} from './permissions.ts'
import {
  assertCompatible,
  type CompatCandidate,
  type CompatEvaluationResult,
} from './preflight.ts'

/** Extended plugin manifest shape inspected during installation preflight and approval. */
export interface InstallablePluginManifest extends Partial<Omit<TzsPackageManifest, 'dsh'>> {
  readonly requiredServices?: readonly string[] | undefined
  readonly usesReservedApis?: readonly string[] | undefined
  readonly requiresClientUiPrimitives?: boolean | undefined
  readonly isSuperAgentBundle?: boolean | undefined
  readonly permissions?: unknown
  readonly dsh?: {
    readonly client?: {
      readonly external?: readonly string[] | undefined
    } | undefined
  } | undefined
}

/** Resolved package identity and manifest returned by a {@link PackageManifestResolver}. */
export interface ResolvedPluginPackage {
  readonly name: string
  readonly version: string
  readonly manifest: InstallablePluginManifest
}

/** Pluggable package metadata resolver used by {@link PluginInstaller}. */
export interface PackageManifestResolver {
  resolve(spec: string): ResolvedPluginPackage | Promise<ResolvedPluginPackage>
}

/** Internal lifecycle state of a plugin installation attempt. */
export type InstallRecordStatus =
  | 'pending-approval'
  | 'installing'
  | 'installed'
  | 'rejected'

/** Persisted/tracked record for one plugin installation request. */
export interface InstallRecord {
  readonly installId: string
  readonly spec: string
  readonly name: string
  readonly version: string
  readonly status: InstallRecordStatus
  readonly permissions: PluginPermissions | undefined
  readonly compat: CompatEvaluationResult
  readonly createdAt: string
  readonly updatedAt: string
  readonly rejectionReason?: string | undefined
}

/** Configuration options for {@link PluginInstaller}. */
export interface PluginInstallerOptions {
  /** Resolver fetching manifest metadata without executing plugin code. */
  readonly resolver: PackageManifestResolver
  /** Package names already installed in the host (triggers `409 conflict`). */
  readonly installedPlugins?: Iterable<string> | undefined
  /** Optional hook invoked when an install enters `installing`. */
  readonly onInstall?: ((pkg: ResolvedPluginPackage, installId: string) => void | Promise<void>) | undefined
  /** Additional host services beyond the DSH baseline passed to preflight. */
  readonly availableServices?: readonly string[] | undefined
  /** Optional clock for deterministic timestamps in tests. */
  readonly now?: (() => Date) | undefined
}

/** Request context shape structurally compatible with `@tzs/api`'s `PluginInstallContext`. */
export interface PluginInstallHandlerContext {
  readonly principal: string
  readonly traceId: string
  readonly idempotencyKey?: string | undefined
}

/** Handler signature structurally compatible with `@tzs/api`'s `PluginInstallHandler`. */
export type CompatPluginInstallHandler = (
  request: PluginInstallRequest,
  context?: PluginInstallHandlerContext,
) => Promise<PluginInstallResponse>

const MAX_SPEC_LENGTH = 500
const MAX_TERMINAL_INSTALL_RECORDS = 1_000
const SHELL_METACHAR_RE = /[;&|`$<>()\\\r\n\0'"\t\s]/
const NPM_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9._^~+-]+)?$/
const ALLOWED_GIT_PROTOCOLS = new Set(['https:', 'http:', 'git+https:', 'git+ssh:', 'ssh:', 'git:'])

/**
 * Validate a plugin installation specifier (`npm` package name/version or safe git URL).
 * Rejects empty strings, whitespace, shell-injection metacharacters, and path traversal.
 * @param spec - raw plugin specifier from `POST /plugins/install`.
 * @returns validated trimmed specifier.
 * @throws ApiError `invalid-params` (400) when the specifier is malformed or unsafe.
 */
export function validatePluginSpec(spec: string): string {
  if (typeof spec !== 'string') {
    throw new ApiError('invalid-params', 'Plugin specifier must be a string', { field: 'spec' })
  }
  const trimmed = spec.trim()
  if (trimmed === '') {
    throw new ApiError('invalid-params', 'Plugin specifier must not be empty', { field: 'spec' })
  }
  if (trimmed.length > MAX_SPEC_LENGTH) {
    throw new ApiError('invalid-params', `Plugin specifier must not exceed ${String(MAX_SPEC_LENGTH)} characters`, {
      field: 'spec',
    })
  }
  if (SHELL_METACHAR_RE.test(trimmed)) {
    throw new ApiError('invalid-params', 'Plugin specifier contains forbidden characters', { field: 'spec' })
  }
  if (trimmed.includes('..')) {
    throw new ApiError('invalid-params', 'Plugin specifier must not contain path traversal segments', {
      field: 'spec',
    })
  }

  if (NPM_SPEC_RE.test(trimmed)) {
    return trimmed
  }

  if (trimmed.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new ApiError('invalid-params', 'Plugin specifier is not a valid package name or git URL', {
        field: 'spec',
      })
    }
    if (!ALLOWED_GIT_PROTOCOLS.has(parsed.protocol) || parsed.hostname === '') {
      throw new ApiError('invalid-params', `Unsupported plugin specifier protocol "${parsed.protocol}"`, {
        field: 'spec',
      })
    }
    return trimmed
  }

  throw new ApiError('invalid-params', 'Plugin specifier is not a valid npm package or git URL', {
    field: 'spec',
  })
}

function idempotencyKeyOf(spec: string, version: string): string {
  return `${spec}\0${version}`
}

/**
 * Map a resolved package onto the preflight candidate the compatibility gate reads.
 *
 * Exported for the bundle path (S17.2), which runs the same gate over a package the caller
 * resolved itself instead of letting {@link PluginInstaller} resolve it.
 * @param pkg - resolved package identity and manifest.
 * @param availableServices - services the host can offer, or `undefined` to skip the check.
 * @returns the candidate {@link evaluateCompatibility} consumes.
 */
export function buildCompatCandidate(
  pkg: ResolvedPluginPackage,
  availableServices: readonly string[] | undefined,
): CompatCandidate {
  const clientExternals: string[] = []
  if (pkg.manifest.tzs?.client?.external !== undefined) {
    clientExternals.push(...pkg.manifest.tzs.client.external)
  }
  if (pkg.manifest.dsh?.client?.external !== undefined) {
    clientExternals.push(...pkg.manifest.dsh.client.external)
  }

  return {
    name: pkg.name,
    version: pkg.version,
    engines: pkg.manifest.engines,
    requiredServices: pkg.manifest.requiredServices,
    availableServices,
    usesReservedApis: pkg.manifest.usesReservedApis,
    requiresClientUiPrimitives: pkg.manifest.requiresClientUiPrimitives,
    clientExternals,
    isSuperAgentBundle: pkg.manifest.isSuperAgentBundle,
  }
}

interface TrackedInstall {
  record: InstallRecord
  pkg: ResolvedPluginPackage
}

/**
 * Stateful coordinator implementing `§8.10 POST /plugins/install`.
 *
 * Guarantees:
 * - Spec validation before resolution (`400 invalid-params`).
 * - Idempotency by `(spec, version)`: repeating the same active spec+version returns the same `installId` and status.
 * - Duplicate installed plugin name rejection (`409 conflict`).
 * - Compatibility preflight enforcement (`422 compat-preflight-failed` with `{ issues }`).
 * - Install-time approval gate for plugins declaring sensitive permissions (`pending-approval`).
 */
export class PluginInstaller {
  private readonly resolver: PackageManifestResolver
  private readonly installedNames: Set<string>
  private readonly onInstall: ((pkg: ResolvedPluginPackage, installId: string) => void | Promise<void>) | undefined
  private readonly availableServices: readonly string[] | undefined
  private readonly now: () => Date

  private readonly byId = new Map<string, TrackedInstall>()
  private readonly bySpecVersion = new Map<string, string>()

  constructor(options: PluginInstallerOptions) {
    this.resolver = options.resolver
    this.installedNames = new Set<string>(options.installedPlugins ?? [])
    this.onInstall = options.onInstall
    this.availableServices = options.availableServices
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Accept a plugin installation request (`§8.10`).
   * @param spec - npm package specifier or git URL.
   * @returns `202` payload `{ installId, status: 'pending-approval' | 'installing' }`.
   */
  async install(spec: string): Promise<PluginInstallResponse> {
    const validatedSpec = validatePluginSpec(spec)
    const resolved = await this.resolver.resolve(validatedSpec)
    const key = idempotencyKeyOf(validatedSpec, resolved.version)

    // 1. Idempotency by (spec, version)
    const existingId = this.bySpecVersion.get(key)
    if (existingId !== undefined) {
      const existing = this.byId.get(existingId)
      if (
        existing !== undefined
        && (existing.record.status === 'pending-approval' || existing.record.status === 'installing')
      ) {
        return {
          installId: existing.record.installId,
          status: existing.record.status,
        }
      }
    }

    // 2. Duplicate check for already-installed plugins (409 conflict)
    if (this.installedNames.has(resolved.name)) {
      throw new ApiError('conflict', `Plugin "${resolved.name}" is already installed`, {
        plugin: resolved.name,
        version: resolved.version,
      })
    }

    // 3. Reject concurrent installation of a different spec/version for the same plugin name
    for (const tracked of this.byId.values()) {
      if (
        tracked.record.name === resolved.name
        && (tracked.record.status === 'pending-approval' || tracked.record.status === 'installing')
      ) {
        throw new ApiError('conflict', `An installation for plugin "${resolved.name}" is already in progress`, {
          plugin: resolved.name,
          installId: tracked.record.installId,
        })
      }
    }

    // 4. Parse & validate declared permissions
    const permissions = parsePluginPermissions(resolved.manifest.permissions)

    // 5. Compatibility preflight check (422 compat-preflight-failed)
    const compat = assertCompatible(buildCompatCandidate(resolved, this.availableServices))

    // 6. Approval gate or immediate install handoff
    const installId = randomUUID()
    const timestamp = this.now().toISOString()
    const needsApproval = requiresInstallApproval(permissions)
    const status: 'pending-approval' | 'installing' = needsApproval ? 'pending-approval' : 'installing'

    const record: InstallRecord = {
      installId,
      spec: validatedSpec,
      name: resolved.name,
      version: resolved.version,
      status,
      permissions,
      compat,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    this.byId.set(installId, { record, pkg: resolved })
    this.bySpecVersion.set(key, installId)

    if (status === 'installing') {
      await this.onInstall?.(resolved, installId)
    }

    return { installId, status }
  }

  /**
   * Approve a `pending-approval` plugin installation and transition it to `installing`.
   * @param installId - identifier returned by {@link install}.
   * @returns updated installation record with `status: 'installing'`.
   * @throws ApiError `not-found` (404) if `installId` is unknown.
   * @throws ApiError `conflict` (409) if the install is no longer pending approval or the plugin is already installed.
   */
  async approveInstall(installId: string): Promise<InstallRecord> {
    const tracked = this.byId.get(installId)
    if (tracked === undefined) {
      throw new ApiError('not-found', `Plugin install "${installId}" was not found`, { installId })
    }
    if (tracked.record.status !== 'pending-approval') {
      throw new ApiError(
        'conflict',
        `Plugin install "${installId}" is not pending approval (current status: ${tracked.record.status})`,
        { installId, status: tracked.record.status },
      )
    }
    if (this.installedNames.has(tracked.record.name)) {
      throw new ApiError('conflict', `Plugin "${tracked.record.name}" is already installed`, {
        plugin: tracked.record.name,
        installId,
      })
    }

    const updated: InstallRecord = {
      ...tracked.record,
      status: 'installing',
      updatedAt: this.now().toISOString(),
    }
    tracked.record = updated
    await this.onInstall?.(tracked.pkg, installId)
    return updated
  }

  /**
   * Reject a `pending-approval` plugin installation.
   * @param installId - identifier returned by {@link install}.
   * @param reason - optional English explanation for audit logs.
   * @returns updated installation record with `status: 'rejected'`.
   * @throws ApiError `not-found` (404) if `installId` is unknown.
   * @throws ApiError `conflict` (409) if the install is not pending approval.
   */
  rejectInstall(installId: string, reason = 'Operator rejected plugin permission approval'): InstallRecord {
    const tracked = this.byId.get(installId)
    if (tracked === undefined) {
      throw new ApiError('not-found', `Plugin install "${installId}" was not found`, { installId })
    }
    if (tracked.record.status !== 'pending-approval') {
      throw new ApiError(
        'conflict',
        `Plugin install "${installId}" is not pending approval (current status: ${tracked.record.status})`,
        { installId, status: tracked.record.status },
      )
    }

    const updated: InstallRecord = {
      ...tracked.record,
      status: 'rejected',
      updatedAt: this.now().toISOString(),
      rejectionReason: reason,
    }
    tracked.record = updated
    const key = idempotencyKeyOf(tracked.record.spec, tracked.record.version)
    if (this.bySpecVersion.get(key) === installId) {
      this.bySpecVersion.delete(key)
    }
    this.pruneTerminalRecords()
    return updated
  }

  /**
   * Record that a plugin has completed installation so future installs of that plugin name
   * are rejected with `409 conflict`.
   * @param pluginName - installed package name.
   * @param installId - optional install id to mark as `installed`.
   */
  markInstalled(pluginName: string, installId?: string): void {
    this.installedNames.add(pluginName)
    if (installId !== undefined) {
      const tracked = this.byId.get(installId)
      if (tracked !== undefined) {
        tracked.record = {
          ...tracked.record,
          status: 'installed',
          updatedAt: this.now().toISOString(),
        }
        const key = idempotencyKeyOf(tracked.record.spec, tracked.record.version)
        if (this.bySpecVersion.get(key) === installId) {
          this.bySpecVersion.delete(key)
        }
        this.pruneTerminalRecords()
      }
    }
  }

  private pruneTerminalRecords(): void {
    let terminalCount = 0
    for (const tracked of this.byId.values()) {
      if (tracked.record.status === 'installed' || tracked.record.status === 'rejected') {
        terminalCount += 1
      }
    }
    if (terminalCount <= MAX_TERMINAL_INSTALL_RECORDS) return
    let toRemove = terminalCount - MAX_TERMINAL_INSTALL_RECORDS
    for (const [id, tracked] of this.byId.entries()) {
      if (toRemove <= 0) break
      if (tracked.record.status === 'installed' || tracked.record.status === 'rejected') {
        this.byId.delete(id)
        toRemove -= 1
      }
    }
  }

  /**
   * Retrieve a tracked installation record by identifier.
   * @param installId - install identifier.
   * @returns the record, or `undefined` if unknown.
   */
  getInstall(installId: string): InstallRecord | undefined {
    return this.byId.get(installId)?.record
  }

  /**
   * List all tracked installation records in insertion order.
   * @returns readonly array of installation records.
   */
  listInstalls(): readonly InstallRecord[] {
    return [...this.byId.values()].map((tracked) => tracked.record)
  }
}

/**
 * Adapt a {@link PluginInstaller} into a handler compatible with `@tzs/api`'s
 * `PluginInstallHandler` port (`§8.10 POST /plugins/install`).
 * @param installer - configured plugin installer instance.
 * @returns async handler accepting `{ spec }` and returning `{ installId, status }`.
 */
export function createPluginInstallHandler(installer: PluginInstaller): CompatPluginInstallHandler {
  return async (request: PluginInstallRequest, _context?: PluginInstallHandlerContext): Promise<PluginInstallResponse> => {
    return await installer.install(request.spec)
  }
}
