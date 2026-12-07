// reuse-exempt: browser entry and Models settings registration for LM Studio
import type { Context } from '@tzs/cordis'
import { mountLocalModelPluginCard } from '@tzs/client-ui-settings-models/client'

export const inject = ['slots']

/** Contribute this provider plugin's card to the Models settings section. */
export function apply(ctx: Context): void {
  mountLocalModelPluginCard(ctx, { title: 'LM Studio', settingsNs: 'llm-provider-lm-studio', defaultBaseUrl: 'http://127.0.0.1:1234/v1' })
}
