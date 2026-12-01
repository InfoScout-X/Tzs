/**
 * M7 Token Calibration — tracks heuristic `chars / 4` estimates against actual measured
 * token usage per content profile (`ascii`, `cjk`, `json`) and feeds the empirical
 * correction factor into `@tzs/core`'s `calibrate()`.
 * @module @tzs/context-forge/calibration
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertTokenCount, toUtcInstant, utcNow } from '@tzs/contracts'
import { calibrate } from '@tzs/core'
import {
  CONTENT_PROFILES,
  ContextForgeError,
  type ContentProfile,
} from './types.ts'

/** Characters per token assumed by the baseline `chars / 4` heuristic. */
export const HEURISTIC_CHARS_PER_TOKEN = 4

/** Minimum CJK character ratio (among non-whitespace characters) to classify text as `cjk`. */
const CJK_PROFILE_THRESHOLD = 0.15

/** Unicode ranges covering Han, Hiragana, Katakana, and Hangul syllables. */
const CJK_CHAR_PATTERN = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/gu

/** Non-whitespace character matcher for profile ratio calculation. */
const NON_WHITESPACE_PATTERN = /\S/gu

/** One recorded heuristic-vs-actual observation for a content profile. */
export interface CalibrationSample {
  readonly profile: ContentProfile
  readonly estimatedTokens: number
  readonly actualTokens: number
  readonly at: string
}

/** Input to {@link TokenCalibrator.record}. */
export interface RecordCalibrationInput {
  readonly profile: ContentProfile
  readonly estimatedTokens: number
  readonly actualTokens: number
  readonly at?: string
}

/** Empirical calibration summary for one content profile. */
export interface ProfileCalibrationStats {
  readonly profile: ContentProfile
  readonly sampleCount: number
  readonly totalEstimated: number
  readonly totalActual: number
  /** Empirical correction factor (`totalActual / totalEstimated`), or the configured prior when empty. */
  readonly factor: number
}

/** Combined raw and calibrated estimate returned by {@link TokenCalibrator.estimateAndCalibrate}. */
export interface CalibratedEstimate {
  readonly profile: ContentProfile
  readonly rawTokens: number
  readonly calibratedTokens: number
  readonly factor: number
}

/** Construction options for {@link TokenCalibrator}. */
export interface TokenCalibratorOptions {
  /** Existing SQLite connection to persist samples in; not closed by {@link TokenCalibrator.close}. */
  readonly db?: DatabaseSync
  /** SQLite database file path (or `':memory:'`) owned by this calibrator. */
  readonly dbPath?: string
  /** Fallback positive factors used for a profile before any samples are recorded (default `1`). */
  readonly defaultFactors?: Partial<Readonly<Record<ContentProfile, number>>>
}

const CALIBRATION_DDL = `
CREATE TABLE IF NOT EXISTS context_token_calibration (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile TEXT NOT NULL,
  estimated_tokens INTEGER NOT NULL,
  actual_tokens INTEGER NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_context_token_calibration_profile
  ON context_token_calibration (profile, id ASC);
`

/**
 * Compute the baseline `chars / 4` heuristic token estimate as a non-negative integer (`§7.3`).
 * Empty text estimates to `0`; non-empty text rounds up `text.length / 4`.
 * @param text - Raw text to estimate.
 * @returns Non-negative integer heuristic token estimate.
 */
export function estimateRawTokens(text: string): number {
  if (text.length === 0) return 0
  return Math.ceil(text.length / HEURISTIC_CHARS_PER_TOKEN)
}

/**
 * Classify a text snippet into one of the M7 calibration profiles (`json`, `cjk`, or `ascii`).
 * Valid JSON objects/arrays are classified as `json`; otherwise text whose non-whitespace CJK
 * proportion reaches 15% is classified as `cjk`; all other text defaults to `ascii`.
 * @param text - Text content to classify.
 * @returns The detected {@link ContentProfile}.
 */
export function detectContentProfile(text: string): ContentProfile {
  const trimmed = text.trim()
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') return 'json'
    } catch {
      // Not valid JSON; continue to CJK / ASCII classification.
    }
  }
  const nonWsMatches = text.match(NON_WHITESPACE_PATTERN)
  const nonWsCount = nonWsMatches?.length ?? 0
  if (nonWsCount > 0) {
    const cjkMatches = text.match(CJK_CHAR_PATTERN)
    const cjkCount = cjkMatches?.length ?? 0
    if (cjkCount / nonWsCount >= CJK_PROFILE_THRESHOLD) return 'cjk'
  }
  return 'ascii'
}

function assertPositiveFactor(factor: number, label: string): number {
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new ContextForgeError(
      `${label} must be a positive finite number; got ${String(factor)}.`,
      'INVALID_CALIBRATION',
    )
  }
  return factor
}

function assertPositiveTokens(value: number, field: string): number {
  try {
    assertTokenCount(value, field)
  } catch (error) {
    throw new ContextForgeError(
      error instanceof Error ? error.message : `${field} must be a non-negative integer.`,
      'INVALID_CALIBRATION',
      { cause: error },
    )
  }
  if (value === 0) {
    throw new ContextForgeError(
      `${field} must be greater than zero to record a calibration ratio.`,
      'INVALID_CALIBRATION',
    )
  }
  return value
}

