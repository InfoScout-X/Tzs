// 复用形态: F2 | 来源: packages/orchestration/core:src/stage.ts:86
import { DeliveryContract, DeliveryReportPayload, type TicketRecordValue } from '@tzs/contracts'
import type { Store } from '@tzs/orchestration-store'
import { latestAssignment, type TicketStage } from './stage.ts'

export function readDeliveryContract(store: Store, ticketId: string): DeliveryContract | undefined {
  const row = store.one<{ value: string }>(
    'SELECT value FROM domain_event WHERE aggregate_id = ? AND aggregate_seq = 1',
    ticketId,
  )
  if (row === undefined) return undefined
  const raw = (JSON.parse(row.value) as Record<string, unknown>)['deliveryContract']
  return raw === undefined ? undefined : DeliveryContract.parse(raw)
}

export function reportMatchesContract(
  ticket: TicketRecordValue,
  assignmentId: string,
  contract: DeliveryContract,
  payload: DeliveryReportPayload | undefined,
): boolean {
  if (payload === undefined) return false
  const { verification, toolReceipts } = payload
  return verification.contractRevision === contract.revision && verification.status === 'passed'
    && verification.checks.length === contract.checks.length
    && contract.checks.every((check, index) =>
      verification.checks[index]?.path === check.path && verification.changedFiles.includes(check.path)
      && toolReceipts.some(receipt => receipt.ticketId === ticket.id && receipt.assignmentId === assignmentId
        && receipt.path === check.path && receipt.status === 'succeeded'
        && (receipt.toolName === 'write_file' || receipt.toolName === 'edit_file')),
    )
}

export function readDeliveryAcceptance(store: Store, ticket: TicketRecordValue, stage: TicketStage) {
  const assignment = latestAssignment(ticket)
  const contract = readDeliveryContract(store, ticket.id)
  const row = assignment?.report === undefined ? undefined : store.one<{ value: string }>(
    `SELECT value FROM domain_event
      WHERE aggregate_id = ? AND to_state = 'ended' AND reason = ? AND at = ?
      ORDER BY aggregate_seq DESC LIMIT 1`,
    assignment.id, assignment.report.state, assignment.report.at,
  )
  const raw = row === undefined ? undefined : (JSON.parse(row.value) as Record<string, unknown>)['reportPayload']
  const payload = raw === undefined ? undefined : DeliveryReportPayload.parse(raw)
  const canReview = stage.stage === 'person' && stage.action === 'review' && assignment?.state === 'ended'
    && assignment.report?.state === 'ready' && assignment.report.summary.trim() !== ''
    && store.one(
      "SELECT 1 FROM delivery WHERE ticket_id = ? AND attempt > ? AND state IN ('queued', 'delivered', 'consumed') LIMIT 1",
      ticket.id, assignment.attempt,
    ) === undefined
  return {
    acceptanceEligible: canReview && (contract === undefined
      || reportMatchesContract(ticket, assignment.id, contract, payload)),
    ...(payload === undefined ? {} : { verification: payload.verification }),
  }
}

