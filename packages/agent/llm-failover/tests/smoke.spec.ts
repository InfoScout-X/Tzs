import { expect, it } from 'vitest'
import { VERSION } from '../src/index.ts'

it('exposes the @tzs/llm-failover skeleton version', () => {
  expect(VERSION).toBe('0.0.0')
})
