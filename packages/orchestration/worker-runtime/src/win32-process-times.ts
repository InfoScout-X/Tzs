/**
 * Native Windows Win32 `GetProcessTimes` + Toolhelp32 process-tree CPU sampler via `koffi@3.1.1`.
 *
 * Replaces spawning `powershell.exe` / CIM WMI queries on Windows Watchdog inspection ticks
 * (~1-15 ms native syscall path instead of ~400 ms PowerShell process startup), while keeping
 * graceful degradation when `koffi` or kernel process inspection is unavailable (`§11.6`).
 * @module @tzs/worker-runtime/win32-process-times
 */

import { createRequire } from 'node:module'
import type { TreeCpuSample, WindowsProcessEntry } from './process-monitor.ts'
import { buildTreeCpuSampleFromWindows } from './process-monitor.ts'

const TH32CS_SNAPPROCESS = 0x0000_0002
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116_444_736_000_000_000n
const TICKS_PER_MILLISECOND = 10_000n

/** Native process times sample read from Win32 `GetProcessTimes`. */
export interface Win32ProcessTimesSample {
  readonly pid: number
  readonly creationDate?: string
  readonly totalProcessorTimeMs: number
}

/** Result returned by {@link sampleWindowsProcessTreeKoffi}. */
export type Win32KoffiTreeSampleResult =
  | { readonly kind: 'ok'; readonly sample: TreeCpuSample }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable'; readonly reason: string }

interface KoffiLike {
  load(lib: string): {
    func(conv: string, name: string, ret: unknown, args: unknown[]): (...args: unknown[]) => unknown
  }
  pointer(type: string): unknown
  address(ptr: unknown): bigint
}

interface Kernel32TimesBindings {
  readonly koffi: KoffiLike
  createToolhelp32Snapshot(flags: number, pid: number): unknown
  process32FirstW(snapshot: unknown, entry: Buffer): number
  process32NextW(snapshot: unknown, entry: Buffer): number
  openProcess(desiredAccess: number, inheritHandle: number, pid: number): unknown
  getProcessTimes(handle: unknown, creation: Buffer, exit: Buffer, kernel: Buffer, user: Buffer): number
  closeHandle(handle: unknown): number
}

let cachedBindings: Kernel32TimesBindings | null | undefined

function loadBindings(): Kernel32TimesBindings | undefined {
  if (process.platform !== 'win32') return undefined
  if (cachedBindings === null) return undefined
  if (cachedBindings !== undefined) return cachedBindings

  try {
    const req = createRequire(import.meta.url)
    const koffi = req('koffi') as KoffiLike
    const kernel32 = koffi.load('kernel32.dll')
    const PVOID = koffi.pointer('void')
    const createToolhelp32Snapshot = kernel32.func('__stdcall', 'CreateToolhelp32Snapshot', PVOID, ['uint32', 'uint32']) as Kernel32TimesBindings['createToolhelp32Snapshot']
    const process32FirstW = kernel32.func('__stdcall', 'Process32FirstW', 'int', [PVOID, 'uint8*']) as Kernel32TimesBindings['process32FirstW']
    const process32NextW = kernel32.func('__stdcall', 'Process32NextW', 'int', [PVOID, 'uint8*']) as Kernel32TimesBindings['process32NextW']
    const openProcess = kernel32.func('__stdcall', 'OpenProcess', PVOID, ['uint32', 'int', 'uint32']) as Kernel32TimesBindings['openProcess']
    const getProcessTimes = kernel32.func('__stdcall', 'GetProcessTimes', 'int', [PVOID, 'uint8*', 'uint8*', 'uint8*', 'uint8*']) as Kernel32TimesBindings['getProcessTimes']
    const closeHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', [PVOID]) as Kernel32TimesBindings['closeHandle']

    cachedBindings = {
      koffi,
      createToolhelp32Snapshot,
      process32FirstW,
      process32NextW,
      openProcess,
      getProcessTimes,
      closeHandle,
    }
    return cachedBindings
  } catch {
    cachedBindings = null
    return undefined
  }
}

function isInvalidHandle(koffi: KoffiLike, handle: unknown): boolean {
  if (handle === null || handle === undefined) return true
  const addr = koffi.address(handle)
  return addr === 0n || addr === 0xffff_ffff_ffff_ffffn || addr === 0xffff_ffffn
}

/**
 * Decode a little-endian 8-byte Win32 `FILETIME` struct into 100-nanosecond ticks.
 * Throws if `buf.byteLength < 8`.
 */
export function filetimeBufferToTicks(buf: Buffer): bigint {
  if (buf.byteLength < 8) {
    throw new RangeError(`Expected at least 8 bytes for FILETIME, received ${String(buf.byteLength)}`)
  }
  const low = BigInt(buf.readUInt32LE(0))
  const high = BigInt(buf.readUInt32LE(4))
  return (high << 32n) | low
}

/**
 * Convert Win32 100-nanosecond `FILETIME` duration ticks into milliseconds (rounded to 3 decimals).
 */
export function filetimeTicksToMs(ticks: bigint): number {
  if (ticks <= 0n) return 0
  const wholeMs = ticks / TICKS_PER_MILLISECOND
  const remMicroTenths = ticks % TICKS_PER_MILLISECOND
  return Math.round((Number(wholeMs) + Number(remMicroTenths) / 10_000) * 1000) / 1000
}

