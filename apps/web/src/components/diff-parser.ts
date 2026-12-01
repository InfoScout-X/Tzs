/**
 * Parse unified `git diff` output into file-grouped {@link DiffHunk} items
 * consumed directly by `@tzs/client-ui-primitives` `DiffBlock`.
 */

import type { DiffHunk } from '@tzs/client-ui-primitives'

export function parseGitDiffToHunks(rawDiff: string): DiffHunk[] {
  const trimmed = rawDiff.trim()
  if (trimmed.length === 0) return []

  const sections = trimmed.split(/^diff --git /mu).filter((s) => s.trim().length > 0)
  const hunks: DiffHunk[] = []

  for (const section of sections) {
    const lines = section.split(/\r?\n/u)
    const header = lines[0] ?? ''
    const matchB = /\s+b\/(.+)$/u.exec(header)
    let filePath = matchB?.[1]?.trim() ?? ''

    const oldLines: string[] = []
    const newLines: string[] = []
    let inHunk = false
    let isNewFile = false

    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]!
      if (line.startsWith('--- /dev/null')) {
        isNewFile = true
        continue
      }
      if (line.startsWith('+++ b/') && filePath.length === 0) {
        filePath = line.slice('+++ b/'.length).trim()
        continue
      }
      if (line.startsWith('@@')) {
        inHunk = true
        continue
      }
      if (!inHunk) continue
      if (line.startsWith('\\ No newline at end of file')) continue
      if (line.startsWith('-')) {
        oldLines.push(line.slice(1))
      } else if (line.startsWith('+')) {
        newLines.push(line.slice(1))
      } else if (line.startsWith(' ')) {
        const ctx = line.slice(1)
        oldLines.push(ctx)
        newLines.push(ctx)
      } else {
        oldLines.push(line)
        newLines.push(line)
      }
    }

    if (filePath.length === 0) {
      filePath = header.split(/\s+/u)[0] ?? 'changes.diff'
    }

    hunks.push({
      path: filePath,
      oldText: isNewFile ? null : oldLines.join('\n'),
      newText: newLines.join('\n'),
    })
  }

  return hunks
}
