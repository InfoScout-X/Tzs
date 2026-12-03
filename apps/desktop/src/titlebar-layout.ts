/**
 * 复用形态: F5 | 来源: apps/desktop/electron:main.ts:66-69（取值与 titleBarOverlay 用法原样搬来，断言与换算为新写）
 *
 * S34: the one place that owns the Windows frameless-window geometry.
 *
 * `renderer/styles.css` mirrors these numbers (`--tzs-windows-titlebar-height`,
 * `.tzs-win-caption-controls`), so a change here without a matching CSS change
 * turns the drag band into a click-eating overlay — which is exactly the bug
 * §S34.2 is about. {@link checkTitlebarLayout} is the assertion the unit test
 * pins, and the Renderer must keep `-webkit-app-region: no-drag` on every
 * interactive control that sits inside {@link WINDOWS_TOOLBAR_BAND}.
 */

/** Height Electron reserves for the native caption buttons (`titleBarOverlay.height`). */
export const WINDOWS_TITLEBAR_HEIGHT = 40

/** Top band the Renderer treats as chrome: caption controls plus draggable bar. */
export const WINDOWS_TOOLBAR_BAND = 76

/** Square size of the custom caption buttons in the Renderer. */
export const WINDOWS_CAPTION_CONTROL_SIZE = 28

/** Gap between the caption controls and the edge they hug. */
export const WINDOWS_CAPTION_CONTROL_INSET = 12

/** Where the caption control row starts, matching `top: calc((H - 28px) / 2)` in CSS. */
export function captionControlTop(titlebarHeight: number = WINDOWS_TITLEBAR_HEIGHT): number {
  return (titlebarHeight - WINDOWS_CAPTION_CONTROL_SIZE) / 2
}

/**
 * Assert the geometry still lines up.
 *
 * A titlebar taller than the toolbar band means the Renderer pads content under
 * an overlay whose buttons no longer sit where the CSS thinks they do; a
 * control row that pokes below the band means a button can end up under the
 * page hit-test region.
 * @returns the list of problems; empty means consistent.
 */
export function checkTitlebarLayout(layout: {
  readonly titlebarHeight?: number
  readonly toolbarBand?: number
  readonly controlSize?: number
  readonly controlTop?: number
} = {}): readonly string[] {
  const titlebarHeight = layout.titlebarHeight ?? WINDOWS_TITLEBAR_HEIGHT
  const toolbarBand = layout.toolbarBand ?? WINDOWS_TOOLBAR_BAND
  const controlSize = layout.controlSize ?? WINDOWS_CAPTION_CONTROL_SIZE
  const controlTop = layout.controlTop ?? captionControlTop(titlebarHeight)
  const problems: string[] = []
  if (titlebarHeight <= 0) problems.push('titlebar height must be positive')
  if (toolbarBand < titlebarHeight) {
    problems.push(`toolbar band ${String(toolbarBand)} is shorter than the titlebar overlay ${String(titlebarHeight)}`)
  }
  if (controlTop < 0) problems.push('caption controls start above the window')
  if (controlTop + controlSize > titlebarHeight) {
    problems.push(
      `caption controls (${String(controlTop)}..${String(controlTop + controlSize)}px) overflow the ${String(titlebarHeight)}px overlay`,
    )
  }
  return problems
}
