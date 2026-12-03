import { expect, it } from 'vitest'
import { VERSION } from '../src/index.ts'

it('exposes the @tzs/session-paged-reader skeleton version', () => {
  expect(VERSION).toBe('0.0.0')
})
