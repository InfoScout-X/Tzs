/**
 * 复用形态: F6 | 四问全否：
 * Q1 语义同构吗 —— 仓内没有等同的备份选项/结果类型，只有 contract 侧的三份 readonly 契约
 * Q2 依赖方向合法吗 —— 只从 @tzs/contracts 顶层导类型，无跨层引用
 * Q3 实例必须唯一吗 —— 纯类型声明，无运行时实例
 * Q4 演化要跟随吗 —— 不指向仓外上游，没有同步义务
 * Option and result shapes for `@tzs/state-backup`.
 *
 * The archive inventory, restore options and restore result are the frozen Wave 0
 * contracts (`@tzs/contracts`); this module adds only what the archive file itself
 * needs — where it lands, which key opens it, and the fault seam the swap tests use.
 * @module @tzs/state-backup/types
 */

import type { OsSealBackend, StateBackupManifest, StateRestoreOptions } from '@tzs/contracts'

/** Options accepted by {@link createStateBackup}. */
export interface StateBackupExportOptions {
  /** Directory holding the four Tzs state domains (`orchestrator.sqlite` and friends). */
  readonly stateDir: string
  /** Destination `.tzs-backup` file; missing parents are created and the file lands `0o600`. */
  readonly outputPath: string
  /** User passphrase. Only its scrypt derivative reaches the archive. */
  readonly passphrase: string
  /**
   * Sealing backend of the machine taking the backup. When it is available, sealed
   * credentials are unwrapped in memory and travel inside the encrypted container,
   * because an OS-sealed envelope is bound to the machine that produced it.
   */
  readonly sourceSealBackend?: OsSealBackend
  /**
   * Sealed credential store file name inside the state directory.
   *
   * Omitted — the default — exports every store {@link STATE_CREDENTIAL_DIRS} and
   * {@link STATE_CREDENTIAL_FILES} describe, so a desktop Host's `CredentialVault` records and
   * a legacy `credentials.json` both travel. A caller that names one file gets only that file.
   */
  readonly credentialsFileName?: string
}

/** What one export produced. */
export interface StateBackupExportResult {
  readonly outputPath: string
  readonly manifest: StateBackupManifest
  /** Credentials that were unwrapped and packed into the container, zero when sealing was skipped. */
  readonly sealedCredentialCount: number
}

/** Options accepted by {@link restoreStateBackup}: the frozen restore contract plus the archive key. */
export interface StateRestoreCallOptions extends StateRestoreOptions {
  readonly passphrase: string
  /**
   * Sealing backend of the machine restoring. Required only when the container carries
   * unwrapped credentials; they are sealed again with this machine's backend on the way in.
   */
  readonly targetSealBackend?: OsSealBackend
  /** Fault-injection seam: a throwing hook aborts the swap and proves the rollback. */
  readonly faults?: StateRestoreFaults
}

/** Fault-injection hooks used by tests; production callers omit them. */
export interface StateRestoreFaults {
  /** Test hook: another process may commit after the target snapshot. */
  readonly beforeTargetProbe?: () => void | Promise<void>
  /** Test hook: runs under the restore lock, before the final occupancy check. */
  readonly beforeRecheck?: () => void | Promise<void>
  /** Awaited before each staged file is moved into place; throwing aborts the swap. */
  readonly beforePlace?: (relativePath: string) => Promise<void> | void
}
