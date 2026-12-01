import type { ProcessRunResult } from '@tzs/plugin-api'

/**
 * How git fails in a directory outside any repository.
 */
export const NOT_A_REPOSITORY: ProcessRunResult = {
  exitCode: 128,
  stdout: '',
  stderr: 'fatal: not a git repository',
  isStdoutTruncated: false,
  isStderrTruncated: false,
}
