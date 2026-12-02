/**
 * Probe runner: eight isolated read-only checks with a per-probe deadline.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有并行探针调度器，app-boot 的启动序列是强序且有依赖
 * Q2 依赖方向合法吗 —— doctor 不得引用 app-boot，调度语义也不同（隔离降级而非依赖失败）
 * Q3 实例必须唯一吗 —— 纯函数式调度，不持有运行器单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { DoctorCheckCategory, DoctorCheckResult } from '@tzs/contracts'
import type { DoctorCheckOptions, DoctorProbe, DoctorProbeContext } from './types.ts'
import { runChannelsCheck } from './checks/channels.ts'
import { runCrashpadCheck } from './checks/crashpad.ts'
import { runCredentialsCheck } from './checks/credentials.ts'
import { runDebtCheck } from './checks/debt.ts'
import { runEnvCheck } from './checks/env.ts'
import { runPluginsCheck } from './checks/plugins.ts'
import { runProvidersCheck } from './checks/providers.ts'
import { runSqliteCheck } from './checks/sqlite.ts'
import { checkResult, describeError } from './checks/shared.ts'

/** Per-probe deadline; a probe that overruns is reported, never silently dropped. */
export const DEFAULT_PROBE_TIMEOUT_MS = 3_000

/** Probe order; also the order of results for a healthy run. */
export const DOCTOR_CATEGORIES: readonly DoctorCheckCategory[] = [
  'env',
  'sqlite',
  'credentials',
  'providers',
  'channels',
  'plugins',
  'crashpad',
  'debt',
]

const DEFAULT_PROBES: Readonly<Record<DoctorCheckCategory, DoctorProbe>> = {
  env: runEnvCheck,
  sqlite: runSqliteCheck,
  credentials: runCredentialsCheck,
  providers: runProvidersCheck,
  channels: runChannelsCheck,
  plugins: runPluginsCheck,
  crashpad: runCrashpadCheck,
  debt: runDebtCheck,
}

function currentUserName(): string {
  try {
    return userInfo().username
  } catch {
    return process.env['USER'] ?? process.env['USERNAME'] ?? 'unknown'
  }
}

/**
 * Identity defaults shared with the bundler: an OS user's home and name are
 * generalized in every payload, whether the caller passed them or not.
 */
export function resolveIdentityDefault(
  options: DoctorCheckOptions,
): { readonly homeDir: string; readonly userName: string } {
  return {
    homeDir: options.homeDir ?? homedir(),
    userName: options.userName ?? currentUserName(),
  }
}

function resolveContext(options: DoctorCheckOptions): DoctorProbeContext {
  const env = options.env ?? process.env
  const { homeDir, userName } = resolveIdentityDefault(options)
  const stateDir = options.stateDir ?? env['TZS_HOME'] ?? join(homeDir, '.tzs')
  return {
    stateDir,
    profilesDir: options.profilesDir ?? join(stateDir, 'profiles'),
    crashDir: options.crashDir ?? join(stateDir, 'crashpad'),
    workspaceRoot: options.workspaceRoot,
    homeDir,
    userName,
    env,
    now: options.now ?? Date.now,
    ports: options.ports ?? {},
  }
}

/** Reject after `ms`, so one hung probe cannot stall the whole report. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`probe exceeded ${String(ms)}ms`))
    }, ms)
    timer.unref()
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

async function runProbe(
  category: DoctorCheckCategory,
  probe: DoctorProbe,
  context: DoctorProbeContext,
  timeoutMs: number,
): Promise<readonly DoctorCheckResult[]> {
  try {
    return await withDeadline(Promise.resolve(probe(context)), timeoutMs)
  } catch (error) {
    return [
      checkResult(
        category,
        `${category}.probe`,
        'warn',
        `probe did not complete: ${describeError(error)}`,
        `re-run the doctor; if it repeats, inspect the ${category} probe inputs by hand`,
      ),
    ]
  }
}

/**
 * Run the eight read-only probes, each isolated behind its own deadline.
 *
 * A probe that throws or overruns degrades to one `warn` result; the remaining
 * probes always run, and results keep {@link DOCTOR_CATEGORIES} order.
 */
export async function runDoctorChecks(
  options: DoctorCheckOptions = {},
): Promise<readonly DoctorCheckResult[]> {
  const context = resolveContext(options)
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const overrides = options.probes ?? {}

  const batches = await Promise.all(
    DOCTOR_CATEGORIES.map((category) =>
      runProbe(category, overrides[category] ?? DEFAULT_PROBES[category], context, timeoutMs),
    ),
  )

  return batches.flat()
}
