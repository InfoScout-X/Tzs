/**
 * Crashpad probe: counts and timestamps only. Dump bytes are never read or bundled.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有崩溃转储巡检，telemetry 只上报计数且不认识 dump 目录
 * Q2 依赖方向合法吗 —— doctor 不得引用 telemetry，只能自己读元数据
 * Q3 实例必须唯一吗 —— 只读枚举，不存在 uploader 单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { DoctorCheckResult } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Report only this many most-recent crash entries. */
const MAX_LISTED = 5

interface CrashEntry {
  readonly name: string
  readonly modifiedAt: number
  readonly bytes: number
}

/** Report crash-dump counts, newest timestamps, and sizes — never content. */
export async function runCrashpadCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  let entries: string[]
  try {
    entries = await readdir(context.crashDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [checkResult('crashpad', 'crashpad.reports', 'pass', 'no crash reports')]
    }
    return [
      checkResult(
        'crashpad',
        'crashpad.reports',
        'warn',
        `crash directory not readable: ${describeError(error)}`,
        'check the file permissions of the crash directory',
      ),
    ]
  }

  const dumps: CrashEntry[] = []
  for (const name of entries) {
    if (extname(name) !== '.dmp') continue
    try {
      const info = await stat(join(context.crashDir, name))
      if (!info.isFile()) continue
      dumps.push({ name, modifiedAt: info.mtimeMs, bytes: info.size })
    } catch {
      // A dump can vanish between readdir and stat; counts are indicative, not exact.
    }
  }

  if (dumps.length === 0) {
    return [checkResult('crashpad', 'crashpad.reports', 'pass', 'no crash reports')]
  }

  dumps.sort((left, right) => right.modifiedAt - left.modifiedAt)
  const newestDump = dumps[0]
  const newest = new Date(newestDump?.modifiedAt ?? context.now()).toISOString()
  const results: DoctorCheckResult[] = [
    checkResult(
      'crashpad',
      'crashpad.reports',
      dumps.length > MAX_LISTED ? 'warn' : 'pass',
      `${String(dumps.length)} crash dump(s), newest ${newestDump?.name ?? 'unknown'} at ${newest}; contents are not read`,
      dumps.length > MAX_LISTED
        ? 'clear stale crash dumps after triage so the directory stays scannable'
        : undefined,
    ),
  ]

  for (const dump of dumps.slice(0, MAX_LISTED)) {
    results.push(
      checkResult(
        'crashpad',
        `crashpad.${dump.name}`,
        'pass',
        `${dump.name}: ${String(dump.bytes)} bytes, modified ${new Date(dump.modifiedAt).toISOString()}`,
      ),
    )
  }

  return results
}
