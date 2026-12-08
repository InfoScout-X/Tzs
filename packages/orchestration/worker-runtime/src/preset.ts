/**
 * Worker tool surface trimming (`06 §2`, `10 §1 L2`, `§9.1.2`).
 *
 * Workers run unattended and must never ask users interactively, switch into planning mode,
 * install plugins, or send messages directly to other sessions. Those tools are physically
 * removed from the worker tool surface before any model turn begins, and any tool adjudicated
 * as `deny` across permission layers is also stripped from the surface.
 * @module @tzs/worker-runtime/preset
 */

import {
  adjudicate,
  trimSurface,
  type PermissionDecision,
  type PermissionLayers,
  type ToolSurface,
} from '@tzs/core'

/** Supported ticket-scoped permission presets. Neither can widen the existing tool surface. */
export type WorkerPermissionPreset = 'read-only' | 'workspace-write'

/** Tools physically prohibited on every worker session surface (`06 §2`, `06 §4`). */
export const WORKER_FORBIDDEN_TOOLS = [
  'ask_user',
  'plan_mode',
  'plugin_install',
  'session_send',
] as const

/** Union of tool names forbidden on a worker surface. */
export type WorkerForbiddenTool = (typeof WORKER_FORBIDDEN_TOOLS)[number]

/** Optional configuration when constructing a worker tool surface. */
export interface WorkerToolSurfaceOptions {
  /** Additional tool names to remove from this worker's surface beyond {@link WORKER_FORBIDDEN_TOOLS}. */
  readonly extraForbidden?: readonly string[]
  /** Optional explicit preset allowlist applied alongside the forbidden-tool removal. */
  readonly allowlist?: ToolSurface
}

/** Result of physically trimming a worker's tool surface (`§9.1.2`). */
export interface WorkerToolSurfaceResult {
  /** Tool names retained on the worker surface (every tool here has verdict `allow` or `ask`). */
  readonly tools: readonly string[]
  /** Tools physically removed because they are forbidden for workers or outside the preset allowlist. */
  readonly removedForbidden: readonly string[]
  /** Tools physically removed because permission adjudication returned `deny`. */
  readonly removedDenied: readonly string[]
  /** Retained tools whose permission verdict is `ask` (require approval before execution). */
  readonly askRequired: readonly string[]
  /** Permission adjudication decisions for every tool that survived preset trimming. */
  readonly decisions: Readonly<Record<string, PermissionDecision>>
}

const FORBIDDEN_SET: ReadonlySet<string> = new Set(WORKER_FORBIDDEN_TOOLS)

/**
 * Check whether a tool name belongs to the mandatory worker forbidden list.
 * @param tool - Tool identifier to test.
 * @returns `true` if workers are unconditionally prohibited from holding `tool`.
 */
export function isWorkerToolForbidden(tool: string): boolean {
  return FORBIDDEN_SET.has(tool)
}

/**
 * Build the physical tool surface exposed to a worker session (`06 §2`, `§9.1.2`).
 *
 * First removes {@link WORKER_FORBIDDEN_TOOLS} (plus any `extraForbidden` or non-allowlisted tools)
 * via `@tzs/core` {@link trimSurface}, then adjudicates every remaining tool through
 * {@link adjudicate} against `permissionLayers` and physically strips any tool whose verdict is
 * `deny` (deny always wins per `§9.1.2`).
 * @param availableTools - Full list of tools registered in the host installation.
 * @param permissionLayers - Managed, user, and workspace permission rules (`§9.1.2`).
 * @param options - Optional extra forbidden names or explicit allowlist.
 * @returns The trimmed worker tool surface together with removal and approval diagnostics.
 */
export function buildWorkerToolSurface(
  availableTools: ToolSurface,
  permissionLayers: PermissionLayers = {},
  options: WorkerToolSurfaceOptions = {},
): WorkerToolSurfaceResult {
  const uniqueAvailable: string[] = []
  const seen = new Set<string>()
  for (const tool of availableTools) {
    if (seen.has(tool)) continue
    seen.add(tool)
    uniqueAvailable.push(tool)
  }

  const forbidden = new Set<string>(WORKER_FORBIDDEN_TOOLS)
  for (const extra of options.extraForbidden ?? []) {
    forbidden.add(extra)
  }

  const allowSet = options.allowlist === undefined ? undefined : new Set<string>(options.allowlist)
  const presetAllowed = uniqueAvailable.filter(
    tool => !forbidden.has(tool) && (allowSet === undefined || allowSet.has(tool)),
  )

  const trimmed = trimSurface(uniqueAvailable, presetAllowed)
  const keptByPreset = new Set(trimmed)
  const removedForbidden = uniqueAvailable.filter(tool => !keptByPreset.has(tool))

  const tools: string[] = []
  const removedDenied: string[] = []
  const askRequired: string[] = []
  const decisions: Record<string, PermissionDecision> = {}

  for (const tool of trimmed) {
    const decision = adjudicate(tool, permissionLayers)
    decisions[tool] = decision
    if (decision.verdict === 'deny') {
      removedDenied.push(tool)
      continue
    }
    tools.push(tool)
    if (decision.verdict === 'ask') {
      askRequired.push(tool)
    }
  }

  return {
    tools,
    removedForbidden,
    removedDenied,
    askRequired,
    decisions,
  }
}
