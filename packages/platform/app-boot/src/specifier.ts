/**
 * Classify module specifiers and canonicalize resolved module files.
 *
 * Both helpers are lifted from the launcher's resolution layer so callers that
 * only need specifier classification (metadata reading, compatibility
 * preflight) do not depend on the full runtime-resolution graph.
 * @module @tzs/app-boot/specifier
 */

import { lstatSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, join } from 'node:path'

/**
 * Split a bare request into its package name without allocating path segments.
 * @param request - module specifier to classify.
 * @returns the bare package name, or undefined for non-package requests.
 */
export function barePackageName(request: string): string | undefined {
  if (!request || request[0] === '.' || request[0] === '/' || request[0] === '\\'
    || request[0] === '#' || request.includes(':') || isBuiltin(request)) return
  const first = request.indexOf('/')
  if (request[0] !== '@') return first < 0 ? request : request.slice(0, first)
  if (first < 0) return
  const second = request.indexOf('/', first + 1)
  return second < 0 ? request : request.slice(0, second)
}

/**
 * Return whether the process reads application modules from a virtual filesystem.
 * @returns whether a packaged carrier owns the module filesystem.
 */
function isPackagedExecutable(): boolean {
  return (process as NodeJS.Process & { pkg?: unknown }).pkg !== undefined
}

/**
 * Resolve a directory through the active carrier's filesystem implementation.
 * @param path - directory path to canonicalize.
 * @returns the canonical directory path.
 */
export function realModuleDirectory(path: string): string {
  return isPackagedExecutable() ? realpathSync(path) : realpathSync.native(path)
}

/**
 * Canonicalize a module resource, preserving physical file aliases.
 * Packaged archive files are symlink-free and support stat and reads, while
 * their containing directories support realpath.
 * @param path - existing module resource path.
 * @returns canonical resource path under the active carrier's filesystem.
 * @throws when the resource or its directory cannot be inspected or resolved.
 */
export function realModuleFile(path: string): string {
  return !isPackagedExecutable() || lstatSync(path).isSymbolicLink()
    ? realpathSync(path)
    : join(realModuleDirectory(dirname(path)), basename(path))
}
