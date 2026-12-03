/**
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有「按字节流算十六进制摘要」的共享助手，各处都在 inline node:crypto
 * Q2 依赖方向合法吗 —— 只用 node:crypto，没有跨层引用
 * Q3 实例必须唯一吗 —— 无状态纯函数
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 * SHA-256 digests for the archive: one hex digest per entry, over the exact bytes stored.
 * @module @tzs/state-backup/hash
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { StateBackupError } from './errors.ts'

/** Digest a buffer as lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Digest a file by streaming it, so a large session transcript is never held whole.
 * @param path - file to read.
 * @returns lowercase hex digest.
 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(path)
  try {
    for await (const chunk of stream) hash.update(chunk as Buffer)
  } catch (error) {
    throw new StateBackupError(`could not read ${path}`, { cause: error })
  }
  return hash.digest('hex')
}
