import type { IconProps } from './icons/props.ts'
import { TzsEmblem } from './TzsEmblem.tsx'

/** Display options for the official Tzs brand wordmark. */
export interface BrandWordmarkProps extends IconProps {
  /** Whether to include the leading circular Tzs mark; defaults to true. */
  includeMark?: boolean | undefined
}

/**
 * Render the official Tzs brand wordmark (zero DeepSeek or whale artwork).
 * @param props.size - height in px (default 24).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading circular mark.
 */
export function BrandWordmark({ size = 24, className, includeMark = true }: BrandWordmarkProps) {
  return (
    <span
      className={className}
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: Math.max(5, Math.round(size * 0.25)),
        height: size,
        lineHeight: `${size}px`,
        fontFamily: 'var(--dsw-font-family-brand, Montserrat, sans-serif)',
        fontSize: Math.round(size * 0.78),
        fontWeight: 600,
        letterSpacing: '0.03em',
        color: 'currentColor',
      }}
    >
      {includeMark ? <TzsEmblem size={size} /> : null}
      <span>Tzs</span>
    </span>
  )
}
