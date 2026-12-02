/**
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 本模块只有两个错误类，仓内没有同签名的备份域错误
 * Q2 依赖方向合法吗 —— 只依赖 @tzs/error 与 @tzs/contracts 顶层，无跨层引用
 * Q3 实例必须唯一吗 —— 错误类是被抛出的值，不存在单例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 * Fault classes for `@tzs/state-backup`. Both extend the repo error base so a caller can
 * route on `code` instead of parsing a message, and neither message ever echoes file
 * content, a passphrase, or a credential: R17 keeps plaintext out of every error path.
 */

import { V03_ERROR_CODES } from '@tzs/contracts'
import { TzsError } from '@tzs/error'

/** A backup container that cannot be opened, or a target state directory that is in use. */
export class StateBackupError extends TzsError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, V03_ERROR_CODES.E29, options)
  }
}

/** Sealing is required but this machine's backend is missing or unavailable. */
export class StateSealUnavailableError extends TzsError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, V03_ERROR_CODES.E18, options)
  }
}
