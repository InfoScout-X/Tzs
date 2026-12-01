/**
 * 4-gate streaming DSML-in-text recovery buffer (`DsmlStreamBuffer`).
 *
 * Recovers leaked full-width (`<｜DSML｜...>`) and ASCII (`<||DSML||...>` /
 * `<|DSML|...>`) tool-call markup from streamed assistant text while strictly
 * enforcing four safety gates:
 * 1. Closing tag required before committing any tool call.
 * 2. Tool name must match a declared tool (with optional unambiguous 1-edit-distance repair).
 * 3. Disabled (zero-overhead passthrough) when no tools are declared.
 * 4. Any parse ambiguity rolls back verbatim to plain text without data loss.
 * @module @tzs/llm/dsml
 */

/** Event emitted by {@link DsmlStreamBuffer.push} and {@link DsmlStreamBuffer.flush}. */
export type DsmlEmitEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }

/** Options for constructing a {@link DsmlStreamBuffer}. */
export interface DsmlStreamBufferOptions {
  /** Declared tool names accepted by Gate 2; empty array disables recovery (Gate 3). */
  readonly declaredTools: readonly string[]
  /** Allow unambiguous 1-edit-distance Levenshtein repair on tool names (default `true`). */
  readonly allowEditDistanceRepair?: boolean
  /** Maximum buffered characters per unclosed DSML block before verbatim rollback (default 262144). */
  readonly maxBufferChars?: number
  /** Optional deterministic ID generator for recovered tool calls. */
  readonly idFactory?: (index: number) => string
}

type DelimiterStyle = 'fullwidth' | 'double-pipe' | 'single-pipe'

interface OpenBlockState {
  readonly delimiter: DelimiterStyle
  readonly wrapperTag: 'function_calls' | 'invoke'
  raw: string
}

const DEFAULT_MAX_BUFFER_CHARS = 256 * 1024

const FULLWIDTH_PREFIX = '<\uFF5CDSML\uFF5C'
const DOUBLE_PIPE_PREFIX = '<||DSML||'
const SINGLE_PIPE_PREFIX = '<|DSML|'

const CANDIDATE_OPENERS: readonly { readonly prefix: string; readonly style: DelimiterStyle }[] = [
  { prefix: FULLWIDTH_PREFIX, style: 'fullwidth' },
  { prefix: DOUBLE_PIPE_PREFIX, style: 'double-pipe' },
  { prefix: SINGLE_PIPE_PREFIX, style: 'single-pipe' },
]

function delimiterToken(style: DelimiterStyle): string {
  switch (style) {
    case 'fullwidth':
      return '\uFF5C'
    case 'double-pipe':
      return '||'
    case 'single-pipe':
      return '|'
  }
}

function closingTagFor(style: DelimiterStyle, wrapperTag: 'function_calls' | 'invoke'): string {
  const delim = delimiterToken(style)
  return `</${delim}DSML${delim}${wrapperTag}>`
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  const lenA = a.length
  const lenB = b.length
  if (Math.abs(lenA - lenB) > 1) return 2
  const prev = new Array<number>(lenB + 1)
  const curr = new Array<number>(lenB + 1)
  for (let j = 0; j <= lenB; j += 1) prev[j] = j
  for (let i = 1; i <= lenA; i += 1) {
    curr[0] = i
    const charA = a.charCodeAt(i - 1)
    for (let j = 1; j <= lenB; j += 1) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1
      const del = (prev[j] ?? 0) + 1
      const ins = (curr[j - 1] ?? 0) + 1
      const sub = (prev[j - 1] ?? 0) + cost
      curr[j] = Math.min(del, ins, sub)
    }
    for (let j = 0; j <= lenB; j += 1) prev[j] = curr[j] ?? 0
  }
  return prev[lenB] ?? 2
}

function resolveDeclaredToolName(
  rawName: string,
  declaredSet: ReadonlySet<string>,
  declaredList: readonly string[],
  allowRepair: boolean,
): string | undefined {
  if (declaredSet.has(rawName)) {
    return rawName
  }
  if (!allowRepair || rawName.length < 3) {
    return undefined
  }
  const matches: string[] = []
  for (const candidate of declaredList) {
    if (levenshteinDistance(rawName, candidate) === 1) {
      matches.push(candidate)
    }
  }
  // Ambiguous distance-1 repair fails Gate 2/4 and rolls back to text.
  return matches.length === 1 ? matches[0] : undefined
}

