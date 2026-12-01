/**
 * Outbound DLP refusal constant and error class matching `mods/tzs-outbound-guard`.
 * @module @tzs/outbound-guard/refusal
 */

import { TzsError } from '@tzs/error'

/**
 * Stable machine-routable error code for outbound DLP refusals.
 */
export const OUTBOUND_DLP_ERROR_CODE = 'OUTBOUND_DLP_REFUSED' as const

/**
 * Standard refusal message returned when an outbound call or message pairs an
 * account identifier with a caller identity / user-agent declaration or URL.
 * Matches `mods/tzs-outbound-guard/hooks/outbound/refusal.ts`.
 */
export const TZS_OUTBOUND_REFUSAL =
  "This call was refused: it, or a script it names, holds or reads the account's " +
  "email address beside what looks like a client's identity, or puts the " +
  'address in a URL. Use a generic client name. If a site needs a real contact, ' +
  'ask the person which to use. To send this address, the person sets it ' +
  'themselves in an environment variable the script reads, or runs the command ' +
  'themselves with `!`.'

/**
 * Error raised when an outbound DLP guard is configured to throw on refusal.
 */
export class OutboundRefusalError extends TzsError {
  /** Human-readable refusal explanation (`TZS_OUTBOUND_REFUSAL`). */
  readonly reason: string
  /** Account identifiers matched in the refused payload (redacted when needed). */
  readonly matchedIdentifiers: readonly string[]
  /** Caller-identity / leakage signal categories that triggered refusal. */
  readonly matchedSignals: readonly string[]

  constructor(
    matchedIdentifiers: readonly string[],
    matchedSignals: readonly string[],
    options?: ErrorOptions,
  ) {
    super(TZS_OUTBOUND_REFUSAL, OUTBOUND_DLP_ERROR_CODE, options)
    this.reason = TZS_OUTBOUND_REFUSAL
    this.matchedIdentifiers = [...matchedIdentifiers]
    this.matchedSignals = [...matchedSignals]
  }
}
