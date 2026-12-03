// reuse-exempt: 分别验证正文与 Markdown LRU 的容量、字节和绕过边界。
import { expect, it } from 'vitest'
import { ConversationLru, MARKDOWN_CACHE_LIMIT, MAX_CACHEABLE_MESSAGE_BYTES, RAW_CACHE_LIMIT, utf8Bytes } from '../src/markdown/conversation-cache.ts'

it.each([RAW_CACHE_LIMIT, MARKDOWN_CACHE_LIMIT])('evicts the oldest entries within both limits', limit => {
  const cache = new ConversationLru<number, string>(limit)
  for (let i = 0; i < limit.entries; i++) cache.put(i, 'row', 3, 3)
  expect(cache.get(0)).toBe('row')
  cache.put(limit.entries, 'new', 3, 3)
  expect(cache.get(1)).toBeUndefined()
  expect(cache.get(0)).toBe('row')
  expect(cache.size).toBe(limit.entries)
  cache.put(-1, 'a large render', limit.bytes, 14)
  expect(cache.size).toBe(1)
  expect(cache.bytes).toBe(limit.bytes)
})

it('bypasses over-512 KiB UTF-8 messages and streaming without evicting the hot entry', () => {
  const cache = new ConversationLru<string, string>(RAW_CACHE_LIMIT)
  const bytes = utf8Bytes('中'.repeat(180_000))
  expect(bytes).toBeGreaterThan(MAX_CACHEABLE_MESSAGE_BYTES)
  cache.put('hot', 'content', 7, 7)
  cache.put('large', 'oversize', bytes, bytes)
  cache.put('stream', 'partial', 7, 7, true)
  cache.put('edge', 'full', MAX_CACHEABLE_MESSAGE_BYTES, MAX_CACHEABLE_MESSAGE_BYTES)
  expect(cache.get('large')).toBeUndefined()
  expect(cache.get('stream')).toBeUndefined()
  expect(cache.get('hot')).toBe('content')
  expect(cache.get('edge')).toBe('full')
})
