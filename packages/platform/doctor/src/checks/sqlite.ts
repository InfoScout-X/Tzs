/**
 * SQLite probe: read-only integrity and schema-version report for every known store.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内 store 包只负责自己的库，没有多库健康巡检的同形签名
 * Q2 依赖方向合法吗 —— 探针必须容忍库缺失与损坏，store 包会直接抛错，语义不同
 * Q3 实例必须唯一吗 —— 只读探针不持有连接，不存在单例约束
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DoctorCheckResult } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Stores the doctor looks for, relative to the state directory. */
const KNOWN_STORES = [
  'orchestrator.sqlite',
  'agent-runs.sqlite',
  'sessions.sqlite',
  join('memory', 'ame.sqlite'),
  'autoloop.sqlite',
] as const

interface StoreReport {
  readonly status: DoctorCheckResult['status']
  readonly summary: string
  readonly remediation?: string
}

function readQuickCheck(database: DatabaseSync): string {
  const rows = database.prepare('PRAGMA quick_check').all()
  const messages = rows.map((row) => String(Object.values(row)[0] ?? '')).filter((value) => value !== 'ok')
  return messages.length === 0 ? 'ok' : messages.join('; ')
}

function readUserVersion(database: DatabaseSync): number {
  const row = database.prepare('PRAGMA user_version').get()
  const value = row === undefined ? 0 : Object.values(row)[0]
  return typeof value === 'number' ? value : Number(value ?? 0)
}

function inspectStore(path: string): StoreReport {
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(path, { readOnly: true })
    const integrity = readQuickCheck(database)
    if (integrity !== 'ok') {
      return {
        status: 'fail',
        summary: `integrity check failed: ${integrity}`,
        remediation: 'restore the store from the newest verified backup before starting the runtime',
      }
    }
    return { status: 'pass', summary: `quick_check ok, user_version ${String(readUserVersion(database))}` }
  } catch (error) {
    // A corrupt file fails on the first statement, so the open alone proves nothing.
    return {
      status: 'fail',
      summary: `unreadable store: ${describeError(error)}`,
      remediation: 'quarantine the file and restore from backup; the runtime will refuse to start on a corrupt store',
    }
  } finally {
    database?.close()
  }
}

/** Report every store that exists under the state directory. */
export async function runSqliteCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  const results: DoctorCheckResult[] = []
  let scanned = 0

  for (const relative of KNOWN_STORES) {
    const path = join(context.stateDir, relative)
    try {
      const info = await stat(path)
      if (!info.isFile()) continue
      scanned += 1
      const report = inspectStore(path)
      results.push(
        checkResult(
          'sqlite',
          `sqlite.${relative.replace(/[\\/]/gu, '-')}`,
          report.status,
          `${relative}: ${report.summary} (${String(info.size)} bytes)`,
          report.remediation,
        ),
      )
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') continue
      results.push(
        checkResult(
          'sqlite',
          `sqlite.${relative.replace(/[\\/]/gu, '-')}`,
          'warn',
          `${relative}: not inspectable (${describeError(error)})`,
          'check that the state directory is readable by the current user',
        ),
      )
    }
  }

  if (scanned === 0) {
    results.push(checkResult('sqlite', 'sqlite.stores', 'pass', 'no stores present yet'))
  }

  return results
}
