// reuse-exempt: Pins the frameless-window geometry shared by main.ts and renderer/styles.css.
/**
 * S34 — the frameless Windows titlebar geometry.
 *
 * The bug this guards against is a drag band taller than the band the CSS pads
 * for, which turns the overlay into a click eater. The numbers here must match
 * `renderer/styles.css` (`--tzs-windows-titlebar-height`, `.tzs-win-caption-controls`).
 */
import { describe, expect, it } from 'vitest'
import {
  WINDOWS_CAPTION_CONTROL_INSET,
  WINDOWS_CAPTION_CONTROL_SIZE,
  WINDOWS_TITLEBAR_HEIGHT,
  WINDOWS_TOOLBAR_BAND,
  captionControlTop,
  checkTitlebarLayout,
} from '../src/titlebar-layout.ts'

describe('windows titlebar layout', () => {
  it('keeps the shipped geometry consistent', () => {
    expect(checkTitlebarLayout()).toEqual([])
  })

  it('pins the numbers the Renderer mirrors in CSS', () => {
    expect(WINDOWS_TITLEBAR_HEIGHT).toBe(40)
    expect(WINDOWS_TOOLBAR_BAND).toBe(76)
    expect(WINDOWS_CAPTION_CONTROL_SIZE).toBe(28)
    expect(WINDOWS_CAPTION_CONTROL_INSET).toBe(12)
    expect(captionControlTop()).toBe(6)
  })

  it('reports a band shorter than the overlay', () => {
    expect(checkTitlebarLayout({ titlebarHeight: 40, toolbarBand: 32 }))
      .toEqual(['toolbar band 32 is shorter than the titlebar overlay 40'])
  })

  it('reports caption controls that overflow the overlay', () => {
    expect(checkTitlebarLayout({ titlebarHeight: 40, controlSize: 44 }))
      .toEqual(['caption controls (6..50px) overflow the 40px overlay'])
  })

  it('reports caption controls that start above the window', () => {
    expect(checkTitlebarLayout({ titlebarHeight: 20, toolbarBand: 76 }))
      .toEqual(['caption controls start above the window', 'caption controls (-4..24px) overflow the 20px overlay'])
  })

  it('reports a non-positive titlebar height', () => {
    expect(checkTitlebarLayout({ titlebarHeight: 0, toolbarBand: 76, controlTop: 0 }))
      .toContain('titlebar height must be positive')
  })
})
