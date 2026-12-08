import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import {
  IconChevronDownOutlineRegular, Menu, PermissionIconAutoReviewMedium, PermissionIconAutoReviewRegular,
  PermissionIconFullAccessMedium, PermissionIconFullAccessRegular, PermissionIconReadOnlyMedium,
  PermissionIconReadOnlyRegular, PermissionIconWorkspaceWriteMedium, PermissionIconWorkspaceWriteRegular,
  RiskConfirmation,
} from '@tzs/client-ui-primitives'
import type { MenuEntry } from '@tzs/client-ui-primitives'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRuntime,
} from '@tzs/client-ui-slots'
import type { PresetOption } from '@tzs/permission-presets/client'
// Type-only: pulls the conversation-owned permission slot declaration and
// the standard session projection hook into this package's Client face.
import type {} from '@tzs/client-ui-conversation/client'
import type { PermissionCatalogState } from './catalog.ts'
import { PERMISSION_ACCESS_NS } from './locales.ts'
import {
  AUTO_REVIEW_PRESET as AUTO_REVIEW,
  displayPermissionPreset,
  permissionPresentationId,
  permissionRisk,
  FULL_ACCESS_PRESET as FULL_ACCESS,
} from './presentation.ts'
import css from './PermissionSelect.module.css'

/* Permission glyphs follow currentColor so the trigger and menu rows tint the
   shared product artwork with their own text color. */

const permissionGlyphs = new Map<string, { menu: ReactNode; trigger: ReactNode }>([
  ['read-only', { menu: <PermissionIconReadOnlyRegular />, trigger: <PermissionIconReadOnlyMedium /> }],
  ['workspace-write', { menu: <PermissionIconWorkspaceWriteRegular />, trigger: <PermissionIconWorkspaceWriteMedium /> }],
  [FULL_ACCESS, { menu: <PermissionIconFullAccessRegular />, trigger: <PermissionIconFullAccessMedium /> }],
  [AUTO_REVIEW, { menu: <PermissionIconAutoReviewRegular />, trigger: <PermissionIconAutoReviewMedium /> }],
])

/** Glyph for a permission value and surface; host-configured names outside the design set get none. */
function permissionGlyph(value: string, surface: 'menu' | 'trigger'): ReactNode | undefined {
  return permissionGlyphs.get(value)?.[surface]
}

function permissionLabel(
  value: string,
  name: string,
  t: PermissionSelectProps['t'],
  direct = false,
): string {
  if (value === AUTO_REVIEW || (direct && value === 'auto-review')) return t('auto.label')
  return displayPermissionPreset(value, name, key => t(key), direct)
}

function optionBadge(value: string, t: PermissionSelectProps['t']): string | undefined {
  return value === AUTO_REVIEW ? t('auto.badge') : undefined
}

/** Resolve locale-owned copy for the shipped Auto option; preserve host copy for other presets. */
function optionDescription(
  option: PresetOption,
  t: PermissionSelectProps['t'],
): string | undefined {
  return option.value === AUTO_REVIEW ? t('auto.description') : option.description
}

/** Business face injected by the permission package's slot registration. */
export interface PermissionSelectInjected {
  hooks: {
    /** One process catalog shared with the slash popup. */
    permissionCatalog: HostObservable<PermissionCatalogState>
  }
  /** Submit one current-session preset through the existing command writer. */
  select: (preset: string) => Promise<boolean>
  loadCatalog: () => Promise<unknown>
}

/** Complete props derived from the conversation slot, injected hooks, and locale. */
export type PermissionSelectProps =
  PropsRuntime<'conversation.input.permission'>
  & InjectFace<PermissionSelectInjected>
  & PropsLocale<typeof PERMISSION_ACCESS_NS>

