/**
 * 复用形态: F6 | 四问全否: Q1: 仓内无共享的字符→Token 估算器; `@tzs/llm` 的 `TokenUsage` 是真实供应商计量类型, 不在本包依赖内, 语义不同。
 * Q2: 包内自用, 无外部依赖。
 * Q3: 不是唯一实例——纯函数。
 * Q4: 不跟随上游演化——4 字符/Token 的确定性估算正是离线回放可复现的前提。
 * sync-upstream: no
 *
 * One token estimate, shared by extraction and replay.
 *
 * The extractor writes `maxTokens` budgets and the runner measures spent tokens;
 * if those two used different formulas the budget would compare apples to oranges
 * and either never fire or fire on every case. Both sides call this.
 * @module @tzs/eval-harness/tokens
 */

/** Characters per token used by the deterministic estimate. */
export const CHARS_PER_TOKEN = 4

/** Estimate the token cost of one string. */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN)
}

/** Estimate the token cost of several strings counted as one payload. */
export function estimateSequenceTokens(parts: readonly string[]): number {
  let length = 0
  for (const part of parts) length += part.length
  return length === 0 ? 0 : Math.ceil(length / CHARS_PER_TOKEN)
}
