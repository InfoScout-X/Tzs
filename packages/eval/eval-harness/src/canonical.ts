/**
 * 复用形态: F6 | 四问全否: Q1: `packages/orchestration/core/src/idempotency.ts` 的 `canonicalJson` 签名是 `(value: unknown) => string`, 面向 HTTP 幂等键; 这里要的是「工具调用参数 → 稳定 16 进制摘要」并在提取器与回放器两侧逐字一致, 边界行为(原始 JSON 字符串入参、解析失败降级为字符串字面量)不同。
 * Q2: `@tzs/core` 不在 `@tzs/eval-harness` 的依赖白名单里, 反向引用会形成 eval → orchestration-core 的非法依赖方向。
 * Q3: 不是唯一实例——本函数是纯函数, 无状态无注入, 不涉及单例约束。
 * Q4: 不跟随上游演化——算法只由本包契约(SHA-256 over 字典序序列化)钉死, 上游改动不应波及评测基线。
 * sync-upstream: no
 *
 * Deterministic argument hashing shared by the extractor and the replay runner.
 *
 * The two sides must agree byte for byte, otherwise a replayed fixture never
 * matches the call it was recorded from. Records are serialised with sorted keys,
 * arrays keep their order, and `undefined` members vanish — the same JSON the wire
 * format would carry.
 * @module @tzs/eval-harness/canonical
 */

import { createHash } from 'node:crypto'

/** Serialise a JSON-like value with object keys in lexicographic order. */
export function canonicalize(value: unknown): string {
  const encoded = encode(value)
  return encoded === undefined ? 'null' : encoded
}

function encode(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    const items = value.map((item) => encode(item) ?? 'null')
    return `[${items.join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const parts: string[] = []
    for (const key of Object.keys(record).sort()) {
      const member = encode(record[key])
      if (member === undefined) continue
      parts.push(`${JSON.stringify(key)}:${member}`)
    }
    return `{${parts.join(',')}}`
  }
  return undefined
}

/**
 * Hash tool arguments the way the recorder and the replayer both do.
 *
 * `args` is usually the raw JSON string a session stores on a tool call, but an
 * already-parsed value is accepted so the runner can hash what it decoded.
 */
export function canonicalArgsHash(args: unknown): string {
  return createHash('sha256').update(canonicalize(parseIfJson(args))).digest('hex')
}

function parseIfJson(args: unknown): unknown {
  if (typeof args !== 'string') return args
  try {
    return JSON.parse(args) as unknown
  } catch {
    // Not JSON: the call carried a bare string, hash it as one.
    return args
  }
}
