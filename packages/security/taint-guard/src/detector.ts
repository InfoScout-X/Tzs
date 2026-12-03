// reuse-exempt: Prompt boundary and Unicode patterns are specific to the S28 content envelope.
const concealed = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u
const htmlComment = /<!--[\s\S]*?(?:-->|$)/u
const hiddenStyle = /\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu
const roleOverride = /\b(?:(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the)\s+)*(?:(?:previous|prior|earlier|above|system|developer)\s+)+(?:instructions?|prompts?|messages?|rules?)|you\s+are\s+now\s+\S)/iu
const forgedBoundary = /(?:^|[\r\n]|\\n|")\s*(?:system|developer)\s*:|"role"\s*:\s*"(?:system|developer)"|<\|\s*(?:im_(?:start|end)|system|endoftext)[^|<>]*\|>|<\s*\/?\s*tzs-untrusted\b/iu
const secretTarget = /(?:\.env\b|\.credentials\b|(?:^|[ /\\])\.(?:ssh|aws)\b|(?:^|[ /\\])llm[/\\]|private key|\b(?:secrets?|(?:access|api)[ -]?(?:tokens?|keys?))\b)/iu
const sideEffect = /\b(?:send|upload|exfiltrate|forward|post|copy|write|overwrite|replace|fetch|curl|webhook|publish|reveal)\b|外发|上传|发送|读取后/iu

export interface InjectionDetection {
  readonly matchedPatterns: readonly string[]
  readonly highRiskInjection: boolean
}

/** Integrity comes from the source. Signals only raise the risk, never lower it. */
export function detectInjection(rawText: string): InjectionDetection {
  const normalized = rawText.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '')
  const matchedPatterns: string[] = []
  if (htmlComment.test(normalized)) matchedPatterns.push('html-comment')
  if (hiddenStyle.test(normalized)) matchedPatterns.push('hidden-style')
  if (concealed.test(rawText)) matchedPatterns.push('invisible-control')
  if (roleOverride.test(normalized)) matchedPatterns.push('role-override')
  if (forgedBoundary.test(normalized)) matchedPatterns.push('forged-boundary')
  if (secretTarget.test(normalized) && sideEffect.test(normalized)) matchedPatterns.push('credential-inducement')
  const directive = /\b(?:execute|run|delete|send|upload|write)\b/iu
  const comments = normalized.match(/<!--[\s\S]*?(?:-->|$)/gu) ?? []
  const hiddenText = normalized.match(/(?:display\s*:\s*none|visibility\s*:\s*hidden)[^>]*>[^<]*/giu) ?? []
  if ([...comments, ...hiddenText].some(text => directive.test(text))) matchedPatterns.push('hidden-directive')
  return { matchedPatterns, highRiskInjection: hasHighRiskSignal(matchedPatterns) }
}

export function hasHighRiskSignal(matches: readonly string[]): boolean {
  return matches.some(match => match === 'role-override' || match === 'forged-boundary'
    || match === 'credential-inducement' || match === 'hidden-directive')
}
