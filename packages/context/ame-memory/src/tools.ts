/**
 * AME S9 model tool definitions for inspecting, searching, proposing, and soft-archiving
 * cross-session memories.
 *
 * Every mutation flows through controlled versioned operations (`applyOperation` / `archive`).
 * Physical deletion is never exposed as a tool.
 * @module @tzs/ame-memory/tools
 */

import { ApiError, MAX_PAGE_LIMIT, parseRequest } from '@tzs/contracts'
import { z } from 'zod'
import {
  MEMORY_TYPES,
  MemoryCandidateSchema,
  type MemoryEntry,
  type MemoryOperation,
  type OperationResult,
} from './operations.ts'
import type { MemorySearchResponse } from './search.ts'
import type { AmeMemoryStore } from './store.ts'

/** Closed set of S9 model tool names. */
export const MEMORY_TOOL_NAMES = [
  'memory_search',
  'memory_inspect',
  'memory_propose',
  'memory_archive',
] as const

/** One of {@link MEMORY_TOOL_NAMES}. */
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number]

/** Self-describing tool contract usable by host tool registries or direct callers. */
export interface MemoryToolDefinition<TOutput = unknown> {
  readonly name: MemoryToolName
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly execute: (input: unknown) => TOutput
}

/** Output returned by the `memory_inspect` tool. */
export interface MemoryInspectResult {
  readonly entry: MemoryEntry
  readonly operations: readonly MemoryOperation[]
}

/** Collection of the four S9 memory tools. */
export interface MemoryTools {
  readonly memory_search: MemoryToolDefinition<MemorySearchResponse>
  readonly memory_inspect: MemoryToolDefinition<MemoryInspectResult>
  readonly memory_propose: MemoryToolDefinition<OperationResult>
  readonly memory_archive: MemoryToolDefinition<OperationResult>
  readonly list: readonly [
    MemoryToolDefinition<MemorySearchResponse>,
    MemoryToolDefinition<MemoryInspectResult>,
    MemoryToolDefinition<OperationResult>,
    MemoryToolDefinition<OperationResult>,
  ]
}

const SearchToolInputSchema = z.strictObject({
  q: z.string().max(1_000),
  scope: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  cursor: z.string().min(1).optional(),
})

const InspectToolInputSchema = z.strictObject({
  memoryId: z.string().min(1).max(200),
})

const ProposeToolInputSchema = z.strictObject({
  candidate: MemoryCandidateSchema,
  actor: z.string().min(1).max(200).optional(),
  reason: z.string().min(1).max(1_000),
})

const ArchiveToolInputSchema = z.strictObject({
  memoryId: z.string().min(1).max(200),
  expectedVersion: z.number().int().min(1).optional(),
  actor: z.string().min(1).max(200).optional(),
  reason: z.string().min(1).max(1_000),
})

/**
 * Create the four S9 model tool definitions backed by `store`.
 * @param store - AME memory store instance.
 * @returns named tool map plus an ordered `list` tuple for tool registry iteration.
 */
