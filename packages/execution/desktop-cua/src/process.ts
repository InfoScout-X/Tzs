// reuse-exempt: 限长、可取消的原生子进程边界，不保留远端 stderr 或异常原因。
import { spawn } from 'node:child_process'
import { DesktopCuaError } from './errors.ts'

export interface ProcessRequest {
  readonly executable: string
  readonly args: readonly string[]
  readonly input?: string
  readonly signal: AbortSignal
  readonly timeoutMs?: number
}

export interface ProcessResponse {
  readonly status: number
  readonly output: string
}

export type DesktopProcessRunner = (request: ProcessRequest) => Promise<ProcessResponse>

export const runDesktopProcess: DesktopProcessRunner = async request => {
  if (request.signal.aborted) throw new DesktopCuaError('killed')
  return new Promise<ProcessResponse>((resolve, reject) => {
    const child = spawn(request.executable, [...request.args], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    let size = 0
    let failed = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const chunks: Buffer[] = []
    const kill = () => { child.kill('SIGKILL') }
    const fail = () => {
      failed = true
      kill()
    }
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      request.signal.removeEventListener('abort', onAbort)
      finish()
    }
    // Abort must not wait for the killed child to be reaped: the owner needs the stop inside 100 ms.
    const onAbort = () => {
      kill()
      settle(() => { reject(new DesktopCuaError('killed')) })
    }
    timer = setTimeout(fail, request.timeoutMs ?? 15_000)
    request.signal.addEventListener('abort', onAbort, { once: true })
    if (request.signal.aborted) onAbort()
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 32 * 1024 * 1024) fail()
      else if (!failed && !request.signal.aborted) chunks.push(chunk)
    })
    child.once('close', status => {
      settle(() => {
        if (request.signal.aborted) reject(new DesktopCuaError('killed'))
        else if (failed || status === null) reject(new DesktopCuaError('driver-unavailable'))
        else resolve({ status, output: Buffer.concat(chunks).toString('utf8') })
      })
    })
    child.stdin.end(request.input ?? '', 'utf8')
  })
}
