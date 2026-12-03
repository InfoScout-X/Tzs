// reuse-exempt: SYS-30 访问边界用确定性滚动偏移验证取消与防回拉。
import { expect, it } from 'vitest'
import { ViewportVisit } from '../src/client/viewport-visit.ts'

it('loads once per visit and requires real scroll displacement before reloading', () => {
  const visit = new ViewportVisit(32)
  expect(visit.enter(400)).toBe(true)
  const first = visit.begin()
  expect(first?.aborted).toBe(false)
  expect(visit.enter(404)).toBe(true)
  expect(visit.begin()).toBeUndefined()
  visit.leave(440)
  expect(first?.aborted).toBe(true)
  expect(visit.enter(443)).toBe(false)
  expect(visit.begin()).toBeUndefined()
  expect(visit.enter(480)).toBe(true)
  const second = visit.begin()
  expect(second?.aborted).toBe(false)
  visit.dispose()
  expect(second?.aborted).toBe(true)
})
