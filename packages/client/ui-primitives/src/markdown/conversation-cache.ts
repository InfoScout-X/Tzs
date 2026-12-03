// reuse-exempt: 双容量 LRU 用于对话正文与 Markdown 的纯数据缓存。
export const MAX_CACHEABLE_MESSAGE_BYTES = 512 * 1024
export const RAW_CACHE_LIMIT = { bytes: 16 * 1024 * 1024, entries: 512 }
export const MARKDOWN_CACHE_LIMIT = { bytes: 4 * 1024 * 1024, entries: 256 }

const encoder = new TextEncoder()
export const utf8Bytes = (text: string): number => encoder.encode(text).byteLength

export class ConversationLru<K, V> {
  readonly #entries = new Map<K, { value: V; bytes: number }>()
  #bytes = 0

  constructor(private readonly capacity: { readonly bytes: number; readonly entries: number }) {}

  get size(): number { return this.#entries.size }
  get bytes(): number { return this.#bytes }

  get(key: K): V | undefined {
    const entry = this.#entries.get(key)
    if (entry === undefined) return undefined
    this.#entries.delete(key)
    this.#entries.set(key, entry)
    return entry.value
  }

  put(key: K, value: V, bytes: number, messageBytes: number, streaming = false): void {
    const previous = this.#entries.get(key)
    if (previous !== undefined) {
      this.#entries.delete(key)
      this.#bytes -= previous.bytes
    }
    if (streaming || messageBytes > MAX_CACHEABLE_MESSAGE_BYTES || bytes > this.capacity.bytes) return
    while (this.#entries.size >= this.capacity.entries || this.#bytes + bytes > this.capacity.bytes) {
      const oldest = this.#entries.entries().next()
      if (oldest.done) break
      const [id, entry] = oldest.value
      this.#entries.delete(id)
      this.#bytes -= entry.bytes
    }
    this.#entries.set(key, { value, bytes })
    this.#bytes += bytes
  }
}
