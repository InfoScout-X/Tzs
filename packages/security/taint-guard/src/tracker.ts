// reuse-exempt: Turn and delegation bookkeeping implements the Tzs-specific taint and approval lifecycle.
import type { TaintLabel, TaintOrigin, TrustLevel } from '@tzs/contracts'

import { createTaintLabel, tagUntrustedContent, type TaggedContent, type TaintContentMeta } from './envelope.ts'

interface TurnState {
  turnId?: string
  readonly labels: Map<string, TaintLabel>
  readonly approvals: Set<string>
}

const trustLevels: readonly TrustLevel[] = ['trusted-owner', 'workspace-file', 'untrusted-external']

export class SessionTaintTracker {
  readonly #turns = new Map<string, TurnState>()
  readonly #parents = new Map<string, string>()

  startTurn(sessionId: string, turnId: string, freshOwnerInput = true): void {
    const state = this.#get(sessionId)
    if (state.turnId === turnId) return
    if (state.turnId !== undefined && freshOwnerInput) this.clearTurnTaint(sessionId)
    this.#get(sessionId).turnId = turnId
  }

  recordOwnerInput(sessionId: string): TaintLabel {
    const label = createTaintLabel('tool-output', 'trusted-owner')
    this.#add(sessionId, label)
    return label
  }

  ingest(sessionId: string, origin: TaintOrigin, rawText: string, meta?: TaintContentMeta): TaggedContent {
    const tagged = tagUntrustedContent(origin, rawText, meta)
    this.#add(sessionId, tagged.label)
    return tagged
  }

  labels(sessionId: string): readonly TaintLabel[] {
    return [...(this.#turns.get(sessionId)?.labels.values() ?? [])]
  }

  trustLevel(sessionId: string): TrustLevel {
    return this.labels(sessionId).reduce<TrustLevel>((greatest, label) =>
      trustLevels.indexOf(label.trustLevel) > trustLevels.indexOf(greatest) ? label.trustLevel : greatest,
    'trusted-owner')
  }

  hasUntrustedTaint(sessionId: string): boolean {
    return this.trustLevel(sessionId) === 'untrusted-external'
  }

  inheritFromParent(parentId: string, childId: string): void {
    for (let cursor: string | undefined = parentId; cursor !== undefined; cursor = this.#parents.get(cursor)) {
      if (cursor === childId) throw new Error('Taint delegation cannot form a cycle')
    }
    const previous = this.#parents.get(childId)
    if (previous !== undefined && previous !== parentId) throw new Error('Taint delegation parent cannot change')
    this.#parents.set(childId, parentId)
    for (const label of this.labels(parentId)) {
      if (label.trustLevel === 'untrusted-external') this.#add(childId, label)
    }
  }

  clearTurnTaint(sessionId: string): void {
    this.#turns.delete(sessionId)
    const parentId = this.#parents.get(sessionId)
    if (parentId !== undefined) this.inheritFromParent(parentId, sessionId)
  }

  releaseSession(sessionId: string): void {
    this.#turns.delete(sessionId)
    this.#parents.delete(sessionId)
    for (const [childId, parentId] of this.#parents) {
      if (parentId === sessionId) this.#parents.delete(childId)
    }
  }

  grantOneTimeApproval(sessionId: string, actionFingerprint: string): void {
    this.#get(sessionId).approvals.add(actionFingerprint)
  }

  consumeOneTimeApproval(sessionId: string, actionFingerprint: string): boolean {
    return this.#turns.get(sessionId)?.approvals.delete(actionFingerprint) ?? false
  }

  #get(sessionId: string): TurnState {
    let state = this.#turns.get(sessionId)
    if (state === undefined) {
      state = { labels: new Map(), approvals: new Set() }
      this.#turns.set(sessionId, state)
    }
    return state
  }

  #add(sessionId: string, label: TaintLabel): void {
    const pending = [sessionId]
    for (const id of pending) {
      const state = this.#get(id)
      if (state.labels.has(label.id)) continue
      state.labels.set(label.id, label)
      if (label.trustLevel !== 'untrusted-external') continue
      // Approval was given with the earlier evidence in view.
      state.approvals.clear()
      for (const [childId, parentId] of this.#parents) {
        if (parentId === id) pending.push(childId)
      }
    }
  }
}