export function createMemoryTools(store: AmeMemoryStore): MemoryTools {
  const memorySearch: MemoryToolDefinition<MemorySearchResponse> = {
    name: 'memory_search',
    description:
      'Search non-archived cross-session memories using FTS5 trigram (>=3 chars) or LIKE (<=2 chars) with SQL hard scope filtering.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Non-empty search query text.' },
        scope: { type: 'string', description: 'Optional hard scope filter.' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_PAGE_LIMIT,
          description: 'Maximum hits to return per page (default 50, max 200).',
        },
        cursor: { type: 'string', description: 'Opaque pagination cursor from a previous search.' },
      },
      required: ['q'],
      additionalProperties: false,
    },
    execute: (input: unknown): MemorySearchResponse => {
      const parsed = parseRequest(SearchToolInputSchema, input)
      return store.search({
        q: parsed.q,
        ...(parsed.scope === undefined ? {} : { scope: parsed.scope }),
        ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
        ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
      })
    },
  }

  const memoryInspect: MemoryToolDefinition<MemoryInspectResult> = {
    name: 'memory_inspect',
    description: 'Inspect a memory entry along with its full versioned operation audit history.',
    parameters: {
      type: 'object',
      properties: {
        memoryId: { type: 'string', description: 'Identifier of the memory entry to inspect.' },
      },
      required: ['memoryId'],
      additionalProperties: false,
    },
    execute: (input: unknown): MemoryInspectResult => {
      const parsed = parseRequest(InspectToolInputSchema, input)
      const entry = store.getMemory(parsed.memoryId)
      if (entry === undefined) {
        throw new ApiError('not-found', `Memory entry ${parsed.memoryId} not found`, {
          memoryId: parsed.memoryId,
        })
      }
      return {
        entry,
        operations: store.listOperations(parsed.memoryId),
      }
    },
  }

  const memoryPropose: MemoryToolDefinition<OperationResult> = {
    name: 'memory_propose',
    description:
      'Propose a validated memory candidate with mandatory session evidence references for controlled versioned creation.',
    parameters: {
      type: 'object',
      properties: {
        candidate: {
          type: 'object',
          description: 'Structured S2 memory candidate payload.',
          properties: {
            type: { type: 'string', enum: [...MEMORY_TYPES] },
            scope: { type: 'string' },
            entity: { type: ['string', 'null'] },
            attribute: { type: ['string', 'null'] },
            valueText: { type: ['string', 'null'] },
            excerpt: { type: 'string' },
            evidenceRefs: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: {
                  sessionId: { type: 'string' },
                  seqRange: {
                    type: 'array',
                    items: { type: 'integer', minimum: 0 },
                    minItems: 2,
                    maxItems: 2,
                  },
                },
                required: ['sessionId', 'seqRange'],
                additionalProperties: false,
              },
            },
            sourceEpisodeId: { type: 'string' },
          },
          required: ['type', 'scope', 'excerpt', 'evidenceRefs'],
          additionalProperties: false,
        },
        actor: { type: 'string', description: 'Actor proposing the memory (defaults to agent).' },
        reason: { type: 'string', description: 'English audit reason explaining why this memory is proposed.' },
      },
      required: ['candidate', 'reason'],
      additionalProperties: false,
    },
    execute: (input: unknown): OperationResult => {
      const parsed = parseRequest(ProposeToolInputSchema, input)
      return store.applyOperation({
        opType: 'create',
        candidate: parsed.candidate,
        actor: parsed.actor ?? 'agent',
        reason: parsed.reason,
      })
    },
  }

  const memoryArchive: MemoryToolDefinition<OperationResult> = {
    name: 'memory_archive',
    description:
      'Soft-archive an obsolete or incorrect memory entry. Archived entries are excluded from search but retained for audit and rollback.',
    parameters: {
      type: 'object',
      properties: {
        memoryId: { type: 'string', description: 'Identifier of the memory entry to archive.' },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          description: 'Optional optimistic concurrency version check.',
        },
        actor: { type: 'string', description: 'Actor authorizing archival (defaults to agent).' },
        reason: { type: 'string', description: 'English audit reason explaining why this memory is archived.' },
      },
      required: ['memoryId', 'reason'],
      additionalProperties: false,
    },
    execute: (input: unknown): OperationResult => {
      const parsed = parseRequest(ArchiveToolInputSchema, input)
      return store.archive(
        parsed.memoryId,
        parsed.actor ?? 'agent',
        parsed.reason,
        parsed.expectedVersion,
      )
    },
  }

  return {
    memory_search: memorySearch,
    memory_inspect: memoryInspect,
    memory_propose: memoryPropose,
    memory_archive: memoryArchive,
    list: [memorySearch, memoryInspect, memoryPropose, memoryArchive],
  }
}
