import { BrandWordmark, TzsEmblem } from '@tzs/client-ui-primitives'
import type { SidebarBrandMarkOwnerProps } from '@tzs/client-ui-sidebar/client'

/**
 * Render the official mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the official circular emblem.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <TzsEmblem size={size} />
}

/**
 * Render the official name artwork without its independently slotted mark.
 * @returns the official name wordmark.
 */
export function OfficialBrandName() {
  return <BrandWordmark includeMark={false} />
}