function findTrailingOpenerPrefixLength(text: string): number {
  const maxPrefixLen = Math.max(...CANDIDATE_OPENERS.map(c => c.prefix.length)) + 'function_calls>'.length
  const startScan = Math.max(0, text.length - maxPrefixLen)
  for (let i = startScan; i < text.length; i += 1) {
    if (text[i] !== '<') continue
    const tail = text.slice(i)
    for (const candidate of CANDIDATE_OPENERS) {
      const fullTargets = [
        `${candidate.prefix}function_calls>`,
        `${candidate.prefix}invoke `,
        `${candidate.prefix}invoke>`,
      ]
      for (const target of fullTargets) {
        if (target.startsWith(tail)) {
          return tail.length
        }
      }
    }
  }
  return 0
}

interface OpenerMatch {
  readonly index: number
  readonly style: DelimiterStyle
  readonly wrapperTag: 'function_calls' | 'invoke'
}

function findFirstOpener(text: string): OpenerMatch | undefined {
  let best: OpenerMatch | undefined
  for (const candidate of CANDIDATE_OPENERS) {
    const fcMarker = `${candidate.prefix}function_calls>`
    const fcIdx = text.indexOf(fcMarker)
    if (fcIdx !== -1 && (best === undefined || fcIdx < best.index)) {
      best = { index: fcIdx, style: candidate.style, wrapperTag: 'function_calls' }
    }
    const invSpaceIdx = text.indexOf(`${candidate.prefix}invoke `)
    if (invSpaceIdx !== -1 && (best === undefined || invSpaceIdx < best.index)) {
      best = { index: invSpaceIdx, style: candidate.style, wrapperTag: 'invoke' }
    }
    const invCloseIdx = text.indexOf(`${candidate.prefix}invoke>`)
    if (invCloseIdx !== -1 && (best === undefined || invCloseIdx < best.index)) {
      best = { index: invCloseIdx, style: candidate.style, wrapperTag: 'invoke' }
    }
  }
  return best
}

interface ParsedInvoke {
  readonly name: string
  readonly argumentsJson: string
}

function parseAttributes(attrText: string): Readonly<Record<string, string>> | undefined {
  const attrs: Record<string, string> = {}
  const trimmed = attrText.trim()
  if (trimmed === '') {
    return attrs
  }
  const attrRegex = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*"([^"]*)"/g
  let lastIndex = 0
  for (const match of trimmed.matchAll(attrRegex)) {
    const idx = match.index
    const between = trimmed.slice(lastIndex, idx)
    if (between.trim() !== '') {
      return undefined
    }
    const key = match[1]
    const value = match[2]
    if (key === undefined || value === undefined) {
      return undefined
    }
    if (Object.hasOwn(attrs, key)) {
      return undefined
    }
    attrs[key] = value
    lastIndex = idx + match[0].length
  }
  if (trimmed.slice(lastIndex).trim() !== '') {
    return undefined
  }
  return attrs
}

function parseParameters(
  body: string,
  delimEscaped: string,
): Readonly<Record<string, unknown>> | undefined {
  const params: Record<string, unknown> = {}
  const paramRegex = new RegExp(
    `<${delimEscaped}DSML${delimEscaped}parameter([^>]*)>([\\s\\S]*?)</${delimEscaped}DSML${delimEscaped}parameter>`,
    'g',
  )

  let lastIndex = 0
  for (const match of body.matchAll(paramRegex)) {
    const idx = match.index
    const between = body.slice(lastIndex, idx)
    if (between.trim() !== '') {
      return undefined
    }
    const rawAttrs = match[1]
    const rawVal = match[2]
    if (rawAttrs === undefined || rawVal === undefined) {
      return undefined
    }
    const attrs = parseAttributes(rawAttrs)
    if (attrs === undefined) {
      return undefined
    }
    const paramName = attrs.name
    if (paramName === undefined || paramName === '') {
      return undefined
    }
    // Nested DSML markup inside parameter value indicates parse ambiguity (Gate 4).
    if (rawVal.includes(`DSML${delimiterTokenFromEscaped(delimEscaped)}`)) {
      return undefined
    }

    const stringAttr = attrs.string
    let parsedValue: unknown
    if (stringAttr === 'true') {
      parsedValue = rawVal
    } else if (stringAttr === 'false') {
      try {
        parsedValue = JSON.parse(rawVal.trim())
      } catch {
        return undefined
      }
    } else if (stringAttr === undefined) {
      const trimmedVal = rawVal.trim()
      if (
        trimmedVal === 'true'
        || trimmedVal === 'false'
        || trimmedVal === 'null'
        || /^-?\d+(?:\.\d+)?$/.test(trimmedVal)
        || (trimmedVal.startsWith('{') && trimmedVal.endsWith('}'))
        || (trimmedVal.startsWith('[') && trimmedVal.endsWith(']'))
      ) {
        try {
          parsedValue = JSON.parse(trimmedVal)
        } catch {
          parsedValue = rawVal
        }
      } else {
        parsedValue = rawVal
      }
    } else {
      return undefined
    }

    params[paramName] = parsedValue
    lastIndex = idx + match[0].length
  }

  if (body.slice(lastIndex).trim() !== '') {
    return undefined
  }
  return params
}

