/**
 * Credential probe: directory permissions and OS-seal coverage, without reading values.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内 credentials-os-seal 负责封装与解封，没有覆盖率的只读巡检形态
 * Q2 依赖方向合法吗 —— 该包会解封载荷，doctor 绝不允许触碰明文，语义正好相反
 * Q3 实例必须唯一吗 —— 只读枚举，不存在后端单例或句柄约束
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { readdir, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { DoctorCheckResult } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Directory under the state home that holds credential material. */
const CREDENTIAL_DIR = 'credentials'

/** Suffixes that prove a record went through the OS seal. */
const SEALED_SUFFIXES = ['.sealed', '.sealed.json', '.tzs-os-sealed'] as const

/** Plaintext names the runtime migrated away from; seeing one is a regression. */
const PLAINTEXT_SUFFIXES = ['.credentials.yaml', '.credentials.json'] as const

function classify(name: string): 'sealed' | 'plaintext' | 'other' {
  if (SEALED_SUFFIXES.some((suffix) => name.endsWith(suffix))) return 'sealed'
  if (PLAINTEXT_SUFFIXES.some((suffix) => name.endsWith(suffix))) return 'plaintext'
  return extname(name) === '.json' ? 'plaintext' : 'other'
}

/** World- or group-readable files leak secrets to other local accounts. */
function isLoose(mode: number): boolean {
  return (mode & 0o077) !== 0
}

/** Report seal coverage and permission shape of the credential directory. */
export async function runCredentialsCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  const directory = join(context.stateDir, CREDENTIAL_DIR)
  let entries: string[]
  try {
    entries = await readdir(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return [checkResult('credentials', 'credentials.directory', 'pass', 'no credential directory yet')]
    }
    return [
      checkResult(
        'credentials',
        'credentials.directory',
        'warn',
        `credential directory not readable: ${describeError(error)}`,
        'check that the current user owns the credential directory',
      ),
    ]
  }

  const results: DoctorCheckResult[] = []
  const sealed = entries.filter((name) => classify(name) === 'sealed').length
  const plaintext = entries.filter((name) => classify(name) === 'plaintext')
  const total = sealed + plaintext.length

  if (plaintext.length > 0) {
    results.push(
      checkResult(
        'credentials',
        'credentials.plaintext',
        'warn',
        `${String(plaintext.length)} unsealed record(s) present (${plaintext.join(', ')})`,
        'run the credential migration to move these records into the OS seal backend',
      ),
    )
  }

  if (total > 0) {
    const covered = plaintext.length === 0
    results.push(
      checkResult(
        'credentials',
        'credentials.seal-coverage',
        covered ? 'pass' : 'warn',
        `${String(sealed)}/${String(total)} records sealed by the OS backend`,
        covered ? undefined : 'sealed records are the only ones the runtime will load after migration',
      ),
    )
  }

  if (process.platform !== 'win32') {
    try {
      const info = await stat(directory)
      const loose = isLoose(info.mode)
      results.push(
        checkResult(
          'credentials',
          'credentials.permissions',
          loose ? 'warn' : 'pass',
          loose ? 'directory is group- or world-readable' : 'directory is owner-only',
          loose ? 'restrict the credential directory to 0700' : undefined,
        ),
      )
    } catch (error) {
      results.push(
        checkResult(
          'credentials',
          'credentials.permissions',
          'warn',
          `permissions not inspectable: ${describeError(error)}`,
          'check that the current user owns the credential directory',
        ),
      )
    }
  }

  if (results.length === 0) {
    results.push(checkResult('credentials', 'credentials.directory', 'pass', 'credential directory holds no records'))
  }

  return results
}
