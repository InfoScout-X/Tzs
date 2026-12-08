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
import { acquireSessionIndexLock, detachSlicedString, readSessionIndex, readSessionMetadata, readSessionPage, shortenPagedSessionRecord, writeSessionMetadata } from '../src/index.ts'

import { boundedString, jsonStringBytes } from '../src/values.ts'
import { draftMessage, finishMessage, finishSingleTextIfFits, projectSessionRow } from '../src/projection.ts'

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

it('seeks native sources and stops after lookahead without losing tool results', async () => {
  const events = [user(0, 'before'), user(1, 'injected', 'runtime-context'),
    assistant(2, [{ type: 'tool-call', id: 'a', name: 'lookup', arguments: '{}' }]),
    user(3, 'next'), { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'a', content: [text('result')] } } },
    user(5, 'must not be read'),
  ]
  const read: number[] = []
  const seek = vi.fn(async function* (offset: number) {
    for (const event of events.slice(offset)) { read.push(event.seq); yield event }
  })
  expect(await readSessionIndex(seek, { after: 0, maxEntries: 2 })).toMatchObject([{ seq: 2 }, { seq: 3 }])
  expect(seek).toHaveBeenLastCalledWith(1, { previewOnly: true })
  expect(read.splice(0)).toEqual([1, 2, 3])
  const page = await readSessionPage(seek, { cursor: '1', limit: 1 })
  expect(seek).toHaveBeenLastCalledWith(2, { previewOnly: false })
  expect(read).toEqual([2, 3, 4])
  expect(page).toMatchObject({ nextCursor: '2', items: [{ seq: 2, parts: [{ kind: 'tool', toolName: 'lookup', result: 'result' }] }] })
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

