import { describe, expect, it, vi } from 'vitest'
import { runAggregate } from './run-gates.ts'
import type { Gate } from './run-gates.ts'

/** A gate that exits with `code` and prints nothing. */
function gate(id: string, code: number, needs: readonly string[] = []): Gate {
  return {
    id,
    label: id,
    displayCommand: `node -e process.exit(${String(code)})`,
    command: process.execPath,
    args: ['-e', `process.exit(${String(code)})`],
    needs: [...needs],
  }
}

/** Keep the runner's progress lines out of the test reporter. */
function quiet(): void {
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
}

describe('runAggregate dependency scheduling', () => {
  it('skips the whole chain behind a failed gate instead of reporting a cycle', async () => {
    quiet()
    const outcome = await runAggregate('chain', [gate('a', 1), gate('b', 0, ['a']), gate('c', 0, ['b'])], 1)
    expect(outcome).toBe(1)
  })

  it('still rejects a graph whose needs never settle', async () => {
    quiet()
    await expect(runAggregate('cycle', [gate('a', 0, ['b']), gate('b', 0, ['a'])], 1)).rejects.toThrow(
      /run-gates: dependency cycle among/,
    )
  })

  it('rejects a need that names no gate', async () => {
    quiet()
    await expect(runAggregate('dangling', [gate('a', 0, ['missing'])], 1)).rejects.toThrow(
      /run-gates: gate a needs unknown gate missing/,
    )
  })

  it('reports a passing graph as 0', async () => {
    quiet()
    expect(await runAggregate('pass', [gate('a', 0), gate('b', 0, ['a'])], 2)).toBe(0)
  })

  it('keeps an allowFailure gate from failing the aggregate', async () => {
    quiet()
    const forgiving: Gate = { ...gate('soft', 1), allowFailure: true }
    expect(await runAggregate('soft', [forgiving], 1)).toBe(0)
  })

  it('skips the dependent of a failed gate and fails for the skip', async () => {
    quiet()
    // `allowFailure` covers the gate that carried it, not work that never ran because of it.
    const forgiving: Gate = { ...gate('soft', 1), allowFailure: true }
    expect(await runAggregate('soft', [forgiving, gate('after', 0, ['soft'])], 1)).toBe(1)
  })
})
