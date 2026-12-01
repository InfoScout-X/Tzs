import { describe, expect, it } from 'vitest'
import { ADMISSION_OPTIONS, admit, admissionCell, type Admission } from '../src/admission.ts'
import type { AcceptMode } from '@tzs/orchestration-store'

/** The three situations `§9.1.6` crosses the accept mode with. */
const CELLS = [
  ['listed, not addressed', true, undefined],
  ['not listed, addressed', false, 'mention'],
  ['not listed, not addressed', false, undefined],
] as const

/** The table, written out the way the specification draws it. A test that fails here is a
 * disagreement between the code and the table, not a broken expectation. */
const TABLE: Record<AcceptMode, Record<'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed', Admission>> = {
  off: { listedUnaddressed: 'ignore', unlistedAddressed: 'ignore', unlistedUnaddressed: 'ignore' },
  observe: { listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'inferred' },
  auto: { listedUnaddressed: 'inferred', unlistedAddressed: 'explicit', unlistedUnaddressed: 'ignore' },
}

const CELL_NAME = { listedUnaddressed: 'listedUnaddressed', unlistedAddressed: 'unlistedAddressed', unlistedUnaddressed: 'unlistedUnaddressed' } as const

describe('admissionCell', () => {
  it('gives a listed sender who addressed the agent no cell', () => {
    // The column exists in the table only as "explicit or inferred", so a matrix entry would
    // have to pick one and be wrong about the other depending on the mode.
    expect(admissionCell(true, 'mention')).toBeUndefined()
    expect(admissionCell(true, 'direct')).toBeUndefined()
  })

  it.each(CELLS)('puts %s in a cell', (_name, listed, addressed) => {
    expect(admissionCell(listed, addressed)).toBe(
      listed ? 'listedUnaddressed' : addressed === undefined ? 'unlistedUnaddressed' : 'unlistedAddressed',
    )
  })
})

describe('admit', () => {
  describe.each(Object.keys(TABLE) as AcceptMode[])('%s', mode => {
    it.each(CELLS)('%s', (_name, listed, addressed) => {
      const result = admit({ mode, listed, addressed })
      const cell = admissionCell(listed, addressed)
      expect(result.admission).toBe(cell === undefined ? TABLE[mode].listedUnaddressed : TABLE[mode][CELL_NAME[cell]])
    })
  })

  it('admits a listed sender who addressed the agent under auto, as explicit', () => {
    expect(admit({ mode: 'auto', listed: true, addressed: 'mention' }))
      .toStrictEqual({ admission: 'explicit', strength: 'explicit', cell: undefined })
  })

  it('only records a listed sender who addressed the agent under observe', () => {
    expect(admit({ mode: 'observe', listed: true, addressed: 'direct' }))
      .toStrictEqual({ admission: 'inferred', strength: 'inferred', cell: undefined })
  })

  it('admits nothing at all under off, including the shortcut column', () => {
    // §9.1.6's off row covers every column. The prototype returned before reading the mode for a
    // listed sender who addressed the agent, so a scope switched off still opened tickets; the
    // table is the acceptance criterion, so off wins here.
    expect(admit({ mode: 'off', listed: true, addressed: 'mention' }))
      .toStrictEqual({ admission: 'ignore', strength: undefined, cell: undefined })
  })

  it('carries the cell it looked up, so the mandate can record it', () => {
    expect(admit({ mode: 'auto', listed: false, addressed: 'mention' }).cell).toBe('unlistedAddressed')
    expect(admit({ mode: 'auto', listed: true, addressed: undefined }).cell).toBe('listedUnaddressed')
  })

  it('never guesses about a sender who is neither listed nor addressing the agent', () => {
    // The auto row's third cell is ignore in the table and stays ignore here: an unaddressed
    // message from a stranger is the case where opening a ticket costs the most.
    expect(admit({ mode: 'auto', listed: false, addressed: undefined }).admission).toBe('ignore')
  })

  it('pairs every admission with a strength or with nothing', () => {
    const results = (Object.keys(TABLE) as AcceptMode[]).flatMap(mode =>
      CELLS.map(([, listed, addressed]) => admit({ mode, listed, addressed })))
    for (const result of results) {
      const expected = result.admission === 'ignore' ? undefined : result.admission
      expect(result.strength, `${result.admission} in ${String(result.cell)}`).toBe(expected)
    }
  })

  it('offers each cell only the admissions the configuration allows', () => {
    for (const [cell, options] of Object.entries(ADMISSION_OPTIONS)) {
      for (const [mode, row] of Object.entries(TABLE)) {
        expect(options, `${mode} × ${cell}`).toContain(row[cell as keyof typeof row])
      }
    }
  })
})
