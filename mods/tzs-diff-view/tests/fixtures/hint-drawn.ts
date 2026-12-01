import type { RenderElement } from '@tzs/plugin-api'

/**
 * What the engine draws for the hint, standing in beneath the plugin.
 */
export const HINT_DRAWN: RenderElement = {
  type: 'Text',
  children: ['? for shortcuts'],
}
