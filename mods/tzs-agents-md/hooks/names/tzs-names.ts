/**
 * The engine's own instruction files, as it reads them in each directory of
 * its walk and under a read file.
 *
 * A directory holding one has project instructions the engine loads itself.
 */
export const TZS_NAMES = [
  'TZS.md',
  '.tzs/TZS.md',
  'TZS.local.md',
] as const