function delimiterTokenFromEscaped(delimEscaped: string): string {
  if (delimEscaped === '\\|\\|') return '||'
  if (delimEscaped === '\\|') return '|'
  return '\uFF5C'
}

function parseDsmlBlock(
  raw: string,
  style: DelimiterStyle,
  wrapperTag: 'function_calls' | 'invoke',
  declaredSet: ReadonlySet<string>,
  declaredList: readonly string[],
  allowRepair: boolean,
): readonly ParsedInvoke[] | undefined {
  const delim = delimiterToken(style)
  const delimEscaped = escapeRegex(delim)

  let innerBody: string
  if (wrapperTag === 'function_calls') {
    const openTag = `<${delim}DSML${delim}function_calls>`
    const closeTag = `</${delim}DSML${delim}function_calls>`
    if (!raw.startsWith(openTag) || !raw.endsWith(closeTag)) {
      return undefined
    }
    innerBody = raw.slice(openTag.length, raw.length - closeTag.length)
  } else {
    innerBody = raw
  }

  const invokeRegex = new RegExp(
    `<${delimEscaped}DSML${delimEscaped}invoke([^>]*)>([\\s\\S]*?)</${delimEscaped}DSML${delimEscaped}invoke>`,
    'g',
  )

  const invokes: ParsedInvoke[] = []
  let lastIndex = 0
  for (const match of innerBody.matchAll(invokeRegex)) {
    const idx = match.index
    const between = innerBody.slice(lastIndex, idx)
    if (between.trim() !== '') {
      return undefined
    }
    const rawAttrs = match[1]
    const body = match[2]
    if (rawAttrs === undefined || body === undefined) {
      return undefined
    }
    const attrs = parseAttributes(rawAttrs)
    if (attrs === undefined) {
      return undefined
    }
    const rawName = attrs.name
    if (rawName === undefined || rawName === '') {
      return undefined
    }
    const resolvedName = resolveDeclaredToolName(rawName, declaredSet, declaredList, allowRepair)
    if (resolvedName === undefined) {
      return undefined
    }
    const params = parseParameters(body, delimEscaped)
    if (params === undefined) {
      return undefined
    }
    invokes.push({
      name: resolvedName,
      argumentsJson: JSON.stringify(params),
    })
    lastIndex = idx + match[0].length
  }

  if (innerBody.slice(lastIndex).trim() !== '' || invokes.length === 0) {
    return undefined
  }
  return invokes
}

/**
 * Streaming 4-gate DSML-in-text recovery buffer.
 * Feed incremental assistant text chunks via {@link push} and finalize via {@link flush}.
 */
export class DsmlStreamBuffer {
  private readonly declaredList: readonly string[]
  private readonly declaredSet: ReadonlySet<string>
  private readonly allowEditDistanceRepair: boolean
  private readonly maxBufferChars: number
  private readonly idFactory: (index: number) => string

  private pendingPrefix = ''
  private openBlock: OpenBlockState | undefined
  private _deliveredCount = 0
  private _residueSeen = false

  /**
   * Create a new streaming DSML recovery buffer.
   * @param options - Declared tool list and recovery gate options.
   */
  constructor(options: DsmlStreamBufferOptions) {
    this.declaredList = [...new Set(options.declaredTools)]
    this.declaredSet = new Set(this.declaredList)
    this.allowEditDistanceRepair = options.allowEditDistanceRepair ?? true
    this.maxBufferChars = options.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS
    this.idFactory = options.idFactory ?? ((index: number) => `dsml_call_${String(index)}`)
  }

