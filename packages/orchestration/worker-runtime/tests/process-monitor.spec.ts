import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Engine, HealthBoard, WatchdogService, type CommandContext } from '@tzs/core'
import { Store } from '@tzs/orchestration-store'
import {
  ProcessStallDetector,
  buildTreeCpuSampleFromWindows,
  evaluateCpuDelta,
  filetimeBufferToTicks,
  filetimeTicksToMs,
  filetimeToIsoUtc,
  parseCpuTimeMs,
  parseProcStatCpuMs,
  parseWindowsProcessSamples,
  readWin32ProcessTimes,
  sampleProcessTreeCpu,
  sampleWindowsProcessTreeKoffi,
  type TreeCpuSample,
} from '../src/index.ts'

function cmd(id = randomUUID()): CommandContext {
  return {
    commandId: id,
    traceId: randomUUID(),
    causationId: id,
    actor: { source: 'local', id: 'tester' },
    principal: 'root_user',
  }
}

describe('process-monitor parsers', () => {
  it('parses Linux /proc/<pid>/stat cumulative CPU including comm names with spaces and parens', () => {
    // Fields after ')': state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime
    const stat = '4321 (node (worker) main) S 100 4321 100 0 -1 4194304 10 0 0 0 125 75 0 0 20 0 1 0 9999'
    expect(parseProcStatCpuMs(stat, 100)).toBe(2000)
    expect(parseProcStatCpuMs(stat, 250)).toBe(800)
  })

  it('returns undefined for unreadable or malformed /proc/<pid>/stat text', () => {
    expect(parseProcStatCpuMs('')).toBeUndefined()
    expect(parseProcStatCpuMs('no parens here')).toBeUndefined()
    expect(parseProcStatCpuMs('123 (node) S 1 2')).toBeUndefined()
    expect(parseProcStatCpuMs('123 (node) S 1 2 3 4 5 6 7 8 9 10 11 NaN 5')).toBeUndefined()
    expect(parseProcStatCpuMs('123 (node) S 1 2 3 4 5 6 7 8 9 10 11 5 5', 0)).toBeUndefined()
  })

  it('parses POSIX ps time formats (MM:SS, MM:SS.cc, HH:MM:SS, DD-HH:MM:SS)', () => {
    expect(parseCpuTimeMs('01:02.50')).toBe(62_500)
    expect(parseCpuTimeMs('00:05')).toBe(5_000)
    expect(parseCpuTimeMs('01:02:03')).toBe(3_723_000)
    expect(parseCpuTimeMs('2-00:00:01')).toBe((2 * 86_400 + 1) * 1000)
    expect(parseCpuTimeMs('  0:00.05  ')).toBe(50)
  })

  it('returns undefined for unreadable POSIX ps time values', () => {
    expect(parseCpuTimeMs('')).toBeUndefined()
    expect(parseCpuTimeMs('   ')).toBeUndefined()
    expect(parseCpuTimeMs('1:2:3:4')).toBeUndefined()
    expect(parseCpuTimeMs('not-a-time')).toBeUndefined()
    expect(parseCpuTimeMs('-00:05')).toBeUndefined()
  })

  it('parses Windows PowerShell/CIM JSON arrays and single objects and builds process trees', () => {
    const arrayJson = JSON.stringify([
      {
        ProcessId: 100,
        ParentProcessId: 1,
        CreationDate: '2026-11-26T08:00:00.000Z',
        TotalProcessorTimeMs: 420.5,
      },
      {
        ProcessId: 200,
        ParentProcessId: 100,
        CreationDate: '2026-11-26T08:00:01.000Z',
        TotalProcessorTimeMs: 80.25,
      },
      {
        ProcessId: 300,
        ParentProcessId: 200,
        CreationDate: '2026-11-26T08:00:02.000Z',
        TotalProcessorTimeMs: 19.25,
      },
      {
        ProcessId: 999,
        ParentProcessId: 1,
        CreationDate: '2026-11-26T08:00:00.000Z',
        TotalProcessorTimeMs: 5000,
      },
    ])

    const entries = parseWindowsProcessSamples(arrayJson)
    expect(entries).toHaveLength(4)

    const tree = buildTreeCpuSampleFromWindows(100, entries ?? [])
    expect(tree).toEqual({
      totalCpuMs: 520,
      members: [
        '100@2026-11-26T08:00:00.000Z',
        '200@2026-11-26T08:00:01.000Z',
        '300@2026-11-26T08:00:02.000Z',
      ],
    })

    // Missing root returns undefined
    expect(buildTreeCpuSampleFromWindows(777, entries ?? [])).toBeUndefined()

    // Single JSON object (PowerShell ConvertTo-Json single-item output)
    const singleJson = JSON.stringify({
      ProcessId: 55,
      ParentProcessId: 10,
      CreationDate: '2026-11-26T09:00:00.000Z',
      TotalProcessorTimeMs: 12.5,
    })
    const singleEntries = parseWindowsProcessSamples(singleJson)
    expect(singleEntries).toEqual([
      {
        pid: 55,
        ppid: 10,
        creationDate: '2026-11-26T09:00:00.000Z',
        totalProcessorTimeMs: 12.5,
      },
    ])
  })

  it('returns undefined for malformed Windows JSON payloads', () => {
    expect(parseWindowsProcessSamples('')).toBeUndefined()
    expect(parseWindowsProcessSamples('{not-json')).toBeUndefined()
    expect(parseWindowsProcessSamples('[{"ProcessId": -1, "ParentProcessId": 1, "TotalProcessorTimeMs": 1}]')).toBeUndefined()
    expect(parseWindowsProcessSamples('[{"ProcessId": 1, "ParentProcessId": 0, "TotalProcessorTimeMs": null}]')).toBeUndefined()
  })
})

