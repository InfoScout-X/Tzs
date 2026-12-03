/**
 * Debt probe: counted `shortcut:` deferrals from an injected ledger or a workspace scan.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内 ponytail-debt 是技能脚本，没有可导入的台账契约
 * Q2 依赖方向合法吗 —— doctor 不得引用技能目录，只能自己走文件系统
 * Q3 实例必须唯一吗 —— 无状态统计，不存在缓存单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { readdir, readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { DoctorCheckResult } from '@tzs/contracts'
import type { DebtLedger, DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Cap the walk so a huge checkout cannot stall the doctor. */
const MAX_FILES = 4000

/** Directories whose contents never carry product deferrals. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'lib', 'dist', 'build', 'coverage'])

const SCANNED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts'])
const SHORTCUT_MARKER = /\/\/\s*shortcut:\s*(.+)$/gmu

async function collect(root: string, directory: string, notes: string[], budget: { files: number }): Promise<void> {
  let entries
  try {
    entries = await readdir(join(root, directory), { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    if (budget.files >= MAX_FILES) return
    const relative = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue
      await collect(root, relative, notes, budget)
      continue
    }
    if (!SCANNED_EXTENSIONS.has(extname(entry.name))) continue
    budget.files += 1
    try {
      const text = await readFile(join(root, relative), 'utf8')
      for (const match of text.matchAll(SHORTCUT_MARKER)) {
        const note = match[1]?.trim()
        if (note !== undefined && note.length > 0) notes.push(`${relative}: ${note}`)
      }
    } catch {
      // Unreadable files are skipped; counts stay indicative rather than exact.
    }
  }
}

/** Report counted `shortcut:` deferrals and a short sample of them. */
export async function runDebtCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  const port = context.ports.debt
  let ledger: DebtLedger
  if (port !== undefined) {
    try {
      ledger = await port()
    } catch (error) {
      return [
        checkResult(
          'debt',
          'debt.shortcuts',
          'warn',
          `debt ledger not readable: ${describeError(error)}`,
          'retry once the ledger source is reachable',
        ),
      ]
    }
  } else if (context.workspaceRoot === undefined) {
    return [checkResult('debt', 'debt.shortcuts', 'pass', 'no workspace root; debt scan skipped')]
  } else {
    const notes: string[] = []
    await collect(context.workspaceRoot, '', notes, { files: 0 })
    ledger = { shortcuts: notes.length, notes }
  }

  const results: DoctorCheckResult[] = [
    checkResult(
      'debt',
      'debt.shortcuts',
      'pass',
      `${String(ledger.shortcuts)} shortcut: deferral(s) recorded`,
      ledger.shortcuts === 0 ? undefined : 'review the ledger before a release cut',
    ),
  ]

  const notes = (ledger.notes ?? []).slice(0, 5)
  notes.forEach((note, index) => {
    results.push(checkResult('debt', `debt.shortcut-entry.${String(index + 1)}`, 'pass', note))
  })

  return results
}
