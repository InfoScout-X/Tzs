import type { IconProps } from './icons/props.ts'

/** Native viewBox of the circular Tzs emblem. */
export const TZS_EMBLEM_VIEWBOX = { width: 24, height: 24 }

/** Minimal geometric circle path for signature consumers. */
export const TZS_EMBLEM_PATH = 'M12 1a11 11 0 1 0 0 22 11 11 0 0 0 0-22Z'

/**
 * Render the official Tzs circular headphones emblem.
 * Scales crisply at any pixel size across light and dark themes.
 * @param props.size - diameter in px (default 24).
 * @param props.className - extra class for layout placement.
 */
export function TzsEmblem({ size = 24, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="32" cy="32" r="30" fill="#D8D8D8" />
      <circle cx="32" cy="29" r="13.5" fill="#FFFFFF" />
      <path d="M12.5 52.5C16.5 45.2 23.6 42 32 42C40.4 42 47.5 45.2 51.5 52.5A28.8 28.8 0 0 1 12.5 52.5Z" fill="#FFFFFF" />
      <path
        d="M18.5 31V28C18.5 20.54 24.54 14.5 32 14.5C39.46 14.5 45.5 20.54 45.5 28V31"
        stroke="#0A0A0A"
        strokeWidth="3.6"
        strokeLinecap="round"
      />
      <rect x="15.2" y="29" width="5.2" height="11.2" rx="2.6" fill="#0A0A0A" />
      <rect x="43.6" y="29" width="5.2" height="11.2" rx="2.6" fill="#0A0A0A" />
    </svg>
  )
}
