import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isPermissive, parseVendoredRows, render } from './gen-third-party-notices.ts'

const ROOT = resolve(import.meta.dirname, '..')

describe('third-party notices', () => {
  it('commits exactly what the generator renders', () => {
    const committed = readFileSync(resolve(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8')
    expect(committed).toBe(render())
  })

  it('discloses every vendored directory with its upstream identity', () => {
    const rows = parseVendoredRows(readFileSync(resolve(ROOT, 'vendor', 'README.md'), 'utf8'))
    expect(rows.map(row => row.npmName)).toContain('@tzs/cordis')
    for (const row of rows) expect(row.upstream).toMatch(/^https:\/\//u)
  })

  it('parses the manifest table from a CRLF checkout', () => {
    const lf = readFileSync(resolve(ROOT, 'vendor', 'README.md'), 'utf8')
    const crlf = lf.replace(/\n/gu, '\r\n')
    expect(parseVendoredRows(crlf)).toEqual(parseVendoredRows(lf))
  })

  it('reads a license choice as permissive and a copyleft term as not', () => {
    expect(isPermissive('MIT')).toBe(true)
    expect(isPermissive('MIT / Apache-2.0')).toBe(true)
    expect(isPermissive('(MIT OR GPL-3.0)')).toBe(true)
    expect(isPermissive('GPL-3.0')).toBe(false)
    expect(isPermissive('MIT AND GPL-3.0')).toBe(false)
    expect(isPermissive('Apache-2.0 WITH LLVM-exception')).toBe(false)
    expect(isPermissive('SEE LICENSE IN LICENSE.md')).toBe(false)
  })
})
