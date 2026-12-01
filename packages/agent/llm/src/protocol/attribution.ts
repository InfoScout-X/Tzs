/**
 * Centralize the non-secret product identity every provider request sends as `User-Agent`, keeping
 * adapters from drifting.
 *
 * App-attribution vocabulary for provider requests.
 * @module @tzs/llm/attribution
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

function readPackageVersion(): string {
  const require = createRequire(import.meta.url)
  const here = dirname(fileURLToPath(import.meta.url))
  for (const rel of ['../../package.json', '../package.json']) {
    const candidate = join(here, rel)
    if (existsSync(candidate)) {
      return (require(candidate) as { version: string }).version
    }
  }
  return '0.0.0'
}

const version = readPackageVersion()

/**
 * Static public application identity sent to LLM providers.
 */
export interface AppIdentity {
  /** `User-Agent` product token (lowercase, hyphenated). */
  product: string
  /** Product version; sourced from package metadata, never hand-copied. */
  version: string
  /** Product identity URI used in the `User-Agent` comment. */
  url: string
  /** RFC 9110 product token appended after the comment, such as `tzs-profile/desktop`. */
  suffix?: string | undefined
}

// RFC 9110 §10.1.5 `product = token ["/" product-version]`.
const PRODUCT = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:\/[!#$%&'*+.^_`|~0-9A-Za-z-]+)?$/

/**
 * Read the launching application's `User-Agent` suffix on each use, so a launcher may set it after this module loads.
 * @returns the validated `TZS_USER_AGENT_SUFFIX`, or undefined when unset or empty.
 * @throws Error when the value is not an RFC 9110 product token.
 */
function launchSuffix(): string | undefined {
  const value = process.env.TZS_USER_AGENT_SUFFIX
  if (value === undefined || value === '') return undefined
  if (!PRODUCT.test(value)) throw new Error(`TZS_USER_AGENT_SUFFIX must be an RFC 9110 product token; got ${JSON.stringify(value)}`)
  return value
}

/**
 * The product's own identity: the default sent on provider requests.
 */
export const APP_IDENTITY: AppIdentity = {
  product: 'tzs',
  version,
  url: 'https://tzs.local',
  get suffix() { return launchSuffix() },
}

/**
 * The standard `User-Agent` value: `product/version (+url)`, then ` suffix` when present.
 * @param identity - the identity to render; defaults to {@link APP_IDENTITY}.
 * @returns the ready-to-send header value.
 */
export function userAgent(identity: AppIdentity = APP_IDENTITY): string {
  const base = `${identity.product}/${identity.version} (+${identity.url})`
  return identity.suffix === undefined ? base : `${base} ${identity.suffix}`
}

/**
 * Build the attribution headers an adapter must send on every provider
 * request.
 * @param identity - the identity to send; defaults to {@link APP_IDENTITY}.
 * @returns headers to merge into the provider request (`user-agent`).
 */
export function attributionHeaders(
  identity: AppIdentity = APP_IDENTITY,
): Record<string, string> {
  return { 'user-agent': userAgent(identity) }
}
