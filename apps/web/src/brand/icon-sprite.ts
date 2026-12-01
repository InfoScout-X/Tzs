/**
 * Mount DSH's official SVG icon symbol sprite (`ICON_SYMBOLS`) once into `document.body`.
 * Every `<Icon* />` component exported by `@tzs/client-ui-primitives` references
 * `#dsw-icon-<glyph>-<weight>` via `<use href="#..." />`.
 */

import { ICON_SYMBOLS } from '@tzs/client-ui-primitives'

const SPRITE_ID = 'tzs-dsw-icon-sprite'
const SVG_NS = 'http://www.w3.org/2000/svg'

export function mountIconSprite(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(SPRITE_ID) !== null) return

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.id = SPRITE_ID
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  svg.style.position = 'absolute'
  svg.style.width = '0'
  svg.style.height = '0'
  svg.style.overflow = 'hidden'
  svg.style.pointerEvents = 'none'

  const parser = new DOMParser()
  const frag = document.createDocumentFragment()

  for (const [symbolId, rawSvg] of Object.entries(ICON_SYMBOLS)) {
    const parsed = parser.parseFromString(rawSvg, 'image/svg+xml')
    const root = parsed.documentElement
    if (root.tagName.toLowerCase() !== 'svg') continue
    const symbol = document.createElementNS(SVG_NS, 'symbol')
    symbol.id = symbolId
    for (const attr of Array.from(root.attributes)) {
      if (attr.name === 'xmlns' || attr.name === 'width' || attr.name === 'height') continue
      symbol.setAttribute(attr.name, attr.value)
    }
    for (const child of Array.from(root.childNodes)) {
      symbol.appendChild(document.importNode(child, true))
    }
    frag.appendChild(symbol)
  }

  svg.appendChild(frag)
  document.body.prepend(svg)
}
