/**
 * Environment probe: runtime version, platform, home directory, and free space.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有运行时基线探针，版本下限与 remediations 只能按 S30 重写
 * Q2 依赖方向合法吗 —— doctor 不得引用 host 或 app-boot，无法复用其启动前置检查
 * Q3 实例必须唯一吗 —— 无状态只读探针，不存在单例约束
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { statfs } from 'node:fs/promises'
import type { DoctorCheckResult } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Lowest Node release the workspace declares in `engines`. */
const MIN_NODE: readonly [number, number] = [24, 9]

/** Warn below this much free space on the state volume. */
const LOW_FREE_BYTES = 512 * 1024 * 1024

function parseNodeVersion(version: string): readonly [number, number] {
  const [major = '0', minor = '0'] = version.replace(/^v/u, '').split('.')
  return [Number(major), Number(minor)]
}

function belowBaseline([major, minor]: readonly [number, number]): boolean {
  const [minMajor, minMinor] = MIN_NODE
  return major < minMajor || (major === minMajor && minor < minMinor)
}

/** Report the runtime baseline, filesystem shape, and free space of the state volume. */
export async function runEnvCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  const results: DoctorCheckResult[] = []
  const parsed = parseNodeVersion(process.versions.node)
  const supported = !belowBaseline(parsed)
  results.push(
    checkResult(
      'env',
      'env.node-version',
      supported ? 'pass' : 'fail',
      `node ${process.versions.node} on ${process.platform}/${process.arch}`,
      supported ? undefined : `upgrade node to >= ${MIN_NODE.join('.')} (engines.node)`,
    ),
  )

  try {
    const stats = await statfs(context.stateDir)
    const free = stats.bavail * stats.bsize
    const low = free < LOW_FREE_BYTES
    results.push(
      checkResult(
        'env',
        'env.disk-space',
        low ? 'warn' : 'pass',
        `${Math.floor(free / 1024 / 1024)} MiB free on the state volume`,
        low ? `free at least ${Math.floor(LOW_FREE_BYTES / 1024 / 1024)} MiB before writing bundles` : undefined,
      ),
    )
  } catch (error) {
    results.push(
      checkResult(
        'env',
        'env.disk-space',
        'warn',
        `state volume not readable: ${describeError(error)}`,
        'prove <stateDir> exists before running the doctor',
      ),
    )
  }

  return results
}
