// 复用形态: F4 | 来源: dsh-synapse-main/test/body-budget.test.js:25 (MIT)
// sync-upstream: no
import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, stat, truncate, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { constants, createZstdCompress, zstdCompressSync } from 'node:zlib'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PAGED_SESSION_BUDGET, V03_ERROR_CODES, type PagedSessionMessage } from '@tzs/contracts'
import { TzsError } from '@tzs/error'
import { acquireSessionIndexLock, detachSlicedString, readSessionIndex, readSessionMetadata, readSessionPage, writeSessionMetadata } from '../src/index.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, stat: vi.fn(fs.stat), unlink: vi.fn(fs.unlink) }
})

const MiB = 1024 * 1024
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const line = (value: unknown) => JSON.stringify(value) + '\n'
const text = (value: string) => ({ type: 'text', text: value })
const user = (seq: number, body: string, source = 'user', parentSeq?: number) => ({
  seq, type: 'user/message', parentSeq, data: { source: { kind: source }, content: [text(body)] },
})
const assistant = (seq: number, content: readonly unknown[]) => ({ seq, type: 'assistant/message', data: { message: { content } } })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'tzs-paged-reader-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return { live: join(root, 'session.jsonl'), archive: join(root, 'session.jsonl.zst'), meta: join(root, 'session.meta.json') }
}

it('reads native rows and valid EOF records, hides injected user events, and stops at an incomplete append', async () => {
  const { live } = await fixture()
  await writeFile(live, line({ type: 'session', version: 4 }) + line(user(0, 'first')) +
    line(user(1, 'skill', 'skill-catalog')) + line(user(2, 'workspace', 'runtime-context')) +
    line(assistant(3, [text('next')])) + JSON.stringify(user(4, 'EOF', 'user', 0)))
  expect(await readSessionIndex(live)).toEqual([
    { seq: 0, kind: 'user/message', preview: 'first' }, { seq: 3, kind: 'assistant/message', preview: 'next' },
    { seq: 4, kind: 'user/message', preview: 'EOF', parentSeq: 0 },
  ])
  await appendFile(live, '\n{"seq":5,"type":"user/mes')
  expect((await readSessionIndex(live, { includeInternal: true })).map(item => item.seq)).toEqual([0, 1, 2, 3, 4])
  const page = await readSessionPage(live, { seqs: [4, 2, 0, 0], limit: 1 })
  expect(page.items.map(item => item.seq)).toEqual([0])
  expect(page.nextCursor).not.toBeNull()
  const rest = await readSessionPage(live, { seqs: [4, 2, 0], cursor: page.nextCursor! })
  expect(rest.items.map(item => item.seq)).toEqual([4])
  expect(rest.nextCursor).toBeNull()
  await expect(readSessionPage(live, { cursor: '1e3' })).rejects.toMatchObject({ code: 'invalid-params' })
  await expect(readSessionPage(live, { limit: 21 })).rejects.toMatchObject({ code: 'invalid-params' })
})

