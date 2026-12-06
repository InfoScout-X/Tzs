// 复用形态: F2 | 来源: packages/orchestration/worker-runtime:src/tools/guard.ts:137
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { DeliveryCheck, DeliveryContract, DeliveryReportPayload, ToolReceipt } from '@tzs/contracts'
import type { WorkspaceGuard } from './tools/guard.ts'

async function checkFile(
  guard: WorkspaceGuard | undefined,
  check: DeliveryContract['checks'][number],
  receipts: readonly ToolReceipt[],
): Promise<DeliveryCheck['errorCode']> {
  if (guard === undefined) return 'ARTIFACT_WORKSPACE_UNBOUND'
  try {
    const path = await guard.resolvePath(check.path, { allowRoot: false })
    if (!(await lstat(path)).isFile()) return 'ARTIFACT_NOT_FILE'
    if (check.expectedText !== undefined) {
      const expected = Buffer.from(check.expectedText)
      // Read only the expected length plus one byte, even if the file changes while open.
      const actual = Buffer.alloc(expected.length + 1)
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) return 'ARTIFACT_NOT_FILE'
        if (stat.size !== expected.length) return 'ARTIFACT_CONTENT_MISMATCH'
        let offset = 0
        while (offset < actual.length) {
          const { bytesRead } = await handle.read(actual, offset, actual.length - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        if (!actual.subarray(0, offset).equals(expected)) return 'ARTIFACT_CONTENT_MISMATCH'
      } finally {
        await handle.close()
      }
    }
    if (!receipts.some(receipt => receipt.path === check.path && receipt.status === 'succeeded'
      && (receipt.toolName === 'write_file' || receipt.toolName === 'edit_file'))) {
      return 'ARTIFACT_CHANGE_UNCONFIRMED'
    }
    return undefined
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'ARTIFACT_MISSING' : 'ARTIFACT_UNREADABLE'
  }
}

export async function verifyDelivery(
  guard: WorkspaceGuard | undefined,
  contract: DeliveryContract | undefined,
  toolReceipts: ToolReceipt[],
  changedFiles: ReadonlySet<string>,
): Promise<DeliveryReportPayload> {
  const checks: DeliveryCheck[] = []
  for (const check of contract?.checks ?? []) {
    const errorCode = await checkFile(guard, check, toolReceipts)
    checks.push({ kind: check.kind, path: check.path, status: errorCode === undefined ? 'passed' : 'failed', errorCode })
  }
  return {
    toolReceipts: [...toolReceipts],
    verification: {
      status: contract === undefined ? 'not_applicable' : checks.every(check => check.status === 'passed') ? 'passed' : 'failed',
      ...(contract === undefined ? {} : { contractRevision: contract.revision }),
      checks,
      changedFiles: [...changedFiles],
      verifiedAt: new Date().toISOString(),
      verifier: 'host-sandbox-v1',
    },
  }
}