it('joins records across bounded and streamed Zstd frames and validates fast-path checksums', async () => {
  const { archive } = await fixture()
  const content = 'preview:' + 'x'.repeat(150_000) + '\\"tail'
  const record = Buffer.from(line(user(1, content)))
  const prefix = zstdCompressSync(record.subarray(0, 180), { params: { [constants.ZSTD_c_contentSizeFlag]: 0 } })
  const suffix = zstdCompressSync(record.subarray(180), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  await writeFile(archive, Buffer.concat([prefix, suffix, zstdCompressSync(Buffer.from(line(user(2, 'next'))))]))
  expect(await readSessionIndex(archive)).toEqual([
    { seq: 1, kind: 'user/message', preview: content.slice(0, 280) },
    { seq: 2, kind: 'user/message', preview: 'next' },
  ])
  expect((await readSessionPage(archive)).items.map(item => item.seq)).toEqual([1, 2])
  suffix[suffix.length - 1] = suffix.at(-1)! ^ 1
  await writeFile(archive, Buffer.concat([prefix, suffix]))
  await expect(readSessionIndex(archive)).rejects.toMatchObject({
    code: 'CORRUPT_SESSION_LOG',
    cause: { code: 'ZSTD_error_checksum_wrong' },
  })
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

it('checks the first JSON special byte after a long plain suffix', async () => {
  const { live } = await fixture()
  const plain = 'a'.repeat(100_000)
  const row = (suffix: string) => '{"seq":1,"type":"user/message","data":{"content":"' + plain + suffix + '"}}\n'
  await writeFile(live, row('\\\"\\\\\\u0001'))
  expect((await readSessionIndex(live))[0]?.preview).toBe('a'.repeat(280))
  for (const invalid of ['\0', '\x1f', '\\u00xz', '"']) {
    await writeFile(live, row(invalid))
    await expect(readSessionIndex(live)).rejects.toMatchObject({ code: 'CORRUPT_SESSION_LOG' })
  }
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

it('indexes and cursor-pages a complete 50 MiB decoded archive within M22 budgets', async () => {
  const { archive } = await fixture()
  const sequences = Array.from({ length: 49 }, (_, seq) => seq)
  let decodedBytes = 0
  const frames = sequences.map(seq => {
    const marker = 'record-' + seq + ':'
    const rowBytes = seq === 0 ? 2 * MiB : MiB
    const prefixBytes = Buffer.byteLength(line(assistant(seq, [text(marker)])))
    const row = Buffer.from(line(assistant(seq, [text(marker + 'X'.repeat(rowBytes - prefixBytes))])))
    decodedBytes += row.length
    return zstdCompressSync(row)
  })
  expect(decodedBytes).toBe(50 * MiB)
  const compressed = Buffer.concat(frames)
  await writeFile(archive, compressed)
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
    index: { seq: number; kind: string; preview: string }[]; elapsed: number; rssDelta: number; heapDelta: number
  }
  expect(index).toEqual(sequences.map(seq => ({
    seq, kind: 'assistant/message', preview: ('record-' + seq + ':' + 'X'.repeat(280)).slice(0, 280),
  })))
  expect(detachSlicedString('😀'.repeat(100_000).slice(10, 60))).toBe('😀'.repeat(25))
  const seen: number[] = []
  let cursor: string | null = null
  let maxResponseBytes = jsonBytes({ kind: 'index', items: index, nextCursor: null })
  let pages = 0
  do {
    const page = await readSessionPage(archive, { cursor })
    maxResponseBytes = Math.max(maxResponseBytes, jsonBytes(page))
    pages += 1
    expect(pages).toBeLessThanOrEqual(sequences.length)
    expect(page.items.length).toBeGreaterThan(0)
    for (const item of page.items) {
      seen.push(item.seq)
      expect(item.parts[0]).toEqual({ kind: 'text', text: expect.stringContaining('record-' + item.seq + ':X') })
      expect(item.truncated).toBe(true)
    }
    if (page.nextCursor !== null) expect(page.nextCursor).toBe(String(page.items.at(-1)!.seq))
    cursor = page.nextCursor
  } while (cursor !== null)
  expect(pages).toBeGreaterThan(1)
  expect(seen).toEqual(sequences)
  console.info('S34 M22 ' + JSON.stringify({ compressedBytes: compressed.length, decodedBytes, pages,
    indexMs: Number(elapsed.toFixed(1)), rssDeltaBytes: rssDelta, retainedHeapDeltaBytes: heapDelta, maxResponseBytes }))
  expect(elapsed).toBeLessThan(500)
  expect(rssDelta).toBeLessThan(40 * MiB)
  expect(heapDelta).toBeLessThan(8 * MiB)
  expect(maxResponseBytes).toBeLessThanOrEqual(512 * 1024)
}, 30_000)

it('still refuses oversized decoded archives and oversized plain logs', async () => {
  const { live, archive } = await fixture()
  const frame = zstdCompressSync(Buffer.alloc(8 * MiB, 10))
  await writeFile(archive, Buffer.concat(Array.from({ length: 9 }, () => frame)))
  await writeFile(live, '')
  await truncate(live, 32 * MiB + 1)
  for (const read of [readSessionIndex, readSessionPage]) {
    await expect(read(archive)).rejects.toMatchObject({ code: 'SESSION_LOG_LIMIT', limit: 'decoded' })
    await expect(read(live)).rejects.toMatchObject({ code: 'SESSION_LOG_LIMIT', limit: 'decoded' })
  }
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

it('preserves the displayed prefix and truncation of escaped SQLite JSON records', async () => {
  const row = user(0, 'first ' + ('🙂\\\n\tquote"\\').repeat(20_000), 'user')
  const encoded = Buffer.from(JSON.stringify(row))
  const projected = shortenPagedSessionRecord(encoded)
  expect(projected.byteLength).toBeLessThan(encoded.byteLength / 2)
  const fullSource = async function* () { yield row }
  const shortSource = async function* () { yield JSON.parse(projected.toString('utf8')) }
  expect(await readSessionIndex(shortSource)).toEqual(await readSessionIndex(fullSource))
  expect(await readSessionPage(shortSource)).toEqual(await readSessionPage(fullSource))
  expect((await readSessionPage(shortSource)).items[0]?.truncated).toBe(true)
})

it('does not conceal an invalid escape beyond the display prefix or admit an oversized row', () => {
  const invalid = Buffer.from('{"seq":0,"type":"user/message","data":{"content":"' + 'x'.repeat(75_000) + '\\x"}}')
  expect(() => JSON.parse(shortenPagedSessionRecord(invalid).toString('utf8'))).toThrow(SyntaxError)
  expect(() => shortenPagedSessionRecord(Buffer.alloc(2 * MiB + 1))).toThrow(/line limit/)
})

it('keeps oversized presentation lookalikes in metadata, and rejects malformed UTF-8', () => {
  const body = 'message ' + 'x'.repeat(96_000)
  const metadata = 'metadata ' + 'z'.repeat(96_000)
  const row = {
    ...user(0, body, 'runtime-context'),
    data: { ...user(0, body, 'runtime-context').data, metadata: { content: metadata },
      'message.content': metadata },
  }
  const bytes = Buffer.from(JSON.stringify(row))
  const wire = JSON.parse(shortenPagedSessionRecord(bytes).toString('utf8'))
  expect(wire.seq).toBe(row.seq)
  expect(wire.type).toBe(row.type)
  expect(wire.data.source).toEqual(row.data.source)
  expect(wire.data.metadata).toEqual(row.data.metadata)
  expect(wire.data['message.content']).toBe(metadata)
  expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(bytes.length)
  const internal = Buffer.from(JSON.stringify({ seq: 1, type: 'checkpoint/state', data: { content: metadata } }))
  expect(shortenPagedSessionRecord(internal)).toBe(internal)
  const reordered = Buffer.from(JSON.stringify({ data: row.data, seq: row.seq, type: row.type }))
  expect(JSON.parse(shortenPagedSessionRecord(reordered).toString('utf8'))).toEqual(wire)

  const malformed = Buffer.concat([Buffer.from('{"data":{"content":"'), Buffer.from([0xff]), Buffer.from('"}}')])
  expect(() => shortenPagedSessionRecord(malformed)).toThrow(/session log/i)
})

it('stops lookahead after the exact text-body byte budget and preserves the next cursor', async () => {
  const entries = [user(0, 'a'.repeat(5200)), user(1, 'b'.repeat(5200)), user(2, 'c'.repeat(5200))]
  const observed: number[] = []
  const source = async function* (offset: number) {
    for (const item of entries.slice(offset)) {
      observed.push(item.seq)
      yield item
    }
  }
  const page = await readSessionPage(source, { responseByteLimit: 4096 })
  expect(page.items.map(item => item.seq)).toEqual([0])
  expect(page.nextCursor).toBe('0')
  expect(observed.splice(0)).toEqual([0, 1])
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(4096)
  const next = await readSessionPage(source, { cursor: page.nextCursor, responseByteLimit: 4096 })
  expect(next.items.map(item => item.seq)).toEqual([1])
  expect(next.nextCursor).toBe('1')
  expect(observed).toEqual([1, 2])
})

it('matches JSON.stringify UTF-8 costs at every Unicode and control-character boundary', () => {
  const samples = [
    'ascii', String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)),
    String.fromCharCode(34, 92, 0x7ff, 0x800, 0x2028, 0x2029, 0xd800, 0xd801, 0xdc02, 0xdc03),
  ]
  let seed = 71
  const alphabet = [65, 8, 10, 0, 34, 92, 0x7f, 0x80, 0x801, 0x4e00, 0xd800, 0xdc00, 0xd83d, 0xde00]
  for (let i = 0; i < 50; i += 1) {
    let text = ''
    for (let j = 0; j < 25; j += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      text += String.fromCharCode(alphabet[seed % alphabet.length]!)
    }
    samples.push(text)
  }
  for (const value of samples) {
    const width = Buffer.byteLength(JSON.stringify(value))
    expect(jsonStringBytes(value)).toBe(width)
    for (let limit = 2; limit <= width + 1; limit += 1) {
      let expected = ''
      for (const codePoint of value) {
        const candidate = expected + codePoint
        if (Buffer.byteLength(JSON.stringify(candidate)) > limit) break
        expected = candidate
      }
      expect(boundedString(value, limit)).toEqual({ value: expected, truncated: expected !== value, bytes: Buffer.byteLength(JSON.stringify(expected)) })
      expect(boundedString(value, limit, true)).toEqual({ value: expected, truncated: expected !== value, bytes: Buffer.byteLength(JSON.stringify(expected)) })
    }
  }
})

it('measures mixed parts exactly and admits single-text messages without changing byte boundaries', () => {
  const text = String.fromCharCode(0, 9, 34, 92, 0x7ff, 0x2028, 0xd800, 0xd83d, 0xde00, 0xdc03).repeat(300)
  const rows = [
    projectSessionRow(user(1, text), false),
    projectSessionRow(assistant(2, [
      { type: 'text', text }, { type: 'tool-call', id: 'lookup', name: 'look\\up', arguments: text },
      { type: 'text', text: text.slice(13) }, { type: 'tool-call', name: 'look"down', arguments: '{}' },
    ]), false),
  ]
  for (const row of rows) {
    if (row === undefined) throw new Error('expected body row')
    const wanted = new Set<string>()
    const draft = draftMessage(row, wanted)
    const results = new Map(Array.from(wanted, key => [key, boundedString(text, 1024)]))
    for (const byteLimit of [0, 75, 130, 300, 1024, 1025, 4000, 65_536, 131_072]) {
      const finish = finishMessage(draft, results, byteLimit)
      expect(finish.bytes).toBe(Buffer.byteLength(JSON.stringify(finish.message)))
      if (row.entry.kind === 'user/message') {
        expect(finishSingleTextIfFits(row, byteLimit, () => false)).toBe(false)
        expect(finishSingleTextIfFits(row, byteLimit, () => true)).toEqual(finish)
      }
    }
  }
})

it('retains the same preview for canonical SQLite fields without holding the full body', () => {
  const text = (String.fromCharCode(0, 0xd800) + '😀').repeat(100_000)
  const event = user(1, text)
  const full = Buffer.from(JSON.stringify(event))
  const preview = shortenPagedSessionRecord(full, true)
  expect(preview.byteLength).toBeLessThan(4096)
  expect(projectSessionRow(JSON.parse(preview.toString()), false)?.entry).toEqual(projectSessionRow(event, false)?.entry)
})