it('reads concatenated frames around skippable data, split UTF-8, and an incomplete final frame', async () => {
  const { archive } = await fixture()
  const first = Buffer.from(line(user(1, '跨帧😀')))
  const split = first.indexOf(Buffer.from('😀')) + 2
  const skip = Buffer.alloc(11)
  skip.writeUInt32LE(0x184d2a5f)
  skip.writeUInt32LE(3, 4)
  await writeFile(archive, Buffer.concat([
    zstdCompressSync(first.subarray(0, split)), skip, zstdCompressSync(first.subarray(split)),
    zstdCompressSync(Buffer.from(line(user(2, 'Incomplete frame')))).subarray(0, 8),
  ]))
  expect(await readSessionIndex(archive)).toEqual([{ seq: 1, kind: 'user/message', preview: '跨帧😀' }])
  expect((await readSessionPage(archive)).items[0]?.parts).toEqual([{ kind: 'text', text: '跨帧😀' }])
  const invalidChecksum = zstdCompressSync(first, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  invalidChecksum[invalidChecksum.length - 1] = invalidChecksum.at(-1)! ^ 1
  await writeFile(archive, invalidChecksum)
  for (const read of [readSessionIndex, readSessionPage]) {
    await expect(read(archive)).rejects.toMatchObject({
      code: 'CORRUPT_SESSION_LOG',
      cause: { code: 'ZSTD_error_checksum_wrong' },
    })
  }
})

it('projects string content into both previews and paged text parts', async () => {
  const { live } = await fixture()
  const long = '😀'.repeat(18_000)
  await writeFile(live,
    line({ seq: 1, type: 'user/message', data: { content: '用户输入' } }) +
    line({ seq: 2, type: 'assistant/message', data: { message: { content: long } } }) +
    line({ seq: 3, type: 'user/message', data: { content: '' } }))
  expect((await readSessionIndex(live)).map(item => item.preview)).toEqual(['用户输入', '😀'.repeat(140), ''])
  const { items } = await readSessionPage(live)
  expect(items[0]?.parts).toEqual([{ kind: 'text', text: '用户输入' }])
  expect(items[1]?.parts.map(part => part.kind === 'text' && part.text === '😀'.repeat(16_383))).toEqual([true])
  expect(items[2]?.parts).toEqual([{ kind: 'text', text: '' }])
  expect(items.map(item => item.truncated)).toEqual([false, true, false])
})

it('preserves escaped index prefixes and rejects invalid escapes beyond the preview', async () => {
  const { live } = await fixture()
  const prefix = '\x00'.repeat(279) + '"'
  const content = prefix + '汉😀\\'.repeat(1_000)
  const goodRow = line(assistant(1, [text(content)]))
  await writeFile(live, goodRow)
  expect((await readSessionIndex(live))[0]?.preview).toBe(prefix)
  expect((await readSessionPage(live)).items[0]?.parts).toEqual([{ kind: 'text', text: content }])
  const closing = '"}]}}}\n'
  expect(goodRow.endsWith(closing)).toBe(true)
  await writeFile(live, goodRow.slice(0, -closing.length) + '\\x' + closing)
  await expect(readSessionIndex(live)).rejects.toMatchObject({ code: 'CORRUPT_SESSION_LOG' })
  const plainRow = line(assistant(1, [text('汉'.repeat(3_000))]))
  await writeFile(live, plainRow)
  expect((await readSessionIndex(live))[0]?.preview).toBe('汉'.repeat(280))
  await writeFile(live, plainRow.slice(0, 2_500) + '\t' + plainRow.slice(2_500))
  await expect(readSessionIndex(live)).rejects.toMatchObject({ code: 'CORRUPT_SESSION_LOG' })
})

it('preserves content order and correlates reused provider call IDs by native turn and step', async () => {
  const { live } = await fixture()
  const rows = [1, 2].flatMap(turn => [
    { seq: turn * 2 - 1, type: 'assistant/message', data: { turn, step: 0, message: { content: [
      text('before'), { type: 'tool-call', id: 'reused', name: 'lookup', arguments: '{}' }, text('after'),
    ] } } },
    { seq: turn * 2, type: 'tool/result', data: { turn, step: 0, message: {
      toolCallId: 'reused', content: [text(`result ${turn}`)],
    } } },
  ])
  await writeFile(live, rows.map(line).join(''))
  const page = await readSessionPage(live, { seqs: [1, 3] })
  expect(page.items.map(row => row.parts)).toEqual([1, 2].map(turn => [
    { kind: 'text', text: 'before' },
    { kind: 'tool', toolName: 'lookup', args: '{}', result: `result ${turn}` },
    { kind: 'text', text: 'after' },
  ]))
})

it('caps escaped JSON bytes for each page, message, text, tool field and process list', async () => {
  const { archive } = await fixture()
  const large = '😀\x00"\\\n'.repeat(12_000)
  const blocks = Array.from({ length: 14 }, (_, index) => ({
    type: 'tool-call', id: `call-${index}`, name: 'lookup', arguments: large.slice(0, 40_000),
  }))
  const body = line(assistant(1, [text(large), text(large), ...blocks]))
  const result = line({ seq: 2, type: 'tool/result', data: {
    message: { toolCallId: 'call-0', content: [text(large)] },
  } })
  const filler = Array.from({ length: 19 }, (_, index) => line(assistant(index + 3, [text(large), text(large)])))
  const frames = [body + result, ...filler].map(row => zstdCompressSync(Buffer.from(row)))
  await writeFile(archive, Buffer.concat(frames))
  const { maxResponseBytes, maxMessageBytes, maxTextBytes, maxToolFieldBytes } = PAGED_SESSION_BUDGET
  const rows: PagedSessionMessage[] = []
  let cursor: string | null = null
  do {
    const page = await readSessionPage(archive, { cursor })
    expect(jsonBytes(page)).toBeLessThanOrEqual(maxResponseBytes)
    expect(page.items.length).toBeGreaterThan(0)
    rows.push(...page.items)
    cursor = page.nextCursor
  } while (cursor !== null)
  expect(rows.map(row => row.seq)).toEqual((await readSessionIndex(archive)).map(row => row.seq))
  expect(rows.length).toBeGreaterThan(16)
  expect(rows[0]?.truncated).toBe(true)
  const tools = rows[0]?.parts.filter(part => part.kind === 'tool') ?? []
  expect(tools).not.toHaveLength(0)
  expect(tools[0]?.result).toContain('😀')
  for (const row of rows) {
    expect(jsonBytes(row)).toBeLessThanOrEqual(maxMessageBytes)
    const process = row.parts.filter(part => part.kind === 'tool')
    expect(process.length).toBeLessThanOrEqual(12)
    expect(jsonBytes(process)).toBeLessThanOrEqual(65_536)
    for (const part of row.parts) {
      if (part.kind === 'text') {
        expect(jsonBytes(part.text)).toBeLessThanOrEqual(maxTextBytes)
        expect(part.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u)
      } else {
        for (const value of [part.toolName, part.args, part.result])
          if (value !== undefined) expect(jsonBytes(value)).toBeLessThanOrEqual(maxToolFieldBytes)
      }
    }
  }
})

it('loads bounded large-line previews with limited RSS and rejects a 50 MiB decoded archive', async () => {
  const { archive } = await fixture()
  const rowBytes = 2 * MiB
  const archiveFrames = Array.from({ length: 25 }, (_, seq) => {
    const prefixBytes = Buffer.byteLength(line(assistant(seq, [text('')])))
    return zstdCompressSync(Buffer.from(line(assistant(seq, [text('X'.repeat(rowBytes - prefixBytes))]))))
  })
  expect(rowBytes * archiveFrames.length).toBe(50 * MiB)
  await writeFile(archive, Buffer.concat(archiveFrames.slice(0, 16)))
  // Measure the reader in a fresh process with source loaded synchronously before sampling.
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--expose-gc', '--require', 'tsx/cjs', '--input-type=commonjs', '-e', `
      const { readSessionIndex } = require('./packages/session-query/session-paged-reader/src/index.ts')
      globalThis.gc()
      const initial = process.memoryUsage()
      let peak = initial.rss
      const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()) }, 4)
      const start = performance.now()
      readSessionIndex(process.argv[1]).then(index => {
        const elapsed = performance.now() - start
        clearInterval(timer)
        peak = Math.max(peak, process.memoryUsage.rss())
        globalThis.gc()
        console.log(JSON.stringify({ index, elapsed, rssDelta: peak - initial.rss,
          heapDelta: process.memoryUsage().heapUsed - initial.heapUsed }))
      }, error => {
        clearInterval(timer)
        console.error(error)
        process.exitCode = 1
      })
    `, archive,
  ], { env: { ...process.env, TSX_TSCONFIG_PATH: resolve('tsconfig.base.json') } })
  const { index, elapsed, rssDelta, heapDelta } = JSON.parse(stdout) as {
    index: { kind: string; preview: string }[]; elapsed: number; rssDelta: number; heapDelta: number
  }
  expect(index).toHaveLength(16)
  expect(index.every(item => item.kind === 'assistant/message')).toBe(true)
  expect(index.every(item => item.preview === 'X'.repeat(280))).toBe(true)
  expect(detachSlicedString('😀'.repeat(100_000).slice(10, 60))).toBe('😀'.repeat(25))
  console.info(`S34 large archive index 32 MiB: ${elapsed.toFixed(1)} ms, peak RSS delta ${(rssDelta / MiB).toFixed(1)} MiB, retained heap delta ${(heapDelta / MiB).toFixed(1)} MiB`)
  expect(elapsed).toBeLessThan(500)
  expect(rssDelta).toBeLessThan(40 * MiB)
  expect(heapDelta).toBeLessThan(8 * MiB)
  await writeFile(archive, Buffer.concat(archiveFrames))
  await expect(readSessionIndex(archive)).rejects.toMatchObject({ limit: 'decoded' })
})

it('refuses oversized compression, a single frame with or without size, and oversized lines', async () => {
  const { live, archive } = await fixture()
  await writeFile(archive, '')
  await truncate(archive, 50 * MiB)
  await expect(readSessionIndex(archive)).rejects.toMatchObject({ limit: 'compressed' })
  await writeFile(archive, zstdCompressSync(Buffer.alloc(8 * MiB + 1, 0x20)))
  await expect(readSessionIndex(archive)).rejects.toMatchObject({ limit: 'frame' })

  const encoder = createZstdCompress({ params: {
    [constants.ZSTD_c_contentSizeFlag]: 0,
    [constants.ZSTD_c_windowLog]: 20,
  } })
  encoder.end(Buffer.alloc(8 * MiB + 1, 10))
  const chunks: Buffer[] = []
  for await (const chunk of encoder) chunks.push(chunk as Buffer)
  await writeFile(archive, Buffer.concat(chunks))
  await expect(readSessionIndex(archive)).rejects.toMatchObject({ limit: 'frame' })
  await writeFile(live, line(user(0, 'x'.repeat(2 * MiB))))
  await expect(readSessionIndex(live)).rejects.toMatchObject({ limit: 'line' })
})

it('fails closed on malformed metadata during reads and an attempted replacement', async () => {
  const { live, meta } = await fixture()
  await writeFile(live, line(user(0, 'available')))
  const cases = [
    Buffer.from('{"version":1,'),
    Buffer.from('{"version":1,"entries":[{"seq":"x","kind":"bad","preview":""}]}'),
    Buffer.from('{"version":1,"entries":[{"seq":1,"kind":"user/message","preview":"","parentSeq":null}]}'),
    Buffer.concat([Buffer.from('{"version":1,"entries":[{"seq":1,"kind":"user/message","preview":"'),
      Buffer.of(0xff), Buffer.from('"}]}')]),
  ]
  for (const corrupted of cases) {
    await writeFile(meta, corrupted)
    for (const read of [() => readSessionIndex(live), () => readSessionPage(live), () => writeSessionMetadata(meta, [])]) {
      await expect(read()).rejects.toBeInstanceOf(TzsError)
      await expect(read()).rejects.toMatchObject({ code: V03_ERROR_CODES.E32 })
    }
    expect(await readFile(meta)).toEqual(corrupted)
  }
})

it('writes an explicitly undefined metadata parent as an omitted key', async () => {
  const { meta } = await fixture()
  const entry = { seq: 1, kind: 'user/message', preview: '' }
  await writeSessionMetadata(meta, [{ ...entry, parentSeq: undefined }])
  expect(await readSessionMetadata(meta)).toEqual({ version: 1, entries: [entry] })
  expect(JSON.parse(await readFile(meta, 'utf8'))).toStrictEqual({ version: 1, entries: [entry] })
})

it.each(['stat', 'unlink'] as const)('retries acquisition when the stale lock disappears before %s', async (operation) => {
  const { meta } = await fixture()
  const lockPath = meta + '.lock'
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await writeFile(lockPath, JSON.stringify({ pid: 2_147_483_647, host: hostname(), token: 'expired-token' }))
  await utimes(lockPath, new Date(0), new Date(0))
  if (operation === 'stat') {
    vi.mocked(stat).mockImplementationOnce(async (...args) => {
      await fs.unlink(lockPath)
      return fs.stat(...args)
    })
  } else {
    vi.mocked(unlink).mockImplementationOnce(async (...args) => {
      await fs.unlink(lockPath)
      return fs.unlink(...args)
    })
  }
  const lock = await acquireSessionIndexLock(meta, { staleMs: 1 })
  await lock.release()
  await expect(readFile(lockPath)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('serializes writers, preserves live expired locks, and reclaims an expired dead owner', async () => {
  const { live, meta } = await fixture()
  const lockPath = meta + '.lock'
  const lock = await acquireSessionIndexLock(meta, { staleMs: 1 })
  try {
    await utimes(lockPath, new Date(0), new Date(0))
    await expect(acquireSessionIndexLock(meta, { staleMs: 1 })).rejects.toMatchObject({ code: 'SESSION_INDEX_LOCKED' })
    await expect(writeSessionMetadata(meta, [])).rejects.toMatchObject({ code: 'SESSION_INDEX_LOCKED' })
  } finally {
    await lock.release()
  }
  await writeFile(lockPath, JSON.stringify({ pid: 2_147_483_647, host: hostname(), token: 'expired-token' }))
  await utimes(lockPath, new Date(0), new Date(0))
  const reclaimed = await acquireSessionIndexLock(meta, { staleMs: 1 })
  const originalOwner = await readFile(lockPath, 'utf8')
  await lock.release()
  expect(await readFile(lockPath, 'utf8')).toBe(originalOwner)
  await reclaimed.release()
  const displaced = await acquireSessionIndexLock(meta)
  const replacement = JSON.stringify({ pid: process.pid, host: hostname(), token: 'different-token' })
  await writeFile(lockPath, replacement)
  await displaced.release()
  expect(await readFile(lockPath, 'utf8')).toBe(replacement)
  await unlink(lockPath)
  await writeFile(live, line(user(1, 'valid')))
  const index = await readSessionIndex(live)
  await writeSessionMetadata(meta, index)
  expect(await readSessionMetadata(meta)).toEqual({ version: 1, entries: index })
})
