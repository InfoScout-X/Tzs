/**
 * Official Tzs brand marks (Image 4 circular headphones logo + Montserrat `Tzs` wordmark).
 * Registers into Cordis `ctx.slots` (`sidebar.brand.mark`, `sidebar.brand.name`,
 * `conversation.hero.brand.mark`) with zero DeepSeek / whale brand leakage.
 */

import React, { useState } from 'react'
import type { Context } from '@tzs/cordis'
import { TzsEmblem } from '@tzs/client-ui-primitives'

export interface TzsLogoMarkProps {
  readonly size?: number
  readonly className?: string
}

/** Circular headphones logo faithful to Image 4 (raster PNG with crisp SVG fallback). */
export function TzsLogoMark({ size = 24, className }: TzsLogoMarkProps): React.ReactElement {
  const [imgFailed, setImgFailed] = useState(false)
  if (imgFailed) {
    return <TzsEmblem size={size} className={className} />
  }
  return (
    <img
      src="./tzs-logo.png"
      alt="Tzs"
      width={size}
      height={size}
      className={className}
      onError={() => setImgFailed(true)}
      style={{
        width: size,
        height: size,
        borderRadius: '9999px',
        objectFit: 'cover',
        display: 'block',
        flexShrink: 0,
      }}
      draggable={false}
    />
  )
}

export function TzsBrandWordmark({ size = 17 }: { readonly size?: number }): React.ReactElement {
  return (
    <span
      style={{
        fontFamily: 'var(--dsw-font-family-brand)',
        fontWeight: 600,
        fontSize: size,
        letterSpacing: '-0.02em',
        lineHeight: 1,
        color: 'var(--dsw-alias-label-primary)',
        userSelect: 'none',
      }}
    >
      Tzs
    </span>
  )
}

/** Cordis plugin registering Tzs brand identities into the DSH slot contract. */
export const TzsBrandPlugin = {
  name: 'tzs-ui-brand',
  inject: ['slots'] as const,
  apply(ctx: Context): void {
    ctx.slots.register({ name: 'sidebar.brand.mark', id: 'tzs-logo-mark' }, () => <TzsLogoMark size={22} />)
    ctx.slots.register({ name: 'sidebar.brand.name', id: 'tzs-brand-name' }, () => <TzsBrandWordmark size={16} />)
    ctx.slots.register({ name: 'conversation.hero.brand.mark', id: 'tzs-hero-mark' }, () => <TzsLogoMark size={52} />)
  },
}
