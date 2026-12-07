// reuse-exempt: browser entry and Models settings registration for BYOK
import type { Context } from '@tzs/cordis'
import { mountByokModelPluginCard } from '@tzs/client-ui-settings-models/client'

export const inject = ['slots']

/** Contribute this provider plugin's card to the Models settings section. */
export function apply(ctx: Context): void {
  mountByokModelPluginCard(ctx, 'llm-provider-byok')
}
