/**
 * 复用形态: F4 | 来源: packages/orchestration/worker-runtime/src/run-store.ts:43-70
 * sync-upstream: no
 *
 * SuperAgent model binding: the independent default, per-ticket override precedence,
 * and the immutable per-ticket snapshot the Worker reads.
 *
 * Direct Chat keeps its own `default_llm` setting; this module never writes it. A missing
 * SuperAgent default is migrated once from the pre-35 shared default and marked
 * `legacy_default`, so later Direct Chat model changes no longer move SuperAgent tickets.
 * @module @tzs/worker-runtime/model-binding
 */

import type { WorkerPermissionPreset } from './preset.ts'
import type { CanonicalEffort } from '@tzs/llm'

/** Where a ticket's bound model came from (`§6.2 modelBinding.source`). */
export type ModelBindingSource =
  | 'ticket_override'
  | 'superagent_default'
  | 'legacy_default'
  | 'system_fallback'

/** A provider/model pair plus the reasoning effort that was chosen with it. */
export interface ModelSelection {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: CanonicalEffort
}

/** Immutable per-ticket model snapshot written at ticket creation (`§6.3 ModelBinding`). */
export interface TicketModelSnapshot {
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: CanonicalEffort
  readonly source: ModelBindingSource
  readonly boundAt: string
}

/** Independent SuperAgent default model persisted outside Direct Chat's default. */
export interface SuperAgentModelDefault extends ModelSelection {
  readonly updatedAt: string
  /** `direct_chat_default` only when this row was copied from the pre-35 shared default. */
  readonly migratedFrom?: 'direct_chat_default'
}

/** Structural view of the ticket binding returned by the run store. */
export interface TicketModelBindingView {
  readonly ticketId: string
  readonly workspaceDir: string
  readonly provider: string
  readonly modelId: string
  readonly reasoningEffort?: CanonicalEffort
  readonly maxSteps: number
  readonly permissionPreset?: WorkerPermissionPreset
}

/** Run-store surface {@link bindSuperAgentTicketModel} needs. */
export interface TicketModelBindingStore {
  getTicketConfig(ticketId: string): TicketModelBindingView | undefined
  getTicketModelSnapshot(ticketId: string): TicketModelSnapshot | undefined
  setTicketModelSnapshot(ticketId: string, snapshot: TicketModelSnapshot): void
  setTicketConfig(input: {
    readonly ticketId: string
    readonly workspaceDir: string
    readonly provider: string
    readonly modelId: string
    readonly reasoningEffort?: CanonicalEffort
    readonly maxSteps?: number
    readonly permissionPreset?: WorkerPermissionPreset
  }): TicketModelBindingView
  ensureSuperAgentDefaultLlmConfig(legacyDefault?: ModelSelection): {
    readonly config: SuperAgentModelDefault
    readonly source: 'superagent_default' | 'legacy_default'
    readonly migrated: boolean
  } | undefined
}

/** Unset model on a Host with no usable provider. Empty fields preserve the snapshot wire shape. */
export const SYSTEM_FALLBACK_MODEL: ModelSelection = { provider: '', modelId: '' }

/** Input to {@link bindSuperAgentTicketModel}. */
export interface BindSuperAgentTicketModelInput {
  readonly ticketId: string
  readonly workspaceDir: string
  /** Single-ticket override supplied at creation time (`provider` + `modelId`). */
  readonly override?: ModelSelection
  /** Pre-35 shared default, used only for the one-time migration. */
  readonly legacyDefault?: ModelSelection
  /** First usable model from the live shared registry, if there is one. */
  readonly systemDefault?: ModelSelection
  readonly maxSteps?: number
  readonly permissionPreset?: WorkerPermissionPreset
  readonly boundAt?: string
  /** Exact resolver: returns the normalized selection, or `undefined` when unavailable. */
  readonly resolveExact: (selection: ModelSelection) => ModelSelection | undefined
}

/** Result of {@link bindSuperAgentTicketModel}. */
export interface BindSuperAgentTicketModelResult {
  readonly ticket: TicketModelBindingView
  readonly snapshot: TicketModelSnapshot
  /** `false` means the bound model is missing/unusable; the Worker must fail, not switch. */
  readonly available: boolean
}

/**
 * Bind the model for one SuperAgent ticket, in the `§8.4` order:
 * ticket override > SuperAgent default > migrated legacy default > system fallback.
 *
 * An existing snapshot is returned unchanged (retry/idempotent re-submit), so changing the
 * defaults or submitting another override only affects newly created tickets.
 * @param store - run store holding the SuperAgent default and ticket bindings.
 * @param input - ticket identity, override, legacy default, and exact model resolver.
 * @returns the stored ticket binding, the snapshot, and whether the model is available.
 */
export function bindSuperAgentTicketModel(
  store: TicketModelBindingStore,
  input: BindSuperAgentTicketModelInput,
): BindSuperAgentTicketModelResult {
  const existingSnapshot = store.getTicketModelSnapshot(input.ticketId)
  const existingTicket = existingSnapshot === undefined ? undefined : store.getTicketConfig(input.ticketId)
  if (existingSnapshot !== undefined && existingTicket !== undefined) {
    return {
      ticket: existingTicket,
      snapshot: existingSnapshot,
      available: input.resolveExact(existingSnapshot) !== undefined,
    }
  }

  const migratedDefault = input.override === undefined
    ? store.ensureSuperAgentDefaultLlmConfig(input.legacyDefault)
    : undefined
  const selection = input.override ?? migratedDefault?.config ?? input.systemDefault ?? SYSTEM_FALLBACK_MODEL
  const source: ModelBindingSource = input.override !== undefined
    ? 'ticket_override'
    : migratedDefault?.source ?? 'system_fallback'
  const exact = selection.provider === '' || selection.modelId === '' ? undefined : input.resolveExact(selection)
  const snapshot: TicketModelSnapshot = {
    provider: exact?.provider ?? selection.provider,
    modelId: exact?.modelId ?? selection.modelId,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    source,
    boundAt: input.boundAt ?? new Date().toISOString(),
  }
  const ticket = store.setTicketConfig({
    ticketId: input.ticketId,
    workspaceDir: input.workspaceDir,
    provider: snapshot.provider,
    modelId: snapshot.modelId,
    ...(snapshot.reasoningEffort === undefined ? {} : { reasoningEffort: snapshot.reasoningEffort }),
    ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
    ...(input.permissionPreset === undefined ? {} : { permissionPreset: input.permissionPreset }),
  })
  store.setTicketModelSnapshot(input.ticketId, snapshot)
  return { ticket, snapshot, available: exact !== undefined }
}
