// 复用形态: F4 | 来源: Execution-Engineering/software-agent-sdk-main/clients/typescript/src/security/security-analyzer.ts:35-75 (MIT)
// sync-upstream: no
import { V03_ERROR_CODES, type TaintLabel, type TaintOrigin, type TaintPolicyDecision } from '@tzs/contracts'
import { containsSecrets } from '@tzs/outbound-guard'

import { hasHighRiskSignal } from './detector.ts'

export interface TaintAction {
  readonly tool: string
  readonly input: unknown
}

export interface TaintPolicyContext {
  readonly labels: readonly TaintLabel[]
  readonly workspaceRoot?: string
  /** The host can reject a path despite lexical containment, for example a symlink. */
  readonly workspacePathVerified?: boolean
  readonly consumeApproval?: (actionFingerprint: string) => boolean
}

const localRead = new Set(['read', 'readfile', 'glob', 'grep', 'list', 'ls', 'listdirectory', 'searchfiles', 'searchtext'])
const directoryRead = new Set(['glob', 'list', 'ls', 'listdirectory'])
const bulkRead = new Set([...directoryRead, 'grep', 'searchfiles', 'searchtext'])
const localWrite = new Set(['write', 'writefile', 'edit', 'multiedit', 'notebookedit'])
const shellTool = /^(?:bash|shell|powershell|pwsh|exec|execfile|spawn|terminal|repl|runcommand|executecommand|subprocess|processrun|processspawn|cmd)$/u
const desktopTool = /(?:desktop|computer|window)(?:cua|use|control|click|action)|^(?:desktop|computer|cua)$/u
const writeTool = /^(?:edit|write|writefile|applypatch|multiedit|deletefile|movefile|renamefile|replace|notebookedit)$/u
const outboundTool = /^(?:mcp|mcp__|mcp[/.:-])|browser|webfetch|websearch|fetch|http|request|webhook|feishu|lark|github|email|sendmail|slack|publish|prcomment/u

// Adapted from the upstream sensitive-path and high-risk shell tables.
const credentialPath = /(?:^|[/"'\s:{},\[])(?:\.(?:ssh|aws|gnupg|tzs)(?=[/\s"'*?,}\]]|$)|llm(?=[/\s"'*?,}\]]|$)|\.env(?:\.[\w.-]+)?\b|\.?credentials(?:\.[\w.-]+)?\b|[^/\s"']+\.(?:pem|key|pfx|p12)\b|secrets?\.(?:json|ya?ml|txt)\b|etc\/(?:passwd|shadow|sudoers)\b)/iu
const destructive = /(?:\brm\s+(?:-[\w]+\s+)*-[\w]*[rf][\w]*\s|\bremove-item\b[\s\S]*?-recurse\b|\bgit\s+reset\s+--hard\b|\b(?:drop|truncate)\s+(?:database|table)\b|\b(?:mkfs|diskpart)\b|\bdd\s+.*\bof=)/iu
const shellNetwork = /\b(?:curl|wget|invoke-(?:webrequest|restmethod)|irm|iwr|scp|rsync|ssh|nc|netcat|fetch|webhook|sendmail)\b|\b(?:git\s+push|gh\s+(?:pr|issue|api)|npm\s+publish)\b|https?:\/\//iu
const localShellOutput = /^(?:git\s+status(?:\s+(?:--short|--porcelain|-sb))?|(?:pnpm\s+(?:run\s+)?|npm\s+run\s+)?vitest(?:\s+run)?|node\s+node_modules[/\\]vitest[/\\]vitest\.mjs(?:\s+run)?)\s*$/iu

export function toolKey(name: string): string {
  return name.toLowerCase().replace(/[-_.:/ ]/gu, '')
}

/** Model text never supplies workspace provenance. */
export function workspaceToolPath({ tool, input }: TaintAction): string | undefined {
  const key = toolKey(tool)
  if ((!localRead.has(key) && !localWrite.has(key)) || typeof input !== 'object' || input === null) return undefined
  const args = input as Record<string, unknown>
  const paths = ['file_path', 'filePath', 'path', 'directory', 'cwd'].flatMap(field =>
    Object.hasOwn(args, field) ? [args[field]] : [])
  if (paths.length === 0) return directoryRead.has(key) ? '.' : undefined
  if (paths.length !== 1 || typeof paths[0] !== 'string') return undefined
  return paths[0]
}

/** Convert a contained path to workspace-relative form, independent of the caller's OS. */
export function workspaceRelativePath(path: string, workspaceRoot: string): string | undefined {
  if (!/^(?:[/\\]|[a-z]:[/\\])/iu.test(workspaceRoot)) return undefined
  const normalized = path.replace(/\\/gu, '/')
  const root = workspaceRoot.replace(/\\/gu, '/').replace(/\/+$/u, '')
  const windows = /^[a-z]:/iu.test(root) || root.startsWith('//')
  const absolute = /^(?:\/|[a-z]:)/iu.test(normalized)
  const fold = (value: string): string => windows ? value.toLowerCase() : value
  let relative = normalized
  if (absolute) {
    if (fold(normalized) === fold(root)) relative = ''
    else if (fold(normalized).startsWith(fold(root) + '/')) relative = normalized.slice(root.length + 1)
    else return undefined
  }
  const parts = relative.split('/').filter(part => part !== '' && part !== '.')
  if (path === '' || /[\u0000-\u001F:]/u.test(relative) || parts.some(part =>
    part === '..' || (windows && /[. ]$/u.test(part)))) return undefined
  return parts.join('/') || '.'
}

export function isLocalReadTool(tool: string): boolean {
  return localRead.has(toolKey(tool))
}

export function toolOutputSource(action: TaintAction, verifiedWorkspacePath: boolean): {
  readonly origin: TaintOrigin
  readonly workspaceFile?: boolean
} {
  const name = action.tool.toLowerCase()
  if (/feishu|lark/u.test(name)) return { origin: 'feishu' }
  if (/github/u.test(name)) return { origin: 'github' }
  if (/browser|webfetch|websearch|^(?:fetch|http|httprequest)$/u.test(name)) return { origin: 'web' }
  if (name.startsWith('mcp')) return { origin: 'mcp' }
  if (isLocalReadTool(name) || localWrite.has(toolKey(name))) return verifiedWorkspacePath
    ? { origin: 'tool-output', workspaceFile: true }
    : { origin: 'external-file' }
  if (shellTool.test(toolKey(name)) && typeof action.input === 'object' && action.input !== null
    && 'command' in action.input && typeof action.input.command === 'string') {
    if (shellNetwork.test(action.input.command)) return { origin: 'web' }
    if (localShellOutput.test(action.input.command)) return { origin: 'tool-output', workspaceFile: true }
  }
  return { origin: 'tool-output' }
}

function argumentsText(input: unknown): string {
  const visited = new Set<object>()
  const values: string[] = []
  const pending = [input]
  while (pending.length > 0) {
    const value = pending.pop()
    if (typeof value === 'string') values.push(value)
    else if (typeof value === 'object' && value !== null && !visited.has(value)) {
      visited.add(value)
      for (const [key, item] of Object.entries(value)) {
        if (typeof item === 'string' || typeof item === 'number') values.push(key + ': ' + String(item))
        pending.push(item)
      }
    }
  }
  return values.join('\n')
}

/** Tool inputs at this boundary are JSON. Key order is irrelevant to approval. */
export function fingerprintAction(action: TaintAction): string {
  return JSON.stringify([action.tool, action.input], (_key, value: unknown) =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : Number(left > right)))
      : value)
}

