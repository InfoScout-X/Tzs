/**
 * 复用形态: F2 | 来源: packages/skill/skill-filesystem/src/index.ts:57
 *
 * Skill resource roots for the Desktop Host.
 *
 * A packaged Host runs from `resources/primary-runtime/index.mjs`, so the shipped
 * `presets/` tree sits one level up; a source run sits three levels up from
 * `apps/desktop-host/src`. Neither depth is assumed: the root is found by walking
 * up until `presets/skills` exists, and `TZS_RESOURCE_ROOT` overrides the search
 * for an explicit install root.
 * @module @tzs/desktop-host/skill-resources
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { resolveBundledSkillDirs } from '@tzs/skill-filesystem'

/** Environment override naming the directory that holds `presets/`. */
export const RESOURCE_ROOT_ENV = 'TZS_RESOURCE_ROOT'

/** Ancestor levels searched before giving up; deeper trees are not a package layout. */
const MAX_ASCENT = 8

/**
 * Find the directory that holds the shipped `presets/skills` tree.
 * @param startDir - directory of the running module (its `import.meta.dirname`).
 * @param env - environment consulted for {@link RESOURCE_ROOT_ENV}.
 * @returns the resource root, or `undefined` when no ancestor carries the presets.
 */
export function findResourceRoot(
  startDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const override = env[RESOURCE_ROOT_ENV]?.trim()
  if (override !== undefined && override.length > 0) {
    const explicit = resolve(override)
    if (existsSync(join(explicit, 'presets', 'skills'))) return explicit
  }
  let dir = resolve(startDir)
  for (let depth = 0; depth < MAX_ASCENT; depth += 1) {
    if (existsSync(join(dir, 'presets', 'skills'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * Resolve the bundled preset skill directories for the running module.
 * @param startDir - directory of the running module.
 * @param env - environment consulted for {@link RESOURCE_ROOT_ENV}.
 * @returns existing preset leaf directories, empty when no resource root is found.
 */
export function resolveBundledPresetDirs(
  startDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const root = findResourceRoot(startDir, env)
  if (root === undefined) return []
  return resolveBundledSkillDirs(root)
}

/** Precedence tier of one catalog root; lower tiers lose same-name conflicts. */
export type SkillCatalogTier = 'user' | 'project' | 'bundled'

/**
 * Choose the project tier root (`<workspace>/presets/skills`).
 *
 * An explicit `--project-root` always wins and is returned even when the tree is
 * absent, so the catalog can report `missing-root` for a path the operator named.
 * The implicitly bound workspace only counts when it actually carries
 * `presets/skills`; an ordinary folder must not turn into an error diagnostic.
 * @param options - explicit launch flag and the most recently used bound workspace.
 * @returns the directory holding `presets/skills`, or `undefined` for no project tier.
 */
export function selectProjectRoot(options: {
  readonly explicit?: string | undefined
  readonly boundWorkspace?: string | undefined
}): string | undefined {
  const explicit = options.explicit?.trim()
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit)
  const bound = options.boundWorkspace?.trim()
  if (bound === undefined || bound.length === 0) return undefined
  const root = resolve(bound)
  return existsSync(join(root, 'presets', 'skills')) ? root : undefined
}

/** Preset leaf directories inside one project root, empty when it carries none. */
export function resolveProjectSkillDirs(projectRoot: string | undefined): string[] {
  return projectRoot === undefined ? [] : resolveBundledSkillDirs(projectRoot)
}

/** One directory the catalog scans, in precedence order. */
export interface SkillCatalogRoot {
  readonly tier: SkillCatalogTier
  readonly path: string
}

/**
 * Build the catalog roots in precedence order: user state > explicit project
 * presets > packaged presets. Preset groups are expanded to their shipped leaf
 * directories (the same ones the runtime provider mounts); a group with no leaf
 * directory keeps its own path so the catalog can report it as missing.
 * @param options - state directory, optional agents home and project root, module dir.
 * @returns roots in precedence order; absent optional tiers are omitted.
 */
export function skillCatalogRoots(options: {
  readonly stateDir: string
  readonly startDir: string
  readonly agentsHome?: string | undefined
  readonly projectRoot?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
}): SkillCatalogRoot[] {
  const roots: SkillCatalogRoot[] = [
    { tier: 'user', path: join(resolve(options.stateDir), 'skills') },
  ]
  if (options.agentsHome !== undefined && options.agentsHome.trim().length > 0) {
    roots.push({ tier: 'user', path: join(resolve(options.agentsHome), 'skills') })
  }
  const pushPresetTier = (tier: SkillCatalogTier, presetRoot: string): void => {
    const leaves = resolveBundledSkillDirs(presetRoot)
    if (leaves.length === 0) {
      roots.push({ tier, path: join(resolve(presetRoot), 'presets', 'skills') })
      return
    }
    for (const leaf of leaves) roots.push({ tier, path: leaf })
  }
  if (options.projectRoot !== undefined && options.projectRoot.trim().length > 0) {
    pushPresetTier('project', options.projectRoot)
  }
  const resourceRoot = findResourceRoot(options.startDir, options.env)
  if (resourceRoot !== undefined) pushPresetTier('bundled', resourceRoot)
  return roots
}