function assertValidProfile(profile: string): ContentProfile {
  if ((CONTENT_PROFILES as readonly string[]).includes(profile)) {
    return profile as ContentProfile
  }
  throw new ContextForgeError(
    `Unknown content profile "${profile}"; expected one of: ${CONTENT_PROFILES.join(', ')}.`,
    'INVALID_CALIBRATION',
  )
}

/**
 * M7 Token Calibration tracker supporting in-memory and SQLite-persisted observation ledgers.
 *
 * For each content profile (`ascii`, `cjk`, `json`), the empirical correction factor is computed
 * as `sum(actualTokens) / sum(estimatedTokens)` and applied to candidate estimates through
 * `@tzs/core`'s {@link calibrate}.
 */
export class TokenCalibrator {
  private readonly db: DatabaseSync | undefined
  private readonly ownsDb: boolean
  private readonly defaultFactors: Record<ContentProfile, number>
  private readonly memorySamples: CalibrationSample[] = []

  constructor(options: TokenCalibratorOptions = {}) {
    if (options.db !== undefined && options.dbPath !== undefined) {
      throw new ContextForgeError(
        'Provide either db or dbPath to TokenCalibrator, not both.',
        'INVALID_CALIBRATION',
      )
    }

    this.defaultFactors = {
      ascii: assertPositiveFactor(options.defaultFactors?.ascii ?? 1, 'defaultFactors.ascii'),
      cjk: assertPositiveFactor(options.defaultFactors?.cjk ?? 1, 'defaultFactors.cjk'),
      json: assertPositiveFactor(options.defaultFactors?.json ?? 1, 'defaultFactors.json'),
    }

    if (options.db !== undefined) {
      this.db = options.db
      this.ownsDb = false
      this.db.exec(CALIBRATION_DDL)
    } else if (options.dbPath !== undefined) {
      if (options.dbPath !== ':memory:') {
        mkdirSync(dirname(options.dbPath), { recursive: true, mode: 0o700 })
      }
      this.db = new DatabaseSync(options.dbPath)
      this.ownsDb = true
      try {
        if (options.dbPath !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec(CALIBRATION_DDL)
      } catch (error) {
        this.db.close()
        throw error
      }
    } else {
      this.db = undefined
      this.ownsDb = false
    }
  }

  /**
   * Record one heuristic-vs-actual token measurement for a content profile.
   * @param input - Profile, estimated tokens, actual reported tokens, and optional UTC timestamp.
   * @returns Updated calibration statistics for that profile.
   */
  record(input: RecordCalibrationInput): ProfileCalibrationStats {
    const profile = assertValidProfile(input.profile)
    const estimatedTokens = assertPositiveTokens(input.estimatedTokens, 'estimatedTokens')
    const actualTokens = assertPositiveTokens(input.actualTokens, 'actualTokens')
    const at = input.at !== undefined ? toUtcInstant(input.at) : utcNow()

    if (this.db !== undefined) {
      this.db
        .prepare(
          'INSERT INTO context_token_calibration (profile, estimated_tokens, actual_tokens, at) VALUES (?, ?, ?, ?)',
        )
        .run(profile, estimatedTokens, actualTokens, at)
    } else {
      this.memorySamples.push({ profile, estimatedTokens, actualTokens, at })
    }

    return this.getStats(profile)
  }

  /**
   * Record an actual token usage observation directly from raw text using the `chars / 4` heuristic.
   * @param text - Text whose heuristic token count is compared against `actualTokens`.
   * @param actualTokens - Actual tokens reported by the tokenizer or model provider.
   * @param profile - Optional explicit profile; auto-detected from `text` when omitted.
   * @param at - Optional ISO 8601 UTC timestamp.
   * @returns Updated calibration statistics for the resolved profile.
   */
  recordObservation(
    text: string,
    actualTokens: number,
    profile?: ContentProfile,
    at?: string,
  ): ProfileCalibrationStats {
    const resolvedProfile = profile ?? detectContentProfile(text)
    const estimatedTokens = estimateRawTokens(text)
    const payload: RecordCalibrationInput = at !== undefined
      ? { profile: resolvedProfile, estimatedTokens, actualTokens, at }
      : { profile: resolvedProfile, estimatedTokens, actualTokens }
    return this.record(payload)
  }

  /**
   * Return the current empirical correction factor (`actual / estimated`) for a content profile.
   * Falls back to the configured prior factor (default `1`) when no samples exist.
   * @param profile - Content profile to query.
   * @returns Positive finite correction factor.
   */
  getFactor(profile: ContentProfile): number {
    return this.getStats(profile).factor
  }

  /**
   * Return aggregate calibration statistics for one content profile.
   * @param profile - Content profile to inspect.
   * @returns Sample count, totals, and empirical correction factor.
   */
  getStats(profile: ContentProfile): ProfileCalibrationStats {
    const validProfile = assertValidProfile(profile)
    if (this.db !== undefined) {
      const row = this.db
        .prepare(
          'SELECT COUNT(*) AS cnt, COALESCE(SUM(estimated_tokens), 0) AS est, COALESCE(SUM(actual_tokens), 0) AS act '
            + 'FROM context_token_calibration WHERE profile = ?',
        )
        .get(validProfile)
      const sampleCount = Number(row?.cnt ?? 0)
      const totalEstimated = Number(row?.est ?? 0)
      const totalActual = Number(row?.act ?? 0)
      const factor = totalEstimated > 0 ? totalActual / totalEstimated : this.defaultFactors[validProfile]
      return { profile: validProfile, sampleCount, totalEstimated, totalActual, factor }
    }

    let sampleCount = 0
    let totalEstimated = 0
    let totalActual = 0
    for (const sample of this.memorySamples) {
      if (sample.profile !== validProfile) continue
      sampleCount += 1
      totalEstimated += sample.estimatedTokens
      totalActual += sample.actualTokens
    }
    const factor = totalEstimated > 0 ? totalActual / totalEstimated : this.defaultFactors[validProfile]
    return { profile: validProfile, sampleCount, totalEstimated, totalActual, factor }
  }

  /**
   * Return aggregate calibration statistics for every content profile.
   * @returns Map keyed by {@link ContentProfile}.
   */
  getAllStats(): Readonly<Record<ContentProfile, ProfileCalibrationStats>> {
    return {
      ascii: this.getStats('ascii'),
      cjk: this.getStats('cjk'),
      json: this.getStats('json'),
    }
  }

  /**
   * Retrieve recorded calibration samples in chronological insertion order.
   * @param profile - Optional profile filter; omit to return all profiles.
   * @returns Immutable list of calibration samples.
   */
  getSamples(profile?: ContentProfile): readonly CalibrationSample[] {
    if (profile !== undefined) assertValidProfile(profile)
    if (this.db !== undefined) {
      const rows = profile !== undefined
        ? this.db
          .prepare(
            'SELECT profile, estimated_tokens, actual_tokens, at FROM context_token_calibration '
              + 'WHERE profile = ? ORDER BY id ASC',
          )
          .all(profile)
        : this.db
          .prepare(
            'SELECT profile, estimated_tokens, actual_tokens, at FROM context_token_calibration ORDER BY id ASC',
          )
          .all()
      return rows.map(row => ({
        profile: assertValidProfile(String(row.profile)),
        estimatedTokens: Number(row.estimated_tokens),
        actualTokens: Number(row.actual_tokens),
        at: String(row.at),
      }))
    }
    return profile !== undefined
      ? this.memorySamples.filter(sample => sample.profile === profile)
      : [...this.memorySamples]
  }

  /**
   * Apply the empirical correction factor for `profile` to a raw token estimate via `@tzs/core`'s
   * {@link calibrate}.
   * @param rawEstimate - Non-negative heuristic token estimate.
   * @param profile - Content profile whose factor should be applied.
   * @returns Calibrated integer token count.
   */
  calibrateEstimate(rawEstimate: number, profile: ContentProfile): number {
    const factor = this.getFactor(profile)
    return calibrate(rawEstimate, factor)
  }

  /**
   * Estimate raw tokens for `text` using `chars / 4`, detect or use `profile`, and return the
   * calibrated token count via `@tzs/core`'s {@link calibrate}.
   * @param text - Candidate text to estimate and calibrate.
   * @param profile - Optional explicit content profile.
   * @returns Raw tokens, calibrated tokens, resolved profile, and factor used.
   */
  estimateAndCalibrate(text: string, profile?: ContentProfile): CalibratedEstimate {
    const resolvedProfile = profile ?? detectContentProfile(text)
    const rawTokens = estimateRawTokens(text)
    const factor = this.getFactor(resolvedProfile)
    const calibratedTokens = calibrate(rawTokens, factor)
    return { profile: resolvedProfile, rawTokens, calibratedTokens, factor }
  }

  /**
   * Clear recorded calibration observations for one profile or all profiles.
   * @param profile - Optional profile to clear; omit to clear all profiles.
   */
  reset(profile?: ContentProfile): void {
    if (profile !== undefined) assertValidProfile(profile)
    if (this.db !== undefined) {
      if (profile !== undefined) {
        this.db.prepare('DELETE FROM context_token_calibration WHERE profile = ?').run(profile)
      } else {
        this.db.exec('DELETE FROM context_token_calibration')
      }
      return
    }
    if (profile === undefined) {
      this.memorySamples.length = 0
      return
    }
    for (let index = this.memorySamples.length - 1; index >= 0; index -= 1) {
      if (this.memorySamples[index]?.profile === profile) {
        this.memorySamples.splice(index, 1)
      }
    }
  }

  /**
   * Close the underlying SQLite connection if this calibrator opened it.
   * External handles passed through `options.db` are left open for their owner.
   */
  close(): void {
    if (this.ownsDb && this.db !== undefined) {
      this.db.close()
    }
  }
}
