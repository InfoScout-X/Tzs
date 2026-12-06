/**
 * The web search and fetch settings page, browser half: one provider menu per
 * capability, which writes the `web` provider selection, the Search API result
 * count over the `web-deepseek-api` namespace, and legacy Messages search's
 * key, endpoint, and search limit over `web-search-deepseek`. The page
 * registers into the Plugins page's `plugins.item` slot while the Host serves
 * `web`; a provider's own controls appear only while the Host serves its
 * namespace.
 */

// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@tzs/client-locale/client'
// Type-only: the ctx.configForms Context merge. Cross-plugin collaboration
// goes through the service, never a value import (client bundle purity gate).
import type {} from '@tzs/client-ui-settings/client'
// Type-only: the Plugins page's SlotMap merge (the 'plugins.item' entry).
import type {} from '@tzs/client-ui-plugin-manager/client'
import type {} from '@tzs/client-ui-renderer/client'
// Type-only: the ctx.remote Context merge and the forwarded-event key face.
import type {} from '@tzs/api-remotes/client'
import type { Context as ClientContext } from '@tzs/cordis'
import { WebSearchCard } from './WebSearchCard.tsx'
import { WebSearchUnavailable } from './WebSearchUnavailable.tsx'
import { WEB_API_NS, WEB_NS, WEB_SEARCH_NS, WebSearchCardController } from './web-search-card-controller.ts'
import { en, ja, es, fr, de, ru, pt, zh, type WebSearchSettingsLocaleKey } from './locales.ts'

export type { WebSearchCardProps } from './WebSearchCard.tsx'
export type {
  WebApiSettings, WebLegacySettings, WebProviderSelection, WebSearchCardFace, WebSearchCardScopes, WebSearchCardState,
} from './web-search-card-controller.ts'
export type { WebSearchSettingsLocaleKey } from './locales.ts'

declare module '@tzs/client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Web search and fetch settings page copy. */
    'settings.webSearch': WebSearchSettingsLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
export const NS = 'settings.webSearch'

/** Required services (cordis fiber inject). `remote.web` is not one of them: a Host that declares the
 * provider list unavailable still gets this page, as the disabled entry instead of no entry at all. */
export const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']

/** The declared optional endpoint this page owns. */
export const CAPABILITY_ENDPOINT = 'web/listProviders'

/**
 * Whether a capability report refuses the provider list.
 *
 * Only an explicit declaration counts: a missing report, an undeclared
 * endpoint, or an available one all keep today's behaviour, matching the
 * gateway's own fail-open rule.
 * @param report - the report the page holds, when it holds one.
 * @param endpoint - the endpoint this entry depends on.
 * @returns true when the Host declared the entry unavailable.
 */
export function declaresCapabilityUnavailable(
  report: { readonly endpoints: ReadonlyMap<string, { state: string; requestPolicy: string }> } | undefined,
  endpoint: string,
): boolean {
  const entry = report?.endpoints.get(endpoint)
  return entry !== undefined && (entry.state === 'unavailable' || entry.requestPolicy === 'do-not-send')
}

/**
 * Mount the web search and fetch settings page while the Host serves the `web`
 * namespace, and a disabled entry when the Host declares the provider list
 * unavailable.
 * @param ctx - the browser plugin context.
 */
export async function apply(ctx: ClientContext): Promise<void> {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-web-search: dictionaries')
  const refresh = ctx.remote.$capabilitiesRefresh
  const report = refresh === undefined ? ctx.remote.$capabilities : await refresh.call(ctx.remote)
  if (declaresCapabilityUnavailable(report, CAPABILITY_ENDPOINT)) {
    // Nothing is constructed from the unavailable namespace, so this entry cannot read it.
    ctx.effect(() => ctx.slots.inject('plugins.item', () => ctx.slots.register({
      name: 'plugins.item', id: 'web-search', order: 20, label: () => t('title'), locale: NS,
    }, WebSearchUnavailable)), 'ui-settings-web-search: disabled page')
    return
  }
  ctx.inject(['remote.web'], (scope: ClientContext) => {
    const card = new WebSearchCardController({
      web: ctx.configForms.get(WEB_NS), api: ctx.configForms.get(WEB_API_NS), legacy: ctx.configForms.get(WEB_SEARCH_NS),
    }, ctx)
    scope.effect(() => () => { card.dispose() }, 'ui-settings-web-search: form subscription')
    // The credentials the page reports are not part of any settings section, so
    // no scope publishes when one is written. This is the only signal
    // that a key written on another surface reached the Host.
    scope.effect(
      () => ctx.remote.$on('credentials/reference-updated', (ref) => { card.refreshCredential(ref) }),
      'ui-settings-web-search: credential invalidations',
    )
    // Plugins register and retract providers without touching any settings
    // section, and a reconnected Host may hold a different set.
    scope.effect(() => {
      const disposers = [
        ctx.remote.$on('web/providers-changed', () => { card.refreshProviders() }),
        scope.on('connection/reset', () => { card.refreshProviders() }),
      ]
      return () => { for (const dispose of disposers) dispose() }
    }, 'ui-settings-web-search: provider invalidations')
    scope.effect(() => ctx.configForms.whileServed([WEB_NS], () => scope.slots.inject('plugins.item', () => scope.slots.register({
      name: 'plugins.item', id: 'web-search', order: 20, label: () => t('title'), locale: NS, inject: () => card.inject(),
    }, WebSearchCard))), 'ui-settings-web-search: page')
  })
}
