/** Typed Agent Teams failures. */

import { TzsError } from '@tzs/llm'

/** Stable failure raised by the Team domain. */
export class TeamError extends TzsError {
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'TeamError'
  }
}