/**
 * Convert a Win32 `FILETIME` creation timestamp (100 ns intervals since 1601-01-01 UTC)
 * into an ISO 8601 UTC string, or `undefined` when invalid/before Unix epoch.
 */
export function filetimeToIsoUtc(creationTicks: bigint): string | undefined {
  if (creationTicks <= WINDOWS_TO_UNIX_EPOCH_TICKS) return undefined
  const unixMsBig = (creationTicks - WINDOWS_TO_UNIX_EPOCH_TICKS) / TICKS_PER_MILLISECOND
  const unixMs = Number(unixMsBig)
  if (!Number.isSafeInteger(unixMs)) return undefined
  const date = new Date(unixMs)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/**
 * Read creation timestamp and cumulative user+kernel CPU milliseconds for a live Win32 PID
 * using `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` + `GetProcessTimes`.
 */
export function readWin32ProcessTimes(pid: number): Win32ProcessTimesSample | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const bindings = loadBindings()
  if (bindings === undefined) return undefined

  const handle = bindings.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (isInvalidHandle(bindings.koffi, handle)) return undefined

  try {
    const creation = Buffer.allocUnsafe(8)
    const exit = Buffer.allocUnsafe(8)
    const kernel = Buffer.allocUnsafe(8)
    const user = Buffer.allocUnsafe(8)
    const ok = bindings.getProcessTimes(handle, creation, exit, kernel, user)
    if (ok === 0) return undefined

    const creationDate = filetimeToIsoUtc(filetimeBufferToTicks(creation))
    const totalCpuTicks = filetimeBufferToTicks(kernel) + filetimeBufferToTicks(user)
    return {
      pid,
      ...(creationDate === undefined ? {} : { creationDate }),
      totalProcessorTimeMs: filetimeTicksToMs(totalCpuTicks),
    }
  } finally {
    bindings.closeHandle(handle)
  }
}

interface SnapshotProcessRelation {
  readonly pid: number
  readonly ppid: number
}

function enumerateSnapshotProcesses(bindings: Kernel32TimesBindings): SnapshotProcessRelation[] | undefined {
  const snapshot = bindings.createToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (isInvalidHandle(bindings.koffi, snapshot)) return undefined

  const is32Bit = process.arch === 'ia32'
  const entrySize = is32Bit ? 556 : 568
  const ppidOffset = is32Bit ? 24 : 32
  const pidOffset = 8
  const entry = Buffer.alloc(entrySize)
  const relations: SnapshotProcessRelation[] = []

  try {
    entry.writeUInt32LE(entrySize, 0)
    if (bindings.process32FirstW(snapshot, entry) === 0) {
      return undefined
    }
    do {
      relations.push({
        pid: entry.readUInt32LE(pidOffset),
        ppid: entry.readUInt32LE(ppidOffset),
      })
      entry.writeUInt32LE(entrySize, 0)
    } while (bindings.process32NextW(snapshot, entry) !== 0)
    return relations
  } finally {
    bindings.closeHandle(snapshot)
  }
}

/**
 * Sample cumulative CPU time across `rootPid` and its live Windows descendants directly
 * through `kernel32.dll` (`CreateToolhelp32Snapshot` + `GetProcessTimes`).
 */
export function sampleWindowsProcessTreeKoffi(rootPid: number): Win32KoffiTreeSampleResult {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { kind: 'not-found' }
  }
  const bindings = loadBindings()
  if (bindings === undefined) {
    return { kind: 'unavailable', reason: 'koffi Win32 bindings are unavailable on this host' }
  }

  const relations = enumerateSnapshotProcesses(bindings)
  if (relations === undefined) {
    return { kind: 'unavailable', reason: 'CreateToolhelp32Snapshot failed' }
  }

  const byPid = new Map<number, SnapshotProcessRelation>()
  const childrenOf = new Map<number, number[]>()
  for (const rel of relations) {
    byPid.set(rel.pid, rel)
    const list = childrenOf.get(rel.ppid)
    if (list === undefined) childrenOf.set(rel.ppid, [rel.pid])
    else list.push(rel.pid)
  }

  const rootRel = byPid.get(rootPid)
  if (rootRel === undefined) {
    return { kind: 'not-found' }
  }

  const visited = new Set<number>([rootPid])
  const queue: number[] = [rootPid]
  const entries: WindowsProcessEntry[] = []

  while (queue.length > 0) {
    const pid = queue.shift()
    if (pid === undefined) break
    const rel = byPid.get(pid)
    if (rel === undefined) continue

    const times = readWin32ProcessTimes(pid)
    if (times === undefined) {
      if (pid === rootPid) {
        return { kind: 'unavailable', reason: `GetProcessTimes failed for root PID ${String(rootPid)}` }
      }
      // Skip child processes that exited concurrently between snapshot and OpenProcess;
      // the caller's tree-change check treats any member difference as hot (§11.6).
      continue
    }

    entries.push({
      pid: rel.pid,
      ppid: rel.ppid,
      ...(times.creationDate === undefined ? {} : { creationDate: times.creationDate }),
      totalProcessorTimeMs: times.totalProcessorTimeMs,
    })

    for (const childPid of childrenOf.get(pid) ?? []) {
      if (visited.has(childPid)) continue
      visited.add(childPid)
      queue.push(childPid)
    }
  }

  const sample = buildTreeCpuSampleFromWindows(rootPid, entries)
  return sample === undefined ? { kind: 'not-found' } : { kind: 'ok', sample }
}
