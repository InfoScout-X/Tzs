// reuse-exempt: desktop boot gesture latch for lazy client module entries
const gestures = ['pointerdown', 'keydown', 'click'] as const

/** Remember the first gesture, but load nothing before the shell mounts. */
export function captureDeferredGesture(target: EventTarget): {
  ready: (release: () => void) => void
  dispose: () => void
} {
  let requested = false
  let disposed = false
  let onReady: (() => void) | undefined

  function removeListeners(): void {
    for (const type of gestures) target.removeEventListener(type, request, true)
  }

  function flush(): void {
    if (disposed || !requested || onReady === undefined) return
    const release = onReady
    dispose()
    release()
  }

  function request(): void {
    requested = true
    removeListeners()
    flush()
  }

  function dispose(): void {
    disposed = true
    onReady = undefined
    removeListeners()
  }

  for (const type of gestures) {
    target.addEventListener(type, request, { capture: true, passive: true })
  }
  return {
    ready(release) {
      if (disposed) return
      onReady = release
      flush()
    },
    dispose,
  }
}
