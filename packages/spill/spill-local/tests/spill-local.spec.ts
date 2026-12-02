import { mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tzs/cordis'
import LocalSpillStore, * as SpillLocalModule from '@tzs/spill-local'
import { ToolCallId } from '@tzs/llm'
import { SessionId } from '@tzs/session'

describe('Slice S2: Spill Local Storage & Cleanup', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('persists >1 MiB spilled tool outputs, preserves exact UTF-8 bytes, and sweeps aged files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-s2-spill-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LocalSpillStore, { root, cleanupPeriodDays: 0 })

    const largeText = 'Tzs-中文溢出载荷-line\n'.repeat(65_000)
    const ref = await ctx.spillStore.saveText({
      owner: { sessionId: SessionId('sess-spill-1') },
      source: {
        kind: 'tool',
        toolName: 'bash',
        callId: ToolCallId('call-spill-1'),
        label: 'stdout',
      },
      suggestedName: '../../evil/stdout.txt',
      content: largeText,
    })

    expect(ref.bytes).toBeGreaterThan(1024 * 1024)
    expect(String(ref.locator).startsWith(root)).toBe(true)
    const diskText = readFileSync(String(ref.locator), 'utf8')
    expect(diskText).toBe(largeText)
    // `resolveReadPath` canonicalises through `realpath`, which expands an 8.3 short temp root
    // (`C:\Users\RUNNER~1\...`) into its long form. `realpathSync.native` is the only variant that
    // asks Windows for the final name; the JS one leaves the short spelling in place, so comparing
    // against it would fail for a reason that has nothing to do with spill ownership.
    const canonical = (path: string): string => realpathSync.native(path)
    const resolve = (locator: string) => ctx.spillStore.resolveReadPath!(
      { sessionId: SessionId('sess-spill-1') }, locator,
    )
    await expect(resolve(ref.locator).then(path => canonical(path!))).resolves.toBe(canonical(String(ref.locator)))
    if (process.platform === 'win32') {
      const mixedCase = root.toUpperCase() + String(ref.locator).slice(root.length)
      await expect(resolve(mixedCase).then(path => canonical(path!))).resolves.toBe(canonical(String(ref.locator)))
    }
    await expect(ctx.spillStore.resolveReadPath!({ sessionId: SessionId('another-session') }, ref.locator))
      .rejects.toThrow('Spill is not owned by this session')
    await expect(ctx.spillStore.resolveReadPath!({ sessionId: SessionId('sess-spill-1') }, join(root, '..', 'unrelated.txt')))
      .resolves.toBeUndefined()

    const freshRef = await ctx.spillStore.saveText({
      owner: { sessionId: SessionId('sess-spill-1') },
      source: {
        kind: 'tool',
        toolName: 'bash',
        callId: ToolCallId('call-spill-2'),
        label: 'stdout',
      },
      suggestedName: 'fresh.txt',
      content: 'fresh content',
    })

    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(String(ref.locator), oldDate, oldDate)

    await SpillLocalModule.sweepSpillRoots({
      roots: [{ path: root, pruneWhenEmpty: false }],
      cutoffMs: Date.now() - 30 * 24 * 60 * 60 * 1000,
      warn: () => {},
    })

    expect(() => readFileSync(String(ref.locator), 'utf8')).toThrow()
    expect(readFileSync(String(freshRef.locator), 'utf8')).toBe('fresh content')
  })
})
