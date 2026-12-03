// reuse-exempt: SYS-30 访问哨兵供历史消息离屏卸载和网络取消使用。
export class ViewportVisit {
  #entered = false
  #attempted = false
  #lastExit: number | undefined
  #active: AbortController | undefined

  constructor(private readonly minScroll = 32) {}

  enter(scrollTop: number): boolean {
    if (this.#entered) return true
    if (this.#lastExit !== undefined && Math.abs(scrollTop - this.#lastExit) < this.minScroll) return false
    this.#entered = true
    this.#attempted = false
    return true
  }

  begin(): AbortSignal | undefined {
    if (!this.#entered || this.#attempted) return undefined
    this.#attempted = true
    this.#active = new AbortController()
    return this.#active.signal
  }

  leave(scrollTop: number): void {
    if (!this.#entered) return
    this.#entered = false
    this.#lastExit = scrollTop
    this.#active?.abort()
    this.#active = undefined
  }

  dispose(): void {
    this.#active?.abort()
    this.#active = undefined
    this.#entered = false
    this.#attempted = false
    this.#lastExit = undefined
  }
}
