/**
 * API-key admission for adapter packages that put a key in an HTTP header.
 *
 * 复用形态: F4 | 来源: packages/credentials/credentials:src/api-key.ts:37
 * 同步: 与 node_modules/@deepseek-ai/dsh-llm/src/api-key.ts (0.2.2-rc.5) 逐字相同
 * sync-upstream: yes | 上游 dsh-llm 与仓内 @tzs/credentials 各存一份同一实现，
 * 三者归一后本文件可改为再导出；在此之前保持本包零 peer 依赖（见下）。
 *
 * Why a copy rather than a re-export: `@tzs/credentials` is a Cordis service
 * package whose entry module constructs `CredentialProvider extends Service`
 * and resolves `@tzs/launch-environment` at module scope. Importing it here
 * would give every adapter that imports `@tzs/llm` a second service package and
 * an undeclared peer, so this package keeps the pure predicate local and the
 * assertion beside it. Q1 semantic identity holds verbatim; Q3 instance
 * uniqueness does not apply to a pure function.
 * @module @tzs/llm/api-key
 */

import { INVALID_CREDENTIAL_CODE } from './protocol/error.ts'
import { LlmError } from './protocol/llm-error.ts'

/**
 * Characters an HTTP header value carries verbatim and every known provider
 * key uses: printable ASCII, space excluded. A key outside this set cannot
 * reach any provider — `fetch` refuses to build the header — so this is a
 * transport invariant rather than one provider's policy. Latin-1 is excluded
 * deliberately: a header could carry it, but no provider issues it, and
 * admitting it trades a local explained refusal for an opaque 401.
 */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/

/** Why a supplied API key cannot be used. */
export type ApiKeyRejection = 'empty' | 'illegalCharacters'

/** The verdict on one supplied API key. */
export type ApiKeyCheck =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: ApiKeyRejection }

/**
 * Judge one *supplied* API key, trimming surrounding whitespace first.
 *
 * Trimming is silent because a padded key has one unambiguous reading; every
 * other defect is reported. Absence is a configuration state this function
 * never sees — a profile naming no credential authenticates through the
 * provider's own ambient discovery or OAuth — so callers decide whether a
 * value was supplied before asking.
 * @param raw - the key exactly as configured, stored, or typed.
 * @returns the trimmed key, or why it cannot be used.
 */
export function normalizeApiKey(raw: string): ApiKeyCheck {
  const value = raw.trim()
  if (value.length === 0) return { ok: false, reason: 'empty' }
  if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: 'illegalCharacters' }
  return { ok: true, value }
}

/**
 * Accept one supplied credential, or refuse it as unusable.
 *
 * A stored key arrives from the credentials seam, a `.env` line, or a shell
 * export, all of which pick up surrounding whitespace, so trimming is silent.
 * Anything else fails here rather than inside `fetch`, whose ByteString
 * refusal names a UTF-16 code point instead of the setting to change. The key
 * never enters the message: `ref` names where to fix it, and echoing any part
 * of a secret into a log or a UI is the failure this diagnosis avoids. The
 * Models page is named as the writer it usually is, not as the only one: the
 * same value can arrive from a hand-edited `.env` or a shell export in a
 * composition that mounts no credentials seam at all.
 * @param raw - the credential exactly as supplied.
 * @param pkg - the refusing package name, prefixed to the diagnostic.
 * @param ref - the credential reference the value resolved through.
 * @returns the trimmed, usable key.
 */
export function assertUsableApiKey(raw: string, pkg: string, ref: string): string {
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  throw new LlmError(
    checked.reason === 'empty'
      ? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key`
        + ' (the web Models page writes it) or export it in the launching environment'
      : `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry;`
        + ` set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  )
}
