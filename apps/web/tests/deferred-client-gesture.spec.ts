// reuse-exempt: desktop first-gesture and lazy boot regression
import { expect, it, vi } from 'vitest'
import { captureDeferredGesture } from '../src/deferred-client-gesture.ts'

it('remembers an early pointer event but releases only once the shell mounts', () => {
  const target = new EventTarget()
  const release = vi.fn()
  const latch = captureDeferredGesture(target)
  target.dispatchEvent(new Event('pointerdown'))
  expect(release).not.toHaveBeenCalled()
  latch.ready(release)
  target.dispatchEvent(new Event('click'))
  latch.ready(release)
  expect(release).toHaveBeenCalledTimes(1)
})

it('loads nothing on idle or focus; accepts click-only activation', () => {
  const target = new EventTarget()
  const release = vi.fn()
  captureDeferredGesture(target).ready(release)
  target.dispatchEvent(new Event('focusin'))
  expect(release).not.toHaveBeenCalled()
  target.dispatchEvent(new Event('click'))
  target.dispatchEvent(new Event('keydown'))
  expect(release).toHaveBeenCalledTimes(1)
})

it('never releases entries on a discarded boot', () => {
  const target = new EventTarget()
  const release = vi.fn()
  const latch = captureDeferredGesture(target)
  target.dispatchEvent(new Event('keydown'))
  latch.dispose()
  latch.ready(release)
  target.dispatchEvent(new Event('pointerdown'))
  expect(release).not.toHaveBeenCalled()
})