describe('evaluateCpuDelta (§11.6)', () => {
  const sampleA: TreeCpuSample = { totalCpuMs: 1000, members: ['10@t1', '20@t2'] }

  it('classifies hot when cumulative CPU delta meets or exceeds minCpuDeltaMs', () => {
    const sampleB: TreeCpuSample = { totalCpuMs: 1050, members: ['10@t1', '20@t2'] }
    expect(evaluateCpuDelta(sampleA, sampleB)).toEqual({
      verdict: 'hot',
      reason: 'cpu-active',
      deltaMs: 50,
    })
  })

  it('classifies cold when cumulative CPU delta is below minCpuDeltaMs', () => {
    const sampleB: TreeCpuSample = { totalCpuMs: 1010, members: ['10@t1', '20@t2'] }
    expect(evaluateCpuDelta(sampleA, sampleB)).toEqual({
      verdict: 'cold',
      reason: 'cpu-idle',
      deltaMs: 10,
    })
    expect(evaluateCpuDelta(sampleA, sampleB, { minCpuDeltaMs: 10 })).toEqual({
      verdict: 'hot',
      reason: 'cpu-active',
      deltaMs: 10,
    })
  })

  it('always treats unreadable samples as hot (§11.6)', () => {
    expect(evaluateCpuDelta(undefined, sampleA)).toEqual({
      verdict: 'hot',
      reason: 'unreadable-or-tree-changed',
    })
    expect(evaluateCpuDelta(sampleA, undefined)).toEqual({
      verdict: 'hot',
      reason: 'unreadable-or-tree-changed',
    })
    expect(evaluateCpuDelta(undefined, undefined)).toEqual({
      verdict: 'hot',
      reason: 'unreadable-or-tree-changed',
    })
  })

  it('always treats changed process tree membership as hot (§11.6)', () => {
    const childSpawned: TreeCpuSample = {
      totalCpuMs: 1000,
      members: ['10@t1', '20@t2', '30@t3'],
    }
    expect(evaluateCpuDelta(sampleA, childSpawned)).toEqual({
      verdict: 'hot',
      reason: 'unreadable-or-tree-changed',
    })

    const pidReused: TreeCpuSample = {
      totalCpuMs: 1000,
      members: ['10@t1', '20@t-reused'],
    }
    expect(evaluateCpuDelta(sampleA, pidReused)).toEqual({
      verdict: 'hot',
      reason: 'unreadable-or-tree-changed',
    })
  })
})