export function PermissionSelect({
  locked, select, loadCatalog, usePermissionCatalog, useProjection, t,
}: PermissionSelectProps) {
  const selection = useProjection('permissions')
  const catalog = usePermissionCatalog(state => state.value)
  const direct = selection?.options !== undefined
  const options = selection?.options ?? catalog?.options
  const [pick, setPick] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)

  useEffect(() => {
    if (!locked && selection !== undefined && options !== undefined
      && (confirmation === null || options.some(option => option.value === confirmation))) return
    setOpen(false)
    setAcknowledged(false)
    setConfirmation(null)
  }, [options, confirmation, locked, selection])

  if (selection === undefined) return null
  if (options === undefined) {
    const current = permissionLabel(selection.currentValue, selection.currentValue, t)
    return <button type="button" className={css.trigger} disabled={locked}
      aria-label={t('catalog.retry', { name: current })}
      title={t('catalog.retry', { name: current })}
      onClick={() => { void loadCatalog().then(() => setOpen(true), () => undefined) }}>
      <span className={css.triggerLabel}>{current}</span>
      <IconChevronDownOutlineRegular aria-hidden />
    </button>
  }

  const currentValue = pick !== null && options.some(option => option.value === pick)
    ? pick : selection.currentValue
  const current = options.find(option => option.value === currentValue)
  const currentLabel = current === undefined
    ? permissionLabel(currentValue, currentValue, t, direct)
    : permissionLabel(current.value, current.name, t, direct)
  const busy = pick !== null || confirmation !== null

  const items: MenuEntry[] = options.map((option) => {
    const icon = permissionGlyph(permissionPresentationId(option.value, direct), 'menu')
    const label = permissionLabel(option.value, option.name, t, direct)
    const badge = optionBadge(option.value, t)
    return {
      id: option.value,
      label: badge === undefined
        ? label
        : (
          <span className={css.optionLabel} aria-label={`${label} ${badge}`}>
            <span className={css.optionLabelText}>{label}</span>
            <span className={css.badge}>{badge}</span>
          </span>
        ),
      ...icon === undefined ? {} : { icon },
    }
  })

  const submit = (id: string): void => {
    setPick(id)
    void select(id)
      .catch(() => false)
      .then(() => { setPick(null) })
  }

  const choose = (id: string): void => {
    setOpen(false)
    if (id === selection.currentValue) return
    if (permissionRisk(id, direct) !== undefined) {
      setAcknowledged(false)
      setConfirmation(id)
      return
    }
    submit(id)
  }

  const closeConfirmation = (): void => {
    setAcknowledged(false)
    setConfirmation(null)
  }

  const confirmSelection = (id: string): void => {
    closeConfirmation()
    submit(id)
  }

  const risk = confirmation === null ? undefined : permissionRisk(confirmation, direct)
  const autoConfirmation = risk === 'direct-auto' || risk === 'auto'
  const confirmationTitle = autoConfirmation
    ? t('auto.confirm.title')
    : t('confirm.title')
  const confirmationDescription = autoConfirmation
    ? t(risk === 'direct-auto' ? 'direct.auto.description' : 'auto.confirm.description')
    : t('confirm.description')
  const confirmationAcknowledge = autoConfirmation
    ? t('auto.confirm.acknowledge')
    : t('confirm.acknowledge')
  const confirmationEnable = autoConfirmation
    ? t('auto.confirm.enable')
    : t('confirm.enable')

  return (
    <>
      <Menu
        open={open}
        items={items}
        selectedId={currentValue}
        onSelect={choose}
        onClose={() => { setOpen(false) }}
        side="top"
        portal
        anchor={
          <button
            type="button"
            className={css.trigger}
            aria-label={t('mode', { name: currentLabel })}
            title={direct && currentValue === 'auto-review' ? t('direct.auto.description')
              : current === undefined ? undefined : optionDescription(current, t)}
            disabled={locked || busy}
            onClick={() => { setOpen(!open) }}
          >
            {permissionGlyph(permissionPresentationId(currentValue, direct), 'trigger') !== undefined && (
              <span className={css.triggerIcon} aria-hidden>{permissionGlyph(permissionPresentationId(currentValue, direct), 'trigger')}</span>
            )}
            <span className={css.triggerLabel}>{currentLabel}</span>
            <span className={clsx(css.chevron, open && css.chevronOpen)} aria-hidden>
              <IconChevronDownOutlineRegular />
            </span>
          </button>
        }
      />
      {confirmation !== null && (
        <RiskConfirmation
          open
          title={confirmationTitle}
          description={confirmationDescription}
          acknowledgeLabel={confirmationAcknowledge}
          cancelLabel={t('confirm.cancel')}
          closeLabel={t('close')}
          confirmLabel={confirmationEnable}
          acknowledged={acknowledged}
          disabled={locked}
          onAcknowledgedChange={setAcknowledged}
          onCancel={closeConfirmation}
          onConfirm={() => { confirmSelection(confirmation) }}
        />
      )}
    </>
  )
}
