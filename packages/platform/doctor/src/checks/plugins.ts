/**
 * Plugin probe: per-profile manifests and whether an operation ledger is stuck.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内 plugin-manager 会安装与升级，没有只读清单校验的同形入口
 * Q2 依赖方向合法吗 —— doctor 不得引用插件管理器，只能自己按 schema 读发现事实
 * Q3 实例必须唯一吗 —— 纯文件读取，不存在注册表或安装器单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DoctorCheckResult } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Highest `operations.json` schema this build understands. */
const SUPPORTED_OPERATIONS_SCHEMA = 1

interface OperationsLedger {
  readonly schemaVersion?: unknown
  readonly state?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return asRecord(JSON.parse(await readFile(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function inspectProfile(profilesDir: string, name: string): Promise<readonly DoctorCheckResult[]> {
  const directory = join(profilesDir, name)
  const results: DoctorCheckResult[] = []

  try {
    const manifest = await readJson(join(directory, 'package.json'))
    if (manifest === undefined) {
      results.push(
        checkResult(
          'plugins',
          `plugins.${name}.package`,
          'warn',
          'profile directory has no package.json',
          'remove the stray directory or restore the profile manifest',
        ),
      )
    } else {
      const label =
        typeof manifest['name'] === 'string' && typeof manifest['version'] === 'string'
          ? `${manifest['name']}@${manifest['version']}`
          : 'manifest without name or version'
      results.push(checkResult('plugins', `plugins.${name}.package`, 'pass', label))
    }

    const operations = (await readJson(join(directory, 'operations.json'))) as OperationsLedger | undefined
    if (operations === undefined) {
      return results
    }
    const schemaVersion = typeof operations.schemaVersion === 'number' ? operations.schemaVersion : 0
    const state = typeof operations.state === 'string' ? operations.state : 'idle'
    if (state === 'recovery_required') {
      results.push(
        checkResult(
          'plugins',
          `plugins.${name}.operations`,
          'fail',
          `operations ledger is stuck in recovery_required (schema ${String(schemaVersion)})`,
          'run the plugin recovery command for this profile before starting the runtime',
        ),
      )
    } else if (schemaVersion > SUPPORTED_OPERATIONS_SCHEMA) {
      results.push(
        checkResult(
          'plugins',
          `plugins.${name}.operations`,
          'warn',
          `operations schema ${String(schemaVersion)} is newer than ${String(SUPPORTED_OPERATIONS_SCHEMA)}`,
          'upgrade the runtime before running this profile',
        ),
      )
    } else {
      results.push(
        checkResult('plugins', `plugins.${name}.operations`, 'pass', `ledger ${state} (schema ${String(schemaVersion)})`),
      )
    }
  } catch (error) {
    results.push(
      checkResult(
        'plugins',
        `plugins.${name}`,
        'warn',
        `profile not readable: ${describeError(error)}`,
        'check the file permissions of the composition root',
      ),
    )
  }

  return results
}

/** Report every profile directory under the composition root. */
export async function runPluginsCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  let entries
  try {
    entries = await readdir(context.profilesDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [checkResult('plugins', 'plugins.profiles', 'pass', 'no composition root yet')]
    }
    return [
      checkResult(
        'plugins',
        'plugins.profiles',
        'warn',
        `composition root not readable: ${describeError(error)}`,
        'check the file permissions of the composition root',
      ),
    ]
  }

  const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  if (directories.length === 0) {
    return [checkResult('plugins', 'plugins.profiles', 'pass', 'composition root holds no profile')]
  }

  const results: DoctorCheckResult[] = []
  for (const name of directories) {
    results.push(...(await inspectProfile(context.profilesDir, name)))
  }
  return results
}
