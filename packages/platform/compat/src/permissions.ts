/**
 * Plugin permission manifest schema, install-time approval trigger, and runtime
 * capability guard (`05 §5`, `10 §3`).
 * @module @tzs/compat/permissions
 */

import path from 'node:path'
import { ApiError } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { z } from 'zod'

/** Sensitive host services that require explicit declaration and install approval (`10 §3`). */
export const SENSITIVE_SERVICES = ['credentials', 'approval', 'shell', 'sandbox'] as const

/** One of the sensitive host services in {@link SENSITIVE_SERVICES}. */
export type SensitiveService = (typeof SENSITIVE_SERVICES)[number]

/** Validated filesystem permission scope declared by a plugin manifest. */
export interface PluginFsPermissions {
  readonly read?: readonly string[] | undefined
  readonly write?: readonly string[] | undefined
}

/** Validated network permission scope declared by a plugin manifest. */
export interface PluginNetPermissions {
  readonly allowDomains?: readonly string[] | undefined
}

/**
 * Plugin capability declarations under `package.json.permissions` (`10 §3`).
 */
export interface PluginPermissions {
  readonly fs?: PluginFsPermissions | undefined
  readonly net?: PluginNetPermissions | undefined
  readonly subprocess?: boolean | undefined
  readonly sensitiveServices?: readonly SensitiveService[] | undefined
}

/** Zod schema validating a plugin's declared `permissions` block (`05 §5`, `10 §3`). */
export const PluginPermissionsSchema = z.strictObject({
  fs: z
    .strictObject({
      read: z.array(z.string().min(1)).optional(),
      write: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  net: z
    .strictObject({
      allowDomains: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  subprocess: z.boolean().optional(),
  sensitiveServices: z.array(z.enum(SENSITIVE_SERVICES)).optional(),
})

/** Runtime capability check request handed to {@link checkPluginPermission}. */
export type PermissionCheckRequest =
  | { readonly kind: 'fs'; readonly mode: 'read' | 'write'; readonly path: string }
  | { readonly kind: 'net'; readonly domain: string }
  | { readonly kind: 'subprocess'; readonly command?: string }
  | { readonly kind: 'sensitiveService'; readonly service: SensitiveService }

/** Result returned by {@link checkPluginPermission}. */
export type PermissionCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly capability: string; readonly reason: string }

/** Error thrown by {@link assertPluginPermission} when a plugin exceeds declared permissions. */
export class PluginPermissionError extends TzsError {
  readonly capability: string

  constructor(capability: string, message: string) {
    super(message, 'plugin-permission-denied')
    this.capability = capability
  }
}

/**
 * Parse and validate an untrusted manifest `permissions` value.
 * @param raw - raw manifest `permissions` field (may be `undefined`).
 * @returns validated permissions object, or `undefined` when omitted.
 * @throws ApiError `invalid-params` (400) if the declaration violates {@link PluginPermissionsSchema}.
 */
export function parsePluginPermissions(raw: unknown): PluginPermissions | undefined {
  if (raw === undefined) return undefined
  const parsed = PluginPermissionsSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  const subPath = issue?.path.map(String).join('.') ?? ''
  const field = subPath === '' ? 'permissions' : `permissions.${subPath}`
  throw new ApiError(
    'invalid-params',
    `Invalid plugin permissions declaration: ${issue?.message ?? 'schema mismatch'}`,
    { field },
  )
}

/**
 * Determine whether installing a plugin requires explicit operator approval (`§8.10`, `10 §3`).
 *
 * Approval is required when the plugin declares any of:
 * - `subprocess: true`
 * - non-empty `fs.write`
 * - non-empty `net.allowDomains`
 * - non-empty `sensitiveServices`
 *
 * Read-only filesystem access alone does not trigger install approval.
 * @param permissions - declared plugin permissions, or `undefined` when none are declared.
 * @returns `true` if operator approval must be obtained before installation proceeds.
 */
export function requiresInstallApproval(permissions: PluginPermissions | undefined): boolean {
  if (permissions === undefined) return false
  if (permissions.subprocess === true) return true
  if ((permissions.fs?.write?.length ?? 0) > 0) return true
  if ((permissions.net?.allowDomains?.length ?? 0) > 0) return true
  if ((permissions.sensitiveServices?.length ?? 0) > 0) return true
  return false
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/

function isWindowsPath(value: string): boolean {
  return WINDOWS_DRIVE_RE.test(value) || value.startsWith('\\\\')
}

function isPosixRooted(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//')
}

function isPathContained(declaredRoot: string, requestedPath: string): boolean {
  if (declaredRoot.includes('\0') || requestedPath.includes('\0')) return false
  const trimmedRoot = declaredRoot.trim()
  const trimmedTarget = requestedPath.trim()
  if (trimmedRoot === '' || trimmedTarget === '') return false

  // Evaluate POSIX-rooted declarations deterministically across all OS platforms.
  if (isPosixRooted(trimmedRoot)) {
    if (isWindowsPath(trimmedTarget)) return false
    const normalizedTarget = trimmedTarget.replaceAll('\\', '/')
    if (!isPosixRooted(normalizedTarget)) return false
    const resolvedRoot = path.posix.resolve(trimmedRoot)
    const resolvedTarget = path.posix.resolve(normalizedTarget)
    const rel = path.posix.relative(resolvedRoot, resolvedTarget)
    return rel === '' || (rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel))
  }

  // Evaluate Windows-rooted declarations deterministically with case-insensitive drive/path semantics.
  if (isWindowsPath(trimmedRoot)) {
    if (!isWindowsPath(trimmedTarget)) return false
    const resolvedRoot = path.win32.resolve(trimmedRoot).toLowerCase()
    const resolvedTarget = path.win32.resolve(trimmedTarget).toLowerCase()
    const rel = path.win32.relative(resolvedRoot, resolvedTarget)
    return rel === '' || (rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel))
  }

  // Relative declared roots are resolved against the host OS path semantics.
  const resolvedRoot = path.resolve(trimmedRoot)
  const resolvedTarget = path.resolve(trimmedTarget)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  return (
    rel === ''
    || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel))
  )
}

function normalizeDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, '')
  if (trimmed === '' || trimmed.length > 253) return null
  if (!DOMAIN_RE.test(trimmed)) return null
  return trimmed
}

function matchesAllowedDomain(patternRaw: string, domain: string): boolean {
  const pattern = patternRaw.trim().toLowerCase().replace(/\.$/, '')
  if (pattern === '') return false
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2)
    if (suffix === '' || !DOMAIN_RE.test(suffix)) return false
    return domain.endsWith(`.${suffix}`)
  }
  if (!DOMAIN_RE.test(pattern)) return false
  return domain === pattern
}

/**
 * Runtime guard enforcing a plugin's declared capabilities (`10 §3`).
 *
 * Denies any undeclared filesystem path (including path traversal attempts), undeclared
 * network domain, undeclared subprocess execution, or undeclared sensitive service with
 * an explicit English reason.
 * @param declared - permissions declared in the plugin manifest.
 * @param request - concrete capability access being attempted at runtime.
 * @returns `{ allowed: true }` or `{ allowed: false, capability, reason }`.
 */
export function checkPluginPermission(
  declared: PluginPermissions | undefined,
  request: PermissionCheckRequest,
): PermissionCheckResult {
  switch (request.kind) {
    case 'fs': {
      const capability = `fs.${request.mode}`
      const allowedRoots = request.mode === 'read' ? declared?.fs?.read : declared?.fs?.write
      if (allowedRoots === undefined || allowedRoots.length === 0) {
        return {
          allowed: false,
          capability,
          reason: `Plugin has no declared ${capability} permission for path "${request.path}"`,
        }
      }
      if (request.path.includes('\0') || request.path.trim() === '') {
        return {
          allowed: false,
          capability,
          reason: `Denied ${capability} access: invalid or empty filesystem path`,
        }
      }
      const permitted = allowedRoots.some((root) => isPathContained(root, request.path))
      if (!permitted) {
        return {
          allowed: false,
          capability,
          reason: `Denied ${capability} access to "${request.path}": path escapes declared allowed roots`,
        }
      }
      return { allowed: true }
    }

    case 'net': {
      const capability = 'net.allowDomains'
      const domain = normalizeDomain(request.domain)
      if (domain === null) {
        return {
          allowed: false,
          capability,
          reason: `Denied network access: "${request.domain}" is not a valid domain name`,
        }
      }
      const allowDomains = declared?.net?.allowDomains
      if (allowDomains === undefined || allowDomains.length === 0) {
        return {
          allowed: false,
          capability,
          reason: `Plugin has no declared network domain permissions to access "${domain}"`,
        }
      }
      const permitted = allowDomains.some((pattern) => matchesAllowedDomain(pattern, domain))
      if (!permitted) {
        return {
          allowed: false,
          capability,
          reason: `Denied network access to "${domain}": domain is not in declared net.allowDomains`,
        }
      }
      return { allowed: true }
    }

    case 'subprocess': {
      const capability = 'subprocess'
      if (declared?.subprocess !== true) {
        const suffix = request.command === undefined ? '' : ` ("${request.command}")`
        return {
          allowed: false,
          capability,
          reason: `Denied subprocess execution${suffix}: plugin did not declare subprocess permission`,
        }
      }
      return { allowed: true }
    }

    case 'sensitiveService': {
      const capability = `sensitiveServices.${request.service}`
      const allowed = declared?.sensitiveServices?.includes(request.service) === true
      if (!allowed) {
        return {
          allowed: false,
          capability,
          reason: `Denied access to sensitive service "${request.service}": not declared in plugin permissions`,
        }
      }
      return { allowed: true }
    }
  }
}

/**
 * Assert that a runtime capability request is allowed, throwing {@link PluginPermissionError} otherwise.
 * @param declared - permissions declared in the plugin manifest.
 * @param request - concrete capability access being attempted.
 * @throws PluginPermissionError when the capability is not declared.
 */
export function assertPluginPermission(
  declared: PluginPermissions | undefined,
  request: PermissionCheckRequest,
): void {
  const result = checkPluginPermission(declared, request)
  if (!result.allowed) {
    throw new PluginPermissionError(result.capability, result.reason)
  }
}
