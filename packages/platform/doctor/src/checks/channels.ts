/**
 * Channel probe: messaging integrations detected by the host, via an injected port.
 *
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内各通道包在运行时自己握手，没有安装态巡检的同形签名
 * Q2 依赖方向合法吗 —— doctor 不得引用具体通道实现，只能经端口读探测结果
 * Q3 实例必须唯一吗 —— 探针只消费一次快照，不持有客户端连接
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 */

import type { DoctorCheckResult } from '@tzs/contracts'
import type { DoctorProbeContext } from '../types.ts'
import { checkResult, describeError } from './shared.ts'

/** Report messaging channels from the injected detection port. */
export async function runChannelsCheck(context: DoctorProbeContext): Promise<readonly DoctorCheckResult[]> {
  const port = context.ports.channels
  if (port === undefined) {
    return [checkResult('channels', 'channels.detected', 'pass', 'channel probe not wired; skipped')]
  }

  let channels: Awaited<ReturnType<NonNullable<typeof port>>>
  try {
    channels = await port()
  } catch (error) {
    return [
      checkResult(
        'channels',
        'channels.detected',
        'warn',
        `channel probe failed: ${describeError(error)}`,
        'retry the doctor once the host shell is responsive',
      ),
    ]
  }

  if (channels.length === 0) {
    return [checkResult('channels', 'channels.detected', 'pass', 'no messaging channel detected')]
  }

  return channels.map((channel) =>
    checkResult(
      'channels',
      `channels.${channel.channelId}`,
      channel.installed ? 'pass' : 'warn',
      channel.detail ?? (channel.installed ? 'installed' : 'not installed'),
      channel.installed ? undefined : `install the ${channel.channelId} command-line tool to enable this channel`,
    ),
  )
}
