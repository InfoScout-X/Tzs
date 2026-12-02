import { expect, it } from 'vitest'
import { VERSION } from '../src/index.ts'

it('exposes the @tzs/desktop-cua skeleton version', () => {
  expect(VERSION).toBe('0.0.0')
})
