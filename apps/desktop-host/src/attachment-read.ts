import type { Context } from '@tzs/cordis'
import type { Session } from '@tzs/session'

export const ATTACHMENT_PATH_PREFIX = 'attachment:'
const MAX_LINES = 400
const MAX_OUTPUT_BYTES = 48_000

/** Read a bounded window after verifying the entire file against its Session reference. */
export async function readSessionFile(
  attachments: Context['attachments'],
  session: Session,
  path: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<string> {
  const id = path.slice(ATTACHMENT_PATH_PREFIX.length)
  // oxlint-disable-next-line typescript/no-deprecated -- Session history establishes attachment ownership.
  const ref = session.snapshotEvents().flatMap(event => event.type === 'user/message'
    ? event.data.content.flatMap(part => part.type === 'file' ? [part.attachment] : [])
    : []).find(attachment => attachment.attachmentId === id)
  if (ref === undefined) throw new Error('File is not attached to this Session')

  const lineArg = (key: string, fallback: number) => {
    const value = args[key]
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
  }
  const start = lineArg('startLine', 1)
  const end = Math.min(Math.max(start, lineArg('endLine', Number.MAX_SAFE_INTEGER)), start + MAX_LINES - 1)
  const segments: Uint8Array[] = []
  const output: string[] = []
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let line = 1
  let budget = MAX_OUTPUT_BYTES
  let truncated = false
  let clippedLine = false

  const finishLine = () => {
    if (line >= start && line <= end && !truncated) {
      const prefix = `${line}: `
      const available = budget - Buffer.byteLength(prefix) - 1
      if (available < 0) {
        truncated = true
      } else {
        const bytes = Buffer.concat(segments)
        const text = new TextDecoder('utf-8', { ignoreBOM: true })
          .decode(bytes.subarray(0, available), { stream: clippedLine || bytes.length > available })
        const value = prefix + text.replace(/\r$/u, '')
        output.push(value)
        budget -= Buffer.byteLength(value) + 1
        truncated = clippedLine || bytes.length > available
      }
    }
    segments.length = 0
    clippedLine = false
  }

  let collected = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    if (chunk.includes(0)) throw new Error('Refusing to read binary attachment as UTF-8 text')
    decoder.decode(chunk, { stream: true })
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset)
      const stop = newline === -1 ? chunk.length : newline
      if (line >= start && line <= end && !truncated) {
        const part = chunk.subarray(offset, Math.min(stop, offset + budget - collected))
        clippedLine ||= part.length < stop - offset
        if (part.length > 0) {
          segments.push(part)
          collected += part.length
        }
      }
      if (newline === -1) break
      finishLine()
      line += 1
      collected = 0
      offset = newline + 1
    }
  }
  decoder.decode()
  finishLine()
  if (output.length === 0) return `File: ${ref.name} (no lines in requested range; ${line} total)`
  const last = start + output.length - 1
  const suffix = truncated || last < line ? ', truncated' : ''
  return `File: ${ref.name} (lines ${start}-${last} of ${line}${suffix})\n${output.join('\n')}`
}
