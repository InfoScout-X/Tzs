/**
 * The sidebar entry the Cordis surfaces fall back to when the Host declares the
 * runner unavailable: the same badge, disabled, with the reason in its label.
 * Nothing here reads the runner, so opening the sidebar sends no request.
 */

import type { ReactNode } from 'react'
import { IconCordisPluginOutlineRegular } from '@tzs/client-ui-primitives'
import type {} from '@tzs/client-ui-sidebar/client'
import type { PropsLocale, PropsRuntime } from '@tzs/client-ui-slots'
import type { CordisKey } from './locales.ts'
import css from './CordisPanel.module.css'

/** Props the sidebar binds for the disabled entry. */
export type CordisUnavailableEntryProps =
  PropsRuntime<'sidebar.footer.action'> & PropsLocale<'cordis'>

/**
 * Render the disabled Cordis badge.
 * @param props - localized text.
 * @returns the badge, disabled, plus the reason as its tooltip.
 */
export function CordisUnavailableEntry({ t }: CordisUnavailableEntryProps): ReactNode {
  const reason: CordisKey = 'panel.unavailable'
  return (
    <div className={css.footerButtons}>
      <button
        type="button"
        className={css.badge}
        data-cordis-badge={0}
        data-cordis-unavailable
        aria-label={t(reason)}
        title={t(reason)}
        aria-disabled="true"
        disabled
      >
        <IconCordisPluginOutlineRegular size={18} />
        <span className={css.badgeLabel}>{t(reason)}</span>
      </button>
    </div>
  )
}
