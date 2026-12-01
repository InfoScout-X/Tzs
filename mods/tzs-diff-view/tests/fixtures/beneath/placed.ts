import type { ResultOf } from '@tzs/plugin-api'

/**
 * What an engine answers an open it seats and draws.
 */
export const PLACED: ResultOf['ui.open'] = { value: { isPlaced: true } }