describe('ProcessStallDetector + WatchdogService integration', () => {
  function setupStoreAndAssignment(): {
    store: Store
    cleanup: () => void
    watchdog: WatchdogService
    ticketId: string
    assignmentId: string
  } {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-worker-pm-'))
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const now = Date.parse('2026-11-26T10:00:00.000Z')
    const engine = new Engine(store, { now: () => now })
    const healthBoard = new HealthBoard({ now: () => now })
    const watchdog = new WatchdogService(store, { now: () => now, healthBoard })
    const disp = engine.intake(
      {
        source: 'local',
        thread: 'stall-test',
        externalId: 'm1',
        text: 'Investigate stalled build',
        actor: { source: 'local', id: 'alice' },
        human: true,
        addressed: 'direct',
      },
      cmd(),
    )
    const ticketId = disp.ticketId!
    const assignmentId = engine.ticket(ticketId).assignments[0]!.id
    engine.assignmentStarted(assignmentId, cmd())
    return {
      store,
      cleanup: () => {
        store.close()
        rmSync(dir, { recursive: true, force: true })
      },
      watchdog,
      ticketId,
      assignmentId,
    }
  }

  it('emits no_progress Finding into WatchdogService on cold dual-sample and treats unreadable as hot', async () => {
    const { store, cleanup, watchdog, ticketId, assignmentId } = setupStoreAndAssignment()
    try {
      let nowMs = Date.parse('2026-11-26T10:10:00.000Z')
      const lastOutputAtMs = Date.parse('2026-11-26T10:00:00.000Z')

      // 1. Unreadable sample -> treated as hot, zero findings created
      const unreadableDetector = new ProcessStallDetector({
        watchdog,
        sampleTreeCpu: async () => undefined,
        sleep: async () => undefined,
        now: () => nowMs,
      })
      const unreadableResult = await unreadableDetector.inspect({
        assignmentId,
        ticketId,
        leaseEpoch: 1,
        pid: 4242,
        lastOutputAtMs,
      })
      expect(unreadableResult.status).toBe('hot')
      expect(unreadableResult.findings).toHaveLength(0)
      expect(store.all('SELECT id FROM finding')).toHaveLength(0)

      // 2. Cold dual-sample -> emits no_progress finding into WatchdogService
      const samples: TreeCpuSample[] = [
        { totalCpuMs: 500, members: ['4242@start'] },
        { totalCpuMs: 510, members: ['4242@start'] },
      ]
      let index = 0
      const coldDetector = new ProcessStallDetector({
        watchdog,
        sampleTreeCpu: async () => samples[index++],
        sleep: async ms => {
          nowMs += ms
        },
        now: () => nowMs,
      })

      const coldResult = await coldDetector.inspect({
        assignmentId,
        ticketId,
        leaseEpoch: 1,
        pid: 4242,
        lastOutputAtMs,
      })
      expect(coldResult.status).toBe('stalled')
      expect(coldResult.findings).toHaveLength(1)
      expect(coldResult.findings[0]?.kind).toBe('no_progress')

      // 3. Orphaned tree detection emits critical orphaned_tree finding
      const orphanFindings = await coldDetector.inspectOrphanedTree({
        assignmentId,
        ticketId,
        leaseEpoch: 1,
        pid: 4242,
      })
      // samples array exhausted -> undefined -> gone -> []
      expect(orphanFindings).toHaveLength(0)

      const aliveDetector = new ProcessStallDetector({
        watchdog,
        sampleTreeCpu: async () => ({ totalCpuMs: 900, members: ['4242@start', '4243@child'] }),
        now: () => nowMs,
      })
      const detectedOrphans = await aliveDetector.inspectOrphanedTree({
        assignmentId,
        ticketId,
        leaseEpoch: 1,
        pid: 4242,
      })
      expect(detectedOrphans).toHaveLength(1)
      expect(detectedOrphans[0]?.kind).toBe('orphaned_tree')
      expect(detectedOrphans[0]?.severity).toBe('critical')
    } finally {
      cleanup()
    }
  })
})

describe('live OS process-tree smoke sample', () => {
  it('samples the current process PID on the host OS without throwing', async () => {
    const sample = await sampleProcessTreeCpu(process.pid, process.platform, { timeoutMs: 10_000 })
    expect(sample).toBeDefined()
    expect(sample!.totalCpuMs).toBeGreaterThanOrEqual(0)
    expect(sample!.members.some(member => member.startsWith(`${String(process.pid)}@`))).toBe(true)
  })

  it('converts Win32 FILETIME ticks to milliseconds and ISO 8601 UTC accurately', () => {
    const buf = Buffer.alloc(8)
    buf.writeUInt32LE(156_250, 0)
    buf.writeUInt32LE(0, 4)
    expect(filetimeBufferToTicks(buf)).toBe(156_250n)
    expect(filetimeTicksToMs(156_250n)).toBe(15.625)
    expect(filetimeToIsoUtc(116_444_736_000_000_000n)).toBeUndefined()
    // 2026-01-01T00:00:00.000Z in Unix ms = 1767225600000
    const ticks = 116_444_736_000_000_000n + BigInt(1_767_225_600_000) * 10_000n
    expect(filetimeToIsoUtc(ticks)).toBe('2026-01-01T00:00:00.000Z')
  })

  it.skipIf(process.platform !== 'win32')('samples self, missing PID, and live child subtree via native koffi GetProcessTimes', async () => {
    const selfTimes = readWin32ProcessTimes(process.pid)
    expect(selfTimes).toBeDefined()
    expect(selfTimes!.pid).toBe(process.pid)
    expect(selfTimes!.totalProcessorTimeMs).toBeGreaterThanOrEqual(0)

    const missing = sampleWindowsProcessTreeKoffi(999_999_999)
    expect(missing).toEqual({ kind: 'not-found' })

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    try {
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
      const childPid = child.pid
      expect(childPid).toBeDefined()
      const tree = sampleWindowsProcessTreeKoffi(process.pid)
      expect(tree.kind).toBe('ok')
      if (tree.kind === 'ok') {
        expect(tree.sample.members.some(m => m.startsWith(`${String(process.pid)}@`))).toBe(true)
        expect(tree.sample.members.some(m => m.startsWith(`${String(childPid!)}@`))).toBe(true)
      }
    } finally {
      child.kill()
    }
  })
})
