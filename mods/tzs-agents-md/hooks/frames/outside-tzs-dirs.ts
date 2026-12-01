import type { FsAncestor } from '@tzs/plugin-api'

/**
 * The AGENTS.md files standing in a directory with no TZS.md of its own,
 * in walk order.
 *
 * Where the engine attaches a directory's TZS.md, that directory's
 * AGENTS.md is left out rather than merged.
 *
 * @param agents the AGENTS.md files of a walk, root first
 * @param tzs the TZS.md files of the same walk
 * @returns the AGENTS.md files whose directory holds no TZS.md
 */
export function outsideTzsDirs(
  agents: readonly FsAncestor[],
  tzs: readonly FsAncestor[],
): readonly FsAncestor[] {
  const taken = new Set(tzs.map(file => file.dir))

  return agents.filter(file => !taken.has(file.dir))
}