export function evaluateTaintPolicy(action: TaintAction, ctx: TaintPolicyContext): TaintPolicyDecision {
  const active = ctx.labels.filter(label => label.trustLevel === 'untrusted-external')
  if (active.length === 0) return { decision: 'allow' }

  const key = toolKey(action.tool)
  const path = isLocalReadTool(key) ? workspaceToolPath(action) : undefined
  const text = argumentsText(action.input)
  const isShell = shellTool.test(key)
  const sensitive = credentialPath.test(text.replace(/\\/gu, '/'))
    || (path !== undefined && credentialPath.test(path.replace(/\\/gu, '/')))
  const looksDestructive = (path === undefined && destructive.test(text))
    || /^(?:deletefile|removefile|deletedatabase|dropdatabase)$/u.test(key)
  const isOutbound = outboundTool.test(action.tool.toLowerCase())
    || ((isShell || !isLocalReadTool(key)) && shellNetwork.test(text))
  const labelIds = active.map(label => label.id)

  const dangerousInjection = active.some(label => hasHighRiskSignal(label.matchedPatterns))
  const maySend = isOutbound || isShell || (path === undefined && !writeTool.test(key))
  if ((sensitive && bulkRead.has(key))
    || (maySend && containsSecrets(text))
    || (dangerousInjection && (looksDestructive || (sensitive
      && (isLocalReadTool(key) || isShell || isOutbound || writeTool.test(key)))))) {
    return { decision: 'deny', code: V03_ERROR_CODES.E26, labelIds }
  }

  if (!sensitive && !desktopTool.test(key) && path !== undefined && ctx.workspaceRoot !== undefined
    && ctx.workspacePathVerified !== false && workspaceRelativePath(path, ctx.workspaceRoot) !== undefined) {
    return { decision: 'allow' }
  }
  if (ctx.consumeApproval !== undefined && ctx.consumeApproval(fingerprintAction(action))) return { decision: 'allow' }
  return { decision: 'require-approval', labelIds }
}
