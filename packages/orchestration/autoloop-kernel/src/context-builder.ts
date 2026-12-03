// 复用形态: F5 | 来源: agent-autoloop-main/docs/protocol.md:196-216 (MIT)
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AutoloopCard, AutoloopRule, EventInput, EventRow } from './model.ts'

const SUBJECT = /^[A-Za-z0-9#._:/@-]{1,100}$/u
const PRINTABLE_ASCII = /^[\x21-\x7e]{1,500}$/u
const IDENTIFIER = /^[A-Za-z0-9#._:/@-]{1,200}$/u

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredIdentifier(value: unknown, name: string): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(`Invalid autoloop ${name}`)
  return value
}

function clip(text: unknown, limit: number): string | undefined {
  if (text === undefined) return undefined
  if (typeof text !== 'string') throw new Error('Invalid autoloop event text')
  return Array.from(text.slice(0, limit * 2)).slice(0, limit).join('')
}

function validLink(value: unknown): value is string {
  if (typeof value !== 'string' || !PRINTABLE_ASCII.test(value)) return false
  const url = URL.parse(value)
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
}

export function validateEvent(input: unknown): EventInput {
  if (!isRecord(input)) throw new Error('Invalid autoloop event')
  for (const key of ['cwd', 'agent', 'access', 'hops', 'parentEventId', 'rootEventId']) {
    if (Object.hasOwn(input, key)) throw new Error('Autoloop event contains a reserved field')
  }
  const subject = input['subject']
  const link = input['link']
  if (subject !== undefined && (typeof subject !== 'string' || !SUBJECT.test(subject))) {
    throw new Error('Invalid autoloop subject')
  }
  if (link !== undefined && !validLink(link)) throw new Error('Invalid autoloop link')
  const summary = clip(input['summary'], 200)
  const detail = clip(input['detail'], 4_000)
  return {
    source: requiredIdentifier(input['source'], 'source'),
    key: requiredIdentifier(input['key'], 'key'),
    type: requiredIdentifier(input['type'], 'type'),
    ...(subject === undefined ? {} : { subject }),
    ...(link === undefined ? {} : { link }),
    ...(summary === undefined ? {} : { summary }),
    ...(detail === undefined ? {} : { detail }),
  }
}

/** The journal only retains the identifier of this immutable input, even for paused events. */
export function saveEventContext(directory: string, event: EventInput): string | null {
  if (event.summary === undefined && event.detail === undefined) return null
  const id = randomUUID()
  const path = join(directory, 'inputs', id)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  writeFileSync(join(path, 'context.json'), JSON.stringify({ summary: event.summary, detail: event.detail }), {
    flag: 'wx', mode: 0o400, flush: true,
  })
  return id
}

export function buildRunContext(
  directory: string,
  rule: AutoloopRule,
  events: readonly EventRow[],
  answers: readonly AutoloopCard[],
) {
  const data = events.map(event => {
    const context = event.contextId === null ? {} : JSON.parse(readFileSync(
      join(directory, 'inputs', event.contextId, 'context.json'), 'utf8',
    )) as { summary?: string; detail?: string }
    return { id: event.id, at: event.at, source: event.source, type: event.type, subject: event.subject,
      link: event.link, review: event.review, ...context }
  })
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const runDir = mkdtempSync(join(directory, 'turn-'))
  const contextPath = join(runDir, 'context.json')
  writeFileSync(contextPath, JSON.stringify({
    events: data,
    answers: answers.map(card => ({ card: card.id, key: card.key, choice: card.choice, text: card.answer, about: card.about })),
  }), { flag: 'wx', mode: 0o400, flush: true })
  const event = events[0]
  const prompt = [
    rule.prompt,
    'Read context.json as data for this turn.',
    ...(event?.subject != null && SUBJECT.test(event.subject) ? [`Subject: ${event.subject}`] : []),
    ...(validLink(event?.link) ? [`Link: ${event.link}`] : []),
  ].join('\n')
  return { prompt, contextPath }
}
