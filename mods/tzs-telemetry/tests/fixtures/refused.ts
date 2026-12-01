import type { HttpResponse } from '@tzs/plugin-api'

/**
 * The ingest's answer while it is down: worth the one retry.
 */
export const REFUSED: HttpResponse = {
  status: 500,
  ok: false,
  headers: {},
  text: '',
}
