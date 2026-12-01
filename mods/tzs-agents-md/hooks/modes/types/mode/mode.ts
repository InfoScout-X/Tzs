/**
 * Which project instructions the plugin loads: the `instructionFiles`
 * option.
 *
 * `tzs-md` loads none of its own, the engine's TZS.md walk standing
 * alone; `tzs-md-or-agents-md` loads AGENTS.md where the project has no
 * TZS.md; `tzs-md-and-agents-md` loads AGENTS.md beside TZS.md;
 * `managed-only` loads neither, taking the project's and the person's
 * TZS.md files out of the conversation's context.
 */
export type Mode =
  | 'tzs-md'
  | 'tzs-md-or-agents-md'
  | 'tzs-md-and-agents-md'
  | 'managed-only'
