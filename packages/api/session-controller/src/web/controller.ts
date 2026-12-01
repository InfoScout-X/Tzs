/** Web opening aggregation over one observation and a shared transforming buffer. */

import type { Context } from '@tzs/cordis'
import { remoteErrorOf } from '@tzs/typert-protocol'
import type { SessionHeader } from '@tzs/session'
import type { SessionObservation } from '@tzs/session-query'
import type { HistoryController } from '../history/controller.ts'
import { addressId, rejectNotFound } from '../history.ts'
import { EventListener, ListenerBuffer } from '../history/listener.ts'
import { history, projections, resolveHistoryRequest, validateObservationAddress } from '../history/controller.ts'
import type { SessionFollowFrame, SessionFollowRequest } from '../types.ts'

interface FollowOpeningOptions {
  readonly empty?: { readonly header: SessionHeader; readonly projections: NonNullable<SessionObservation['projections']> }
  readonly validateHeader?: (header: SessionHeader) => void
  readonly activateEmpty?: () => void
}

/** Combines opening data and consumes transformed listener output from one queue. */
export class WebController {

  /**
   * @param ctx - Host context carrying Session queries and identity projections.
   * @param historyController - passive reading and listener construction.
   * @param promote - background activation requested before an opening snapshot is delivered.
   */
  constructor(
    private readonly ctx: Context,
    private readonly historyController: HistoryController,
    private readonly promote: (observation: SessionObservation) => void,
  ) {}

  /**
   * Open a history snapshot and follow uncovered history and assistant notifications.
   * @param request - Session identity, page budget, assistant output and optional activation (default false).
   * @param signal - cancellation for opening and streaming.
   * @param options - an owner-provided empty baseline and additional ownership validation.
   * @returns an opening snapshot followed by uncovered queued increments.
   */
  async *follow(request: SessionFollowRequest, signal: AbortSignal, options?: FollowOpeningOptions): AsyncIterable<SessionFollowFrame> {
    const sessionId = addressId(request.address)
    const spec = resolveHistoryRequest(request)
    using queue = new ListenerBuffer<SessionFollowFrame>(this.ctx, signal)
    using listener = new EventListener(this.ctx, sessionId, signal, queue)
    const streams = this.historyController.streamsListener
    using assistantListener = request.assistantStream === true
      ? streams.bind(sessionId, signal, queue)
      : undefined
    using observation = await this.historyController.usingObservation({ sessionId, projection: true }, signal)
      .catch((error: unknown) => {
        if (remoteErrorOf(error)?.code === 'session/not-found') {
          if (options?.empty !== undefined && request.address.kind === 'session') return undefined
          rejectNotFound(request.address)
        }
        throw error
      })
    if (observation !== undefined) validateObservationAddress(request.address, observation)
    const snapshot = observation ?? options?.empty
    if (snapshot === undefined) rejectNotFound(request.address)
    options?.validateHeader?.(snapshot.header)
    let opening: SessionFollowFrame = {
      type: 'snapshot',
      header: { ...snapshot.header },
      projections: projections(snapshot),
      ...history(observation ?? { cursor: -1, events: [] }, spec),
    }
    listener.setCursor(opening.cursor)
    if (assistantListener !== undefined) {
      const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
      opening = { ...opening, assistantStream }
      assistantListener.setOrdinalCut(ordinal)
    }
    // Increments come from the queue, so the opening ends this lease in every branch;
    // activation continues on its own retained lease. Promotion starts before the opening is
    // delivered, so a consumer that stops after the snapshot still gets the activation it asked for.
    if (observation !== undefined && request.activate === true && !signal.aborted
      && observation.header.origin !== 'subagent' && observation.source === 'prepared') {
      const promotion = observation.retain()
      observation[Symbol.dispose]()
      try {
        this.promote(promotion)
      } catch (error: unknown) {
        promotion[Symbol.dispose]()
        throw error
      }
    } else {
      observation?.[Symbol.dispose]()
      if (observation === undefined && request.activate === true && !signal.aborted) options?.activateEmpty?.()
    }
    yield opening
    yield* queue.items()
  }
}
