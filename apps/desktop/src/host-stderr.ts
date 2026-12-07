/**
 * Durable capture of the Host child's stderr.
 *
 * The Shell spawns the Host with IPC only; before this module existed the Host's
 * stderr was discarded, so a startup refusal ("state directory is held", "plugin
 * failed on startup") reached the user as a bare `exit 1` and an empty crash log.
 * The capture appends every chunk to one capped file under `crash-recovery/` and
 * keeps a short in-memory tail so the Shell can quote the last lines.
 */

import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

/** Lines kept for the in-memory tail quoted next to a crash. */
export const HOST_STDERR_TAIL_LINES = 40

/**
 * Append text to a log file, rolling it to `<file>.1` once it would pass the cap.
 * @param file - absolute log path.
 * @param text - bytes to append (a decoded stderr chunk).
 * @param maxBytes - size the file must stay under after the append.
 */
export function appendCappedLog(file: string, text: string, maxBytes: number): void {
  if (text.length === 0) return
  mkdirSync(dirname(file), { recursive: true })
  const bytes = statSync(file, { throwIfNoEntry: false })?.size ?? 0
  if (bytes + Buffer.byteLength(text) > maxBytes) {
    rmSync(`${file}.1`, { force: true })
    if (bytes > 0) renameSync(file, `${file}.1`)
  }
  appendFileSync(file, text, 'utf8')
}

/** One Host's stderr, written through and tailed for the crash record. */
export interface HostStderrCapture {
  /** Absolute path of the log this capture writes. */
  readonly file: string
  /** Append one decoded chunk and remember its lines. */
  push(chunk: string): void
  /** The most recent lines, oldest first. */
  tail(): readonly string[]
}

/**
 * Create a capture bound to one log file.
 * @param options - target file and the size cap it rolls at.
 * @returns the capture; `push` never throws (diagnostics must not break startup).
 */
export function createHostStderrCapture(options: { readonly file: string; readonly maxBytes: number }): HostStderrCapture {
  const lines: string[] = []
  let pending = ''
  return {
    file: options.file,
    push(chunk: string): void {
      try {
        appendCappedLog(options.file, chunk, options.maxBytes)
      } catch {
        // A full or read-only diagnostics directory must not take the Shell down.
      }
      pending += chunk
      const parts = pending.split('\n')
      pending = parts.pop() ?? ''
      lines.push(...parts)
      if (lines.length > HOST_STDERR_TAIL_LINES) lines.splice(0, lines.length - HOST_STDERR_TAIL_LINES)
    },
    tail(): readonly string[] {
      return [...lines, ...pending === '' ? [] : [pending]].slice(-HOST_STDERR_TAIL_LINES)
    },
  }
}
