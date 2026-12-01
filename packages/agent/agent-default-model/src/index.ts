/**
 * Default model selection for an Agent without a session-specific selection.
 *
 * @module @tzs/agent-default-model
 */
import type {} from '@tzs/settings'

import type { Volatile } from '@tzs/cordis'

import { Context, Service } from '@tzs/cordis'
import z from '@tzs/schemastery'
import type { ModelSelection } from '@tzs/agent'
import { brandString } from '@tzs/brand'
import { resolveDualSourceModelSelection, type ReasoningEffortId } from '@tzs/llm'
import type {} from '@tzs/config-editor'

declare module '@tzs/cordis' {
  interface Context {
    /** Default model selection for Agents created without an explicit model. */
    agentDefaultModel: AgentDefaultModelConfig
  }
}

/** Default model selection supplied by plugin configuration. */
export interface Config {
  /** Registered provider route. */
  provider: Volatile<string>
  /** Provider-owned model id. */
  model: Volatile<string>
  /** Adapter-owned reasoning effort; omission follows the provider default. */
  reasoningEffort: Volatile<string | undefined>
}

/** Project stored settings onto the Agent-facing selection type. */
function selection(settings: { provider: string; model: string; reasoningEffort?: string }): ModelSelection {
  return {
    provider: settings.provider,
    model: settings.model,
    ...settings.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: brandString<ReasoningEffortId>(settings.reasoningEffort) },
  }
}

/**
 * Owns the default model selection independently of any Host or transport.
 * Each operation reads the owning Config references.
 */
export class AgentDefaultModelConfig extends Service {
  private saves: Promise<void> = Promise.resolve()

  static Config = z.object({
    provider: z.string().required().volatile(),
    model: z.string().required().volatile(),
    reasoningEffort: z.string().volatile(),
  })

  constructor(private readonly ownerContext: Context, private config: Config) {
    super(ownerContext, 'agentDefaultModel')

    ownerContext.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ownerContext.fiber)) })
  }

  /**
   * Read the current default model selection.
   * @returns a detached provider, model, and optional reasoning selection.
   */
  currentSelection(): ModelSelection {
    const reasoningEffort = this.config.reasoningEffort.get()
    return selection({
      provider: this.config.provider.get(), model: this.config.model.get(),
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    })
  }

  /**
   * Resolve an active `(provider, model, reasoningEffort)` route for a turn,
   * prioritizing explicit selection, configured default when registered, and
   * WorkBuddy CN/Global → Our-Free-Model dual-source fallback (§7.3).
   */
  async resolveSelection(
    explicit?: Partial<ModelSelection>,
  ): Promise<ModelSelection | undefined> {
    const llm = this.ctx.get('llm')
    if (llm !== undefined) {
      if (explicit?.provider && explicit.model) {
        const direct = await resolveDualSourceModelSelection(llm, explicit)
        if (direct !== undefined) return direct
      }
      const provider = this.config.provider.get()
      const model = this.config.model.get()
      const reasoningEffort = this.config.reasoningEffort.get()
      if (provider && model) {
        const registered = llm.listProviders().some(p => p.id === provider)
        if (registered) {
          return selection({
            provider,
            model,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          })
        }
      }
      return resolveDualSourceModelSelection(llm, explicit)
    }
    const provider = this.config.provider.get()
    const model = this.config.model.get()
    if (!provider || !model) return undefined
    const reasoningEffort = this.config.reasoningEffort.get()
    return selection({
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
  }

  /**
   * Save the complete default model selection. A deployment without a configuration
   * editor keeps its composition entry. Saves commit in submission order; a failed
   * save rejects its caller without blocking later saves.
   * @param next - resolved selection accepted by an entry point.
   * @returns fulfillment after the optional profile write settles.
   */
  async saveSelection(next: ModelSelection): Promise<void> {
    const entry = this.ownerContext.fiber.entry
    if (entry === undefined) return
    const editor = this.ctx.get('configEditor')
    if (editor === undefined) return
    const config = {
      provider: next.provider, model: next.model,
      ...next.reasoningEffort === undefined ? {} : { reasoningEffort: String(next.reasoningEffort) },
    }
    const saved = this.saves.then(() => editor.edit(entry, () => config))
    this.saves = saved.catch(() => {})
    await saved
  }
}

export default AgentDefaultModelConfig
