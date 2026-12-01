import type { InstructionFile } from '@tzs/plugin-api'

import Frames from '../frames'
import Names from '../names'
import { isProjectOwn } from './is-project-own.js'
import { projectDirOf } from './project-dir-of.js'

/**
 * Whether a handed instruction file is a TZS.md, `.tzs/TZS.md` or
 * TZS.local.md of a directory on the walk down to the session's root.
 *
 * What makes a project "have a TZS.md of its own" for
 * `tzs-md-or-agents-md`, the same files the Read walk asks for; a rules
 * file, an imported file or an added directory's TZS.md is not one.
 *
 * @param file the handed instruction file
 * @param root the session's project root, absolute
 * @returns true for the project's own TZS.md files on the walk
 */
export function isTzsFileOnWalk(
  file: InstructionFile,
  root: string,
): boolean {
  const isOwnTzsFile =
    isProjectOwn(file) &&
    file.parent === undefined &&
    Names.TZS_NAMES.some(name =>
      Frames.normalSpellingOf(file.path).endsWith(`/${name}`),
    )

  if (!isOwnTzsFile) {
    return false
  }

  const dir = projectDirOf(file.path)
  const spelledRoot = Frames.normalSpellingOf(root)

  return dir === spelledRoot || Frames.isBelow(spelledRoot, dir)
}
