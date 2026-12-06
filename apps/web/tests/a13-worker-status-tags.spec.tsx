// reuse-exempt: A13 render test for §9.4 worker limits and §11.6 scan heartbeat tags.
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { WorkerStatusTags, type WorkbenchState } from '../src/plugins/superagent-seat.tsx'

const state: WorkbenchState = {
  queueDepth: 3,
  effects: { pending: 0, running: 0, failed: 0 },
  workers: { running: 7, queued: 3, slotUsage: { automatic: 3, human: 4, humanExtra: 1 }, limits: { global: 3, perOrigin: 2, perRepo: 2 } },
  watchdog: {
    status: 'healthy',
    activeFindings: 1,
    lastScanAt: '2026-12-05T00:00:00.000Z',
    scanTotal: 12,
    overlapSkipped: 2,
    lastResult: 'healthy',
  },
}

it('renders the real worker limits, queue, findings and scan heartbeat', () => {
  const text = renderToStaticMarkup(<WorkerStatusTags state={state} zh />)
  expect(text).toContain('自动运行 3/3')
  expect(text).toContain('人工普通席位 3')
  expect(text).toContain('人工 +1 席位 1')
  expect(text).not.toContain('7/3')
  expect(text).toContain('排队 3')
  expect(text).toContain('限额 3/2/2')
  expect(text).toContain('运行异常 1')
  expect(text).toContain('最近扫描')
  expect(text).toContain('12')
  expect(text).toContain('跳过 2')
})

it('does not fabricate a slot split for an older Host with only a total', () => {
  const text = renderToStaticMarkup(<WorkerStatusTags state={{ ...state,
    workers: { running: 7, queued: 3, limits: { global: 3, perOrigin: 2, perRepo: 2 } },
  }} zh={false} />)
  expect(text).toContain('Workers 7')
  expect(text).not.toContain('7/3')
})
