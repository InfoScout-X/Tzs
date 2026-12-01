/**
 * Admission: whether a message is an explicit request, an inferred candidate, or ignored
 * (`§9.1.6`).
 *
 * The matrix is deliberately tiny and total: three cells crossed with three accept modes.
 * Anything that needs a judgement beyond it belongs to the assessor, not here — this function
 * decides whether work may start at all, and must be answerable without a model.
 * @module @tzs/core/admission
 */

import type { AdmissionCell, AcceptMode, Strength } from '@tzs/orchestration-store'

/** What intake decided about a message. */
export type Admission = 'explicit' | 'inferred' | 'ignore'

/**
 * The three cells of the matrix. A message lands in exactly one unless the sender is both
 * listed and addressing the agent, which `§9.1.6` gives no cell because it is always an
 * explicit request.
 */
export const ADMISSION_OPTIONS = {
  listedUnaddressed: ['inferred', 'ignore'],
  unlistedAddressed: ['explicit', 'inferred', 'ignore'],
  unlistedUnaddressed: ['inferred', 'ignore'],
} as const satisfies Record<AdmissionCell, readonly Admission[]>

/**
 * The `§9.1.6` matrix, mode by cell.
 *
 * `off` never admits anything, `observe` records every cell without opening a ticket, and
 * `auto` admits a listed sender's unaddressed message and an unlisted sender's addressed one
 * — but never guesses about a message that was neither listed nor addressed.
 */
const MATRIX = {
  off: { listedUnaddressed: 'ignore', unlistedAddressed: 'ignore', unlistedUnaddressed: 'ignore' },
  observe: { listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'inferred' },
  auto: { listedUnaddressed: 'inferred', unlistedAddressed: 'explicit', unlistedUnaddressed: 'ignore' },
} as const satisfies Record<AcceptMode, Record<AdmissionCell, Admission>>

/** The facts admission is decided from. */
export interface AdmissionInput {
  /** Accept mode in force for the scope (`§9.1.6`). */
  readonly mode: AcceptMode
  /** Whether the sender is on the scope's list. */
  readonly listed: boolean
  /** How the sender addressed the agent, if it did. */
  readonly addressed: 'mention' | 'direct' | undefined
}

/** Why admission reached its answer, for the decision record and for tests. */
export interface AdmissionResult {
  readonly admission: Admission
  /** Strength an accepted ticket would carry; `undefined` when nothing is admitted. */
  readonly strength: Strength | undefined
  /** The cell the message landed in, or `undefined` for the listed-and-addressed shortcut. */
  readonly cell: AdmissionCell | undefined
}

/**
 * Which cell a message belongs to.
 *
 * Listed-and-addressed has no cell: `§9.1.6` gives that column no table entry because the
 * sender stated the request themselves, so no matrix lookup can weaken it.
 * @param listed - whether the sender is on the scope's list.
 * @param addressed - how the sender addressed the agent, if it did.
 * @returns the cell, or `undefined` for listed-and-addressed.
 */
export function admissionCell(
  listed: boolean,
  addressed: 'mention' | 'direct' | undefined,
): AdmissionCell | undefined {
  if (listed) return addressed === undefined ? 'listedUnaddressed' : undefined
  return addressed === undefined ? 'unlistedUnaddressed' : 'unlistedAddressed'
}

/**
 * Decide admission for one message (`§9.1.6`).
 *
 * Listed-and-addressed resolves to explicit under `auto` and inferred under `observe`, so the
 * column has one answer per admitting mode rather than a table entry. `off` admits nothing at
 * all — the table's `off` row covers the shortcut column too, which is where this build
 * deliberately differs from the prototype: there the shortcut returned before the mode was
 * read, so a scope set to `off` still opened tickets for listed senders who addressed it.
 * @param input - mode, listing, and how the sender addressed the agent.
 * @returns the admission, the strength an accept would carry, and the cell used.
 */
export function admit(input: AdmissionInput): AdmissionResult {
  if (input.mode === 'off') return { admission: 'ignore', strength: undefined, cell: admissionCell(input.listed, input.addressed) }
  const cell = admissionCell(input.listed, input.addressed)
  const admission: Admission = cell === undefined
    ? input.mode === 'auto' ? 'explicit' : 'inferred'
    : MATRIX[input.mode][cell]
  return {
    admission,
    strength: admission === 'explicit' ? 'explicit' : admission === 'inferred' ? 'inferred' : undefined,
    cell,
  }
}
