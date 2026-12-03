/**
 * Test harness for the `tzs` maintenance subcommands: run the real `main(argv)`
 * with stdout/stderr captured, and own the throwaway state directories.
 * @module @tzs/cli/tests/helpers/run
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { main } from '../../src/bin.ts'

/** One captured invocation. */
export interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Run `main` with both streams captured, so a failing assertion can quote them. */
export async function runMain(argv: readonly string[]): Promise<RunResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk))
    return true
  })
  try {
    const code = await main(argv)
    return { code, stdout: stdout.join(''), stderr: stderr.join('') }
  } finally {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
  }
}

/** Every scratch path this file created, removed when the test ends. */
export function scratchDirs(): { create(prefix: string): Promise<string>; cleanup(): Promise<void> } {
  const created: string[] = []
  return {
    async create(prefix: string): Promise<string> {
      const directory = await mkdtemp(join(tmpdir(), `tzs-cli-${prefix}-`))
      created.push(directory)
      return directory
    },
    async cleanup(): Promise<void> {
      for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true })
    },
  }
}

/** Parse captured stdout as one JSON document. */
export function jsonOf(result: RunResult): Record<string, unknown> {
  return JSON.parse(result.stdout) as Record<string, unknown>
}
