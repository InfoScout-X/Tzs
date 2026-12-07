/**
 * The Shell must keep the Host's stderr: a refused launch is otherwise a bare
 * `exit 1` with an empty crash log. These cases pin the append, the roll, and
 * the bounded in-memory tail that goes next to a crash record.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appendCappedLog, createHostStderrCapture, HOST_STDERR_TAIL_LINES } from '../src/host-stderr.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tzs-host-stderr-'))
  dirs.push(dir)
  return dir
}

describe('host stderr capture', () => {
  it('appends every chunk to the diagnostics file', () => {
    const dir = tempDir()
    const file = join(dir, 'crash-recovery', 'host-stderr.log')
    const capture = createHostStderrCapture({ file, maxBytes: 1_024 })
    capture.push('tzs-desktop-host: Another Tzs host holds the state directory\n')
    capture.push('tzs-desktop-host: plugin "x" failed on startup: boom\n')
    expect(readFileSync(file, 'utf8')).toBe(
      'tzs-desktop-host: Another Tzs host holds the state directory\n'
      + 'tzs-desktop-host: plugin "x" failed on startup: boom\n',
    )
  })

  it('rolls the previous log to .1 instead of growing past the cap', () => {
    const dir = tempDir()
    const file = join(dir, 'host-stderr.log')
    writeFileSync(file, 'x'.repeat(900), 'utf8')
    appendCappedLog(file, 'y'.repeat(200), 1_000)
    expect(readFileSync(`${file}.1`, 'utf8')).toBe('x'.repeat(900))
    expect(readFileSync(file, 'utf8')).toBe('y'.repeat(200))
  })

  it('keeps only the newest lines in the tail, joining a partial last line', () => {
    const dir = tempDir()
    const capture = createHostStderrCapture({ file: join(dir, 'host-stderr.log'), maxBytes: 1_048_576 })
    for (let index = 0; index < HOST_STDERR_TAIL_LINES + 10; index += 1) capture.push(`line ${String(index)}\n`)
    capture.push('partial')
    const tail = capture.tail()
    expect(tail).toHaveLength(HOST_STDERR_TAIL_LINES)
    expect(tail.at(-1)).toBe('partial')
    expect(tail).not.toContain('line 0')
  })

  it('does not throw when the diagnostics directory cannot be written', () => {
    const dir = tempDir()
    const blocked = join(dir, 'blocked')
    writeFileSync(blocked, 'not a directory', 'utf8')
    const capture = createHostStderrCapture({ file: join(blocked, 'host-stderr.log'), maxBytes: 10 })
    expect(() => { capture.push('still captured in memory\n') }).not.toThrow()
    expect(capture.tail()).toEqual(['still captured in memory'])
  })
})
