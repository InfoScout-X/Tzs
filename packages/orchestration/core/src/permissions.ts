/**
 * `§9.1.2` tool permission adjudication.
 *
 * Four layers can speak about the same tool, and they are not equals: the managed policy is a
 * commitment the operator cannot talk their way out of, while the session preset is a physical
 * trim that happens before adjudication exists. What remains — user global and workspace — are
 * peers, and a `deny` anywhere outranks an `ask`, which outranks `allow`.
 * @module @tzs/core/permissions
 */

/** What a layer says about one tool. */
export type Verdict = 'allow' | 'ask' | 'deny'

/** The layers that take part in adjudication, highest first (`§9.1.2`). */
export const LAYERS = ['managed', 'user', 'workspace'] as const

/** One layer's rules, keyed by tool name. A tool the layer does not mention is silent, not `allow`. */
export type LayerRules = Readonly<Record<string, Verdict>>

/** The layers as the caller holds them; a missing layer is one that has nothing to say. */
export interface PermissionLayers {
  readonly managed?: LayerRules
  readonly user?: LayerRules
  readonly workspace?: LayerRules
}

/** The verdict and the layer that produced it, so a refusal can name its authority. */
export interface PermissionDecision {
  readonly verdict: Verdict
  /** The layer whose rule decided; `undefined` when no layer mentioned the tool. */
  readonly decidedBy: (typeof LAYERS)[number] | undefined
}

/**
 * Adjudicate one tool against every layer (`§9.1.2`).
 *
 * Three rules, in order. A `deny` anywhere wins outright and cannot be relaxed by a lower layer
 * — that is what makes the managed policy an operator commitment rather than a default. With no
 * `deny`, an `ask` anywhere wins over an `allow`, because a layer that wants a person to look is
 * never overruled by one that does not. Only when every speaking layer says `allow` does the
 * tool run unattended; silence from all of them is `allow` too, since the tool being registered
 * at all is the permission.
 *
 * A tool removed by the session preset never reaches this function: `§9.1.2` makes that a
 * physical trim of the tool surface, so there is nothing to adjudicate.
 * @param tool - the tool name the model asked for.
 * @param layers - the rules each layer holds.
 * @returns the verdict and the layer responsible for it.
 */
export function adjudicate(tool: string, layers: PermissionLayers): PermissionDecision {
  let asking: (typeof LAYERS)[number] | undefined
  let allowing: (typeof LAYERS)[number] | undefined
  for (const layer of LAYERS) {
    const verdict = layers[layer]?.[tool]
    if (verdict === 'deny') return { verdict: 'deny', decidedBy: layer }
    if (verdict === 'ask' && asking === undefined) asking = layer
    if (verdict === 'allow' && allowing === undefined) allowing = layer
  }
  if (asking !== undefined) return { verdict: 'ask', decidedBy: asking }
  return { verdict: 'allow', decidedBy: allowing }
}

/** The names of the tools a session preset leaves in the surface. */
export type ToolSurface = readonly string[]

/**
 * Apply the session preset's trim (`§9.1.2` row 4).
 *
 * A trimmed tool is not "denied" — it is absent, and the difference matters: a model that is
 * told a tool exists and gets a denial will keep trying, while a tool it never saw it cannot
 * ask for. That is why the trim happens here, on the surface, and not as another `deny` layer.
 * @param registered - every tool the installation offers.
 * @param preset - the preset's allowed names, or `undefined` when the preset does not trim.
 * @returns the tools the session may call.
 */
export function trimSurface(registered: ToolSurface, preset: ToolSurface | undefined): ToolSurface {
  if (preset === undefined) return registered
  const kept = new Set(preset)
  return registered.filter(tool => kept.has(tool))
}
