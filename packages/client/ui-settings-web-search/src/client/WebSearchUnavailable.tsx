/**
 * The web search entry the Plugins page shows while the Host declares the
 * provider list unavailable: no controller, no read, one disabled card.
 */

import type { ReactNode } from 'react'
import type {} from '@tzs/client-ui-plugin-manager/client'
import type { PropsLocale, PropsRuntime } from '@tzs/client-ui-slots'
import css from './WebSearchUnavailable.module.css'

/** Props the renderer binds for the disabled entry; both views get localized text only. */
export type WebSearchUnavailableProps =
  PropsRuntime<'plugins.item'> & PropsLocale<'settings.webSearch'>

/**
 * Render the disabled stand-in for the provider page.
 * @param props - the page's view (`summary` or `page`) and localized text.
 * @returns the one-liner, or the page body with its reason.
 */
export function WebSearchUnavailable({ view, t }: WebSearchUnavailableProps): ReactNode {
  if (view === 'summary') return <span className={css.summary} data-web-search-unavailable>{t('providersUnavailable')}</span>
  return (
    <section className={css.page} aria-disabled="true" data-web-search-unavailable>
      <p className={css.title}>{t('providersUnavailable')}</p>
      <p className={css.detail}>{t('unavailable')}</p>
    </section>
  )
}