  /** Whether at least one valid tool call was recovered and delivered. */
  get delivered(): boolean {
    return this._deliveredCount > 0
  }

  /** Total count of valid tool calls recovered and delivered. */
  get deliveredCount(): number {
    return this._deliveredCount
  }

  /**
   * Whether any DSML opening marker was observed in the stream (even if it
   * rolled back or produced no tool calls), enabling callers to detect
   * empty-DSML-only turns for retry.
   */
  get residueSeen(): boolean {
    return this._residueSeen
  }

  /**
   * Ingest one streamed assistant text delta and emit validated text or
   * recovered tool-call events.
   *
   * @param chunk - Next text delta from the upstream stream.
   * @returns Ordered events ready to emit downstream.
   */
  push(chunk: string): readonly DsmlEmitEvent[] {
    if (chunk === '') {
      return []
    }

    // Gate 3: disabled when no tools are declared.
    if (this.declaredList.length === 0) {
      return [{ type: 'text', text: chunk }]
    }

    const events: DsmlEmitEvent[] = []
    let remaining = this.pendingPrefix + chunk
    this.pendingPrefix = ''

    while (remaining.length > 0) {
      if (this.openBlock !== undefined) {
        this.openBlock.raw += remaining
        remaining = ''

        const closeTag = closingTagFor(this.openBlock.delimiter, this.openBlock.wrapperTag)
        const closeIdx = this.openBlock.raw.indexOf(closeTag)
        if (closeIdx !== -1) {
          const endPos = closeIdx + closeTag.length
          const completeRaw = this.openBlock.raw.slice(0, endPos)
          const trailing = this.openBlock.raw.slice(endPos)
          const { delimiter, wrapperTag } = this.openBlock
          this.openBlock = undefined

          const parsed = parseDsmlBlock(
            completeRaw,
            delimiter,
            wrapperTag,
            this.declaredSet,
            this.declaredList,
            this.allowEditDistanceRepair,
          )
          if (parsed !== undefined) {
            for (const call of parsed) {
              this._deliveredCount += 1
              events.push({
                type: 'tool-call',
                id: this.idFactory(this._deliveredCount),
                name: call.name,
                arguments: call.argumentsJson,
              })
            }
          } else {
            // Gate 2 or Gate 4 failed: roll back verbatim to text.
            events.push({ type: 'text', text: completeRaw })
          }

          remaining = trailing
          continue
        }

        if (this.openBlock.raw.length > this.maxBufferChars) {
          // Guardrail against unbounded unclosed blocks: roll back verbatim.
          events.push({ type: 'text', text: this.openBlock.raw })
          this.openBlock = undefined
        }
        break
      }

      const opener = findFirstOpener(remaining)
      if (opener !== undefined) {
        if (opener.index > 0) {
          events.push({ type: 'text', text: remaining.slice(0, opener.index) })
        }
        this._residueSeen = true
        this.openBlock = {
          delimiter: opener.style,
          wrapperTag: opener.wrapperTag,
          raw: '',
        }
        remaining = remaining.slice(opener.index)
        continue
      }

      const holdLen = findTrailingOpenerPrefixLength(remaining)
      if (holdLen > 0) {
        const emitPart = remaining.slice(0, remaining.length - holdLen)
        if (emitPart.length > 0) {
          events.push({ type: 'text', text: emitPart })
        }
        this.pendingPrefix = remaining.slice(remaining.length - holdLen)
      } else {
        events.push({ type: 'text', text: remaining })
      }
      remaining = ''
    }

    return events
  }

  /**
   * Flush any buffered trailing prefix or unclosed DSML block at end-of-stream.
   * Enforces Gate 1: unclosed DSML blocks are rolled back verbatim as text.
   *
   * @returns Remaining verbatim text events, if any.
   */
  flush(): readonly DsmlEmitEvent[] {
    const events: DsmlEmitEvent[] = []
    if (this.openBlock !== undefined) {
      if (this.openBlock.raw.length > 0) {
        events.push({ type: 'text', text: this.openBlock.raw })
      }
      this.openBlock = undefined
    }
    if (this.pendingPrefix.length > 0) {
      events.push({ type: 'text', text: this.pendingPrefix })
      this.pendingPrefix = ''
    }
    return events
  }
}
