import Frames from '../frames'

/**
 * The project directory an instruction file speaks for: the directory
 * holding it, or the one holding its `.tzs` folder.
 *
 * @param path the file's path, absolute
 * @returns the directory, in the walk's normal spelling
 */
export function projectDirOf(path: string): string {
  const spelled = Frames.normalSpellingOf(path)
  const tzsAt = spelled.lastIndexOf('/.tzs/')
  const cut = tzsAt === -1 ? spelled.lastIndexOf('/') : tzsAt

  return cut <= 0 ? '/' : spelled.slice(0, cut)
}
