/**
 * M5 Snapshot Validator — strict Zod schema validating compaction snapshots before landing,
 * refusing incomplete or malformed snapshots with English diagnostic errors (`09 §2`, Line 8).
 * @module @tzs/context-forge/validator
 */

import { normalizeText } from '@tzs/contracts'
import { z } from 'zod'
import { ContextForgeError } from './types.ts'

/** Current supported compaction snapshot schema version. */
export const SNAPSHOT_SCHEMA_VERSION = 1 as const

function nonEmptyText(field: string) {
  return z
    .string({ error: `${field} must be a string` })
    .transform(normalizeText)
    .refine(value => value.trim().length > 0, `${field} must not be empty`)
}

/** Structured episode evidence reference grounded in a session sequence range. */
export const StructuredEvidenceRefSchema = z
  .strictObject({
    sessionId: nonEmptyText('sessionId'),
    seqStart: z
      .number({ error: 'seqStart must be a non-negative integer' })
      .int('seqStart must be a non-negative integer')
      .min(0, 'seqStart must be a non-negative integer')
      .max(Number.MAX_SAFE_INTEGER, 'seqStart exceeds Number.MAX_SAFE_INTEGER'),
    seqEnd: z
      .number({ error: 'seqEnd must be a non-negative integer' })
      .int('seqEnd must be a non-negative integer')
      .min(0, 'seqEnd must be a non-negative integer')
      .max(Number.MAX_SAFE_INTEGER, 'seqEnd exceeds Number.MAX_SAFE_INTEGER'),
  })
  .refine(ref => ref.seqEnd >= ref.seqStart, {
    path: ['seqEnd'],
    message: 'seqEnd must be greater than or equal to seqStart',
  })

/** Evidence reference accepted in compaction snapshots (string identifier or structured range). */
export const EvidenceRefSchema = z.union([
  nonEmptyText('evidenceRef'),
  StructuredEvidenceRefSchema,
])

/** One validated evidence reference. */
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>

/**
 * Strict Zod schema for a compaction snapshot (`09 §2` M5).
 * Unknown properties are rejected so malformed producer payloads never land silently.
 */
export const CompactionSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(SNAPSHOT_SCHEMA_VERSION, {
    error: `schemaVersion must equal ${String(SNAPSHOT_SCHEMA_VERSION)}`,
  }),
  summary: nonEmptyText('summary'),
  keyFacts: z
    .array(nonEmptyText('keyFacts item'), { error: 'keyFacts must be an array of non-empty strings' })
    .min(1, 'keyFacts must contain at least one fact'),
  openQuestions: z.array(nonEmptyText('openQuestions item'), {
    error: 'openQuestions must be an array of non-empty strings',
  }),
  evidenceRefs: z
    .array(EvidenceRefSchema, { error: 'evidenceRefs must be an array of evidence references' })
    .min(1, 'evidenceRefs must contain at least one evidence reference'),
  tokenCount: z
    .number({ error: 'tokenCount must be a positive integer' })
    .int('tokenCount must be a positive integer')
    .min(1, 'tokenCount must be a positive integer')
    .max(Number.MAX_SAFE_INTEGER, 'tokenCount exceeds Number.MAX_SAFE_INTEGER'),
})

/** Validated compaction snapshot payload. */
export type CompactionSnapshot = z.infer<typeof CompactionSnapshotSchema>

/** Result of validating an untrusted compaction snapshot candidate. */
export type SnapshotValidationResult =
  | { readonly valid: true; readonly snapshot: CompactionSnapshot }
  | { readonly valid: false; readonly errors: readonly string[] }

function formatZodIssue(issue: z.core.$ZodIssue): string {
  const path = issue.path
    .map(segment => (typeof segment === 'symbol' ? segment.toString() : String(segment)))
    .join('.')
  return path.length > 0 ? `${path}: ${issue.message}` : issue.message
}

/**
 * Validate a compaction snapshot candidate against {@link CompactionSnapshotSchema}.
 * Returns `{ valid: true, snapshot }` on success or `{ valid: false, errors }` with English
 * diagnostics on failure so incomplete snapshots are refused before landing.
 * @param candidate - Unknown payload produced by compaction.
 * @returns Discriminated validation outcome.
 */
export function validateSnapshot(candidate: unknown): SnapshotValidationResult {
  const parsed = CompactionSnapshotSchema.safeParse(candidate)
  if (parsed.success) {
    return { valid: true, snapshot: parsed.data }
  }
  const errors = parsed.error.issues.map(formatZodIssue)
  return { valid: false, errors }
}

/** Validate the model's raw JSON before it becomes a durable checkpoint. */
export function normalizeCompactionSnapshot(text: string): string {
  let candidate: unknown
  try {
    candidate = JSON.parse(text)
  } catch {
    throw new Error('Compaction snapshot is not valid JSON.')
  }
  const result = validateSnapshot(candidate)
  if (!result.valid) throw new Error('Compaction snapshot failed validation.')
  return JSON.stringify(result.snapshot)
}

/**
 * Validate a compaction snapshot and throw {@link ContextForgeError} (`INVALID_SNAPSHOT`) when
 * validation fails.
 * @param candidate - Unknown payload produced by compaction.
 * @returns The validated {@link CompactionSnapshot}.
 */
export function assertValidSnapshot(candidate: unknown): CompactionSnapshot {
  const result = validateSnapshot(candidate)
  if (result.valid) return result.snapshot
  throw new ContextForgeError(
    `Compaction snapshot validation failed: ${result.errors.join('; ')}.`,
    'INVALID_SNAPSHOT',
  )
}
