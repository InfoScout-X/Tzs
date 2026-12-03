/**
 * 复用形态: F6 | 四问全否: Q1: `@tzs/outbound-guard` 的 `redactSecrets`/`redactUnknown` 只处理凭据模式, 不认操作系统主目录与用户名; 这里要的是「路径/身份泛化 + 凭据剥离」的组合语义与 `EvalJsonValue` 结构化返回值, 签名和边界都不同。
 * Q2: 包内自用, 不引其它层; 仅从 `@tzs/outbound-guard` 顶层取凭据规则, 依赖方向合法。
 * Q3: 不是唯一实例——纯函数, 每次调用独立, 不涉及单例约束。
 * Q4: 不跟随上游演化——泛化占位符是本包可提交产物的稳定契约, 上游规则变化只影响凭据部分。
 * sync-upstream: no
 *
 * Redaction for anything that leaves the machine as an eval case.
 *
 * Two passes over every string: first the machine's own identity (home directory,
 * user name) becomes `<USER_HOME>` / `<USER>`, then the shared outbound-guard
 * credential rules replace secrets with `[REDACTED]`. Both passes default to the
 * real OS values, so a caller that passes no options still cannot leak them.
 * @module @tzs/eval-harness/redact
 */

import { userInfo } from 'node:os'
import { homedir } from 'node:os'
import { REDACTION_PLACEHOLDER, redactSecrets } from '@tzs/outbound-guard'
import type { EvalJsonValue } from '@tzs/contracts'

/** Stands in for the recording machine's home directory. */
export const USER_HOME_PLACEHOLDER = '<USER_HOME>'
/** Stands in for the recording machine's account name. */
export const USER_NAME_PLACEHOLDER = '<USER>'
/** Stands in for the absolute path the session was recorded in. */
export const WORKSPACE_PLACEHOLDER = '<WORKSPACE>'

/** Where the machine's identity lives, when it must be overridden. */
export interface EvalRedactionTargets {
  readonly homeDir?: string
  readonly userName?: string
  /** Absolute paths from the recording, e.g. the session cwd. */
  readonly paths?: readonly string[]
}

/** Targets resolved against the running machine. */
export interface ResolvedRedactionTargets {
  readonly homeDir: string
  readonly userName: string
  readonly paths: readonly string[]
}

/**
 * Names too generic to replace blindly: rewriting the word "user" would mangle
 * every `user/message` mention in recorded tool output.
 */
const GENERIC_NAMES = new Set(['user', 'users', 'home', 'root', 'node', 'app', 'admin'])

/**
 * Key names whose value is a credential no matter what it looks like. The shared
 * rules only catch secrets with a recognisable shape or prefix; a hand-rolled
 * opaque key sits in a plain value and would otherwise ship verbatim.
 *
 * Matching ignores case and separators, so `api_key`, `apiKey` and `API-KEY` are
 * one name. Over-redacting a lookalike key is the intended failure direction.
 */
const SENSITIVE_KEY_PARTS = [
  'apikey',
  'accesskey',
  'secret',
  'token',
  'password',
  'passwd',
  'credential',
  'authorization',
  'cookie',
  'privatekey',
] as const

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, '')
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part))
}

/** Fill missing targets from the running machine. */
export function resolveRedactionTargets(targets: EvalRedactionTargets = {}): ResolvedRedactionTargets {
  return {
    homeDir: targets.homeDir ?? safeHomedir(),
    userName: targets.userName ?? safeUserName(),
    // Longest first so a nested checkout replaces before its parent does.
    paths: [...(targets.paths ?? [])].filter((path) => path.trim().length > 0).sort((a, b) => b.length - a.length),
  }
}

function safeHomedir(): string {
  try {
    return homedir()
  } catch {
    return ''
  }
}

function safeUserName(): string {
  try {
    return userInfo().username
  } catch {
    return ''
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Every printed form one absolute path can take inside a recorded log. */
function pathVariants(path: string): readonly string[] {
  const slash = path.replace(/\\/gu, '/')
  const back = path.replace(/\//gu, '\\')
  return [...new Set([path, slash, back, back.replace(/\\/gu, '\\\\'), slash.replace(/\//gu, '\\/')])]
}

/** Generalise machine identity, then strip credentials. */
export function generalizeText(text: string, targets: ResolvedRedactionTargets): string {
  let result = text
  // Workspace paths first: they are the most specific, and the home directory is
  // usually a shorter prefix of one. Case-insensitive because Windows paths are,
  // and over-matching a path shape only ever generalises more.
  for (const path of targets.paths) {
    for (const variant of pathVariants(path)) {
      result = result.replace(new RegExp(escapeRegExp(variant), 'giu'), WORKSPACE_PLACEHOLDER)
    }
  }
  const home = targets.homeDir.trim()
  if (home.length > 0) {
    for (const variant of pathVariants(home)) {
      result = result.replace(new RegExp(escapeRegExp(variant), 'giu'), USER_HOME_PLACEHOLDER)
    }
  }
  const name = targets.userName.trim()
  if (name.length >= 3 && !GENERIC_NAMES.has(name.toLowerCase())) {
    result = result.replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'giu'), USER_NAME_PLACEHOLDER)
  }
  return scrubCredentials(result)
}

/**
 * Credential stripping to a fixpoint: one pass can expose a secret that a previous
 * replacement shifted into match position, so keep going until the text stops
 * changing. Bounded so a pathological input cannot spin.
 */
function scrubCredentials(text: string): string {
  let current = redactSecrets(text)
  for (let pass = 0; pass < 3; pass += 1) {
    const next = redactSecrets(current)
    if (next === current) return current
    current = next
  }
  return current
}

/** Redact every string inside a JSON-shaped value, keeping its shape. */
export function redactEvalValue(value: EvalJsonValue, targets: ResolvedRedactionTargets): EvalJsonValue {
  if (typeof value === 'string') return generalizeText(value, targets)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value.map((item: EvalJsonValue) => redactEvalValue(item, targets))
  }
  const record = value as { readonly [key: string]: EvalJsonValue }
  const out: { [key: string]: EvalJsonValue } = {}
  for (const key of Object.keys(record)) {
    const member = record[key]
    if (member === undefined) continue
    // A key that names a credential makes its whole value a secret, whatever
    // shape the value has — an opaque key has no prefix for the rules to catch.
    out[generalizeText(key, targets)] = isSensitiveKey(key)
      ? redactUnderSensitiveKey(member, targets)
      : redactEvalValue(member, targets)
  }
  return out
}

/**
 * Blank a value sitting under a credential-named key.
 *
 * Containers keep their shape so callers can still walk them; only the leaves —
 * the actual secret material — are replaced.
 */
function redactUnderSensitiveKey(value: EvalJsonValue, targets: ResolvedRedactionTargets): EvalJsonValue {
  if (typeof value === 'string') return value.length === 0 ? value : REDACTION_PLACEHOLDER
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return REDACTION_PLACEHOLDER
  if (Array.isArray(value)) {
    return value.map((item: EvalJsonValue) => redactUnderSensitiveKey(item, targets))
  }
  const record = value as { readonly [key: string]: EvalJsonValue }
  const out: { [key: string]: EvalJsonValue } = {}
  for (const key of Object.keys(record)) {
    const member = record[key]
    if (member === undefined) continue
    out[generalizeText(key, targets)] = redactUnderSensitiveKey(member, targets)
  }
  return out
}
