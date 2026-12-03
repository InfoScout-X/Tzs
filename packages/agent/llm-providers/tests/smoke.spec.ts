import { expect, it } from 'vitest'
import { VERSION } from '../src/index.ts'

it('exposes the @tzs/llm-providers skeleton version', () => {
  expect(VERSION).toBe('0.0.0')
})
