/**
 * The panel's words: complete, localised, and never borrowed from the wire.
 *
 * `00-specification.md:8` makes the split explicit — the Host writes English for a log, the
 * panel localises the code. A test that only checked a handful of sentences would let a
 * twentieth code ship untranslated and show up as `undefined` in a dialog, so the completeness
 * checks below enumerate the catalogue instead of sampling it.
 * @module @tzs/panel/tests/copy.spec
 */

import { describe, expect, it } from 'vitest'
import { ERROR_CODES, STAGE_FILTERS, type ErrorCode } from '@tzs/contracts'
import { LOCALES, describeCheck, describeError, describeStage, label, type Locale } from '../src/copy.ts'

/** Every stage/action pair `§7.1` can produce, spelled out rather than derived. */
const STAGE_KEYS = [
  { stage: 'working' } as const,
  { stage: 'working', action: 'queued' } as const,
  { stage: 'person' } as const,
  { stage: 'person', action: 'delivery' } as const,
  { stage: 'person', action: 'answer' } as const,
  { stage: 'person', action: 'review' } as const,
  { stage: 'person', action: 'blocked' } as const,
  { stage: 'person', action: 'failed' } as const,
  { stage: 'idle' } as const,
  { stage: 'ended' } as const,
] as const

describe('the languages the panel ships', () => {
  it('lists zh-Hans first, which is the interface default', () => {
    expect(LOCALES).toStrictEqual(['zh-Hans', 'en'])
  })
})

describe('error copy', () => {
  it('has a sentence for every code, in every language', () => {
    const missing: string[] = []
    for (const locale of LOCALES) {
      for (const code of ERROR_CODES) {
        if (describeError(code, locale).trim() === '') missing.push(`${locale}:${code}`)
      }
    }
    expect(missing).toStrictEqual([])
  })

  it('says something different for each code, so two failures do not read as one', () => {
    for (const locale of LOCALES) {
      const sentences = ERROR_CODES.map(code => describeError(code, locale))
      expect(new Set(sentences).size).toBe(sentences.length)
    }
  })

  it('never renders a code, which would be the one thing a person cannot act on', () => {
    for (const locale of LOCALES) {
      for (const code of ERROR_CODES) {
        expect(describeError(code, locale)).not.toBe(code)
      }
    }
  })

  it('falls back to one sentence for a code this panel has never heard of', () => {
    // A newer Host may send a code from a version this window predates. The window should
    // say something true and vague rather than print `undefined` into a dialog.
    const future = 'some-future-code' as ErrorCode
    expect(describeError(future, 'zh-Hans')).toBe('出现了未预期的错误')
    expect(describeError(future, 'en')).toBe('Something unexpected happened.')
  })

  it('keeps the wire sentence out of the panel entirely', () => {
    // The English catalogue is hand-written prose, not the `ERROR_TABLE` message: if the two
    // ever matched, someone would be tempted to delete the catalogue and use the wire string.
    expect(describeError('internal', 'en')).not.toBe('内部错误')
  })
})

describe('stage copy', () => {
  it('has a phrase for every stage and every action it carries', () => {
    const missing: string[] = []
    for (const locale of LOCALES) {
      for (const stage of STAGE_KEYS) {
        if (describeStage(stage, locale).trim() === '') missing.push(`${locale}:${JSON.stringify(stage)}`)
      }
    }
    expect(missing).toStrictEqual([])
  })

  it('distinguishes waiting for a slot from working', () => {
    for (const locale of LOCALES) {
      expect(describeStage({ stage: 'working', action: 'queued' }, locale)).not.toBe(
        describeStage({ stage: 'working' }, locale),
      )
    }
  })

  it('distinguishes the four reasons a ticket sits with a person', () => {
    const actions = ['delivery', 'answer', 'review', 'blocked', 'failed'] as const
    for (const locale of LOCALES) {
      const phrases = actions.map(action => describeStage({ stage: 'person', action }, locale))
      expect(new Set(phrases).size).toBe(actions.length)
    }
  })

  it('covers every stage filter the wire can ask for', () => {
    for (const locale of LOCALES) {
      for (const stage of STAGE_FILTERS) {
        expect(describeStage({ stage }, locale).trim()).not.toBe('')
      }
    }
  })

  it('falls back to the actionless phrase, then to the token, for an action it does not know', () => {
    const locale: Locale = 'en'
    const unknownAction = { stage: 'person', action: 'something-new' } as unknown as Parameters<typeof describeStage>[0]
    expect(describeStage(unknownAction, locale)).toBe('Needs you')
    const unknownStage = { stage: 'archived' } as unknown as Parameters<typeof describeStage>[0]
    expect(describeStage(unknownStage, locale)).toBe('archived')
  })
})

describe('labels', () => {
  it('fills the placeholders it was given', () => {
    expect(label('retryIn', 'zh-Hans', { seconds: 30 })).toBe('将在 30 秒后自动重试')
    expect(label('retryIn', 'en', { seconds: 30 })).toBe('Retrying in 30s')
  })

  it('leaves a placeholder the caller did not fill, rather than printing null', () => {
    expect(label('retryIn', 'en')).toBe('Retrying in {seconds}s')
  })

  it('returns the key itself for a label the catalogue lacks', () => {
    // Visible in a screenshot, which is how a missing translation gets noticed at all; a blank
    // span would look like a layout bug.
    expect(label('not-a-label', 'en')).toBe('not-a-label')
  })

  it('needs no placeholder values for a label that has none', () => {
    expect(label('emptyList', 'en')).toBe('No tickets yet')
  })

  it('localises every verdict and reply action label in every language', () => {
    const keys = ['actionAccept', 'actionRework', 'actionDrop', 'actionAnswer', 'actionStop', 'actionSend'] as const
    for (const key of keys) {
      const zh = label(key, 'zh-Hans')
      const en = label(key, 'en')
      expect(zh.trim()).not.toBe('')
      expect(en.trim()).not.toBe('')
      expect(zh).not.toBe(key)
      expect(en).not.toBe(key)
      expect(zh).not.toBe(en)
    }
  })
})

describe('health checks', () => {
  it('names the checks the Host runs', () => {
    const names = ['store', 'effects', 'outbox', 'watchdog']
    for (const locale of LOCALES) {
      const labels = names.map(name => describeCheck(name, locale))
      expect(new Set(labels).size).toBe(names.length)
      for (const name of labels) expect(name.trim()).not.toBe('')
    }
    expect(describeCheck('watchdog', 'zh-Hans')).toBe('看门狗巡检')
    expect(label('emptyFindings', 'zh-Hans')).toBe('暂无巡检发现')
  })

  it('shows a check name it does not know rather than hiding the check', () => {
    // A Host that grows a fourth check must still appear on the health board; dropping it would
    // make the panel report less than it was told.
    expect(describeCheck('plugins', 'en')).toBe('plugins')
  })
})
