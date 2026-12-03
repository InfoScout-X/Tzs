/**
 * Provider probe: configured model channels and their health, via an injected port.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内 llm-providers 负责调度与失败转移，没有只读健康汇总的同形接口
 * Q2 依赖方向合法吗 —— doctor 不得引用 provider 实现，只能经端口拿现成健康态
 * Q3 实例必须唯一吗 —— 探针只在调用瞬间读取端口返回的快照，不持有实例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import type { DoctorCheckResult, ProviderHealthState } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

function summarize(states: readonly ProviderHealthState[]): readonly DoctorCheckResult[] {
  if (states.length === 0) {
    return [
      checkResult(
        'providers',
        'providers.configured',
        'warn',
        'no provider configured',
        'add at least one model channel in the composition root before running agents',
      ),
    ]
  }

  const results: DoctorCheckResult[] = []
  const healthy = states.filter((state) => state.status === 'healthy').length
  const label = `${String(healthy)}/${String(states.length)} provider channels healthy`
  results.push(
    checkResult(
      'providers',
      'providers.configured',
      healthy === states.length ? 'pass' : healthy === 0 ? 'fail' : 'warn',
      label,
      healthy === states.length ? undefined : 'inspect the exhausted or disabled channels in the runtime log',
    ),
  )

  for (const state of states) {
    if (state.status === 'healthy') continue
    results.push(
      checkResult(
        'providers',
        `providers.${state.providerId}.${state.modelId}`,
        state.status === 'disabled' ? 'fail' : 'warn',
        `${state.status} after ${String(state.consecutiveFailures)} consecutive failure(s)`,
        state.status === 'disabled'
          ? 're-enable the channel once its credentials are valid again'
          : 'wait for the cooldown to elapse, or fail over to another channel',
      ),
    )
  }

  return results
}

/** Report configured model channels from the injected health port. */
export async function runProvidersCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  const port = context.ports.providers
  if (port === undefined) {
    return [checkResult('providers', 'providers.configured', 'pass', 'provider probe not wired; skipped')]
  }
  try {
    return summarize(await port())
  } catch (error) {
    return [
      checkResult(
        'providers',
        'providers.configured',
        'warn',
        `provider probe failed: ${describeError(error)}`,
        'retry the doctor once the composition root is loadable',
      ),
    ]
  }
}
