// reuse-exempt: Native Windows DPAPI transport for the existing CurrentUser credential envelope.
import { win32 } from 'node:path'
import type { DpapiRunner } from './dpapi.ts'
import { unavailable } from './envelope.ts'

const CRYPTPROTECT_UI_FORBIDDEN = 1
const MAX_NATIVE_BYTES = 16 * 1024 * 1024

interface OutputBlob {
  cbData?: number
  pbData?: unknown
}

/** Load only the Windows system APIs. Callers choose fallback only if this loader fails. */
export async function createNativeDpapiRunner(): Promise<DpapiRunner> {
  const { default: koffi } = await import('koffi')
  // kernel32.dll is a Windows Known DLL. Ask it for the trusted system path rather than
  // honoring PATH, cwd, SystemRoot from an application environment, or caller input.
  const kernel = koffi.load('kernel32.dll')
  const getSystemDirectory = kernel.func('uint32_t __stdcall GetSystemDirectoryW(void *, uint32_t)')
  const sysPath = Buffer.alloc(1024 * 2)
  const size = Number(getSystemDirectory(sysPath, sysPath.length / 2))
  if (!Number.isInteger(size) || size <= 0 || size >= sysPath.length / 2) throw unavailable()
  const systemDirectory = sysPath.toString('utf16le', 0, size * 2)
  if (!/^[a-z]:\\/i.test(systemDirectory)) throw unavailable()
  const crypt = koffi.load(win32.join(systemDirectory, 'crypt32.dll'))
  const blob = koffi.pointer(koffi.struct({ cbData: 'uint32_t', pbData: 'void *' }))
  const argumentsFor = (second: string) => [blob, second, blob, 'void *', 'void *', 'uint32_t', koffi.out(blob)]
  const protect = crypt.func('__stdcall', 'CryptProtectData', 'int32_t', argumentsFor('const wchar_t *'))
  const unprotect = crypt.func('__stdcall', 'CryptUnprotectData', 'int32_t', argumentsFor('void *'))
  const copy = kernel.func('void __stdcall RtlMoveMemory(void *, const void *, size_t)')
  const free = kernel.func('void * __stdcall LocalFree(void *)')

  const native: DpapiRunner = async (_exe, _args, _options, stdin) => {
    // The caller supplies the same private, bounded message as for the legacy
    // PowerShell process. Never log it or switch transport once native is selected.
    if (stdin.length > MAX_NATIVE_BYTES) throw unavailable()
    let request: {
      operation: 'protect' | 'unprotect'
      payloadBase64: string
      entropyBase64: string
    }
    try {
      request = JSON.parse(stdin.toString('utf8')) as typeof request
    } catch {
      throw unavailable()
    }
    const payload = Buffer.from(request.payloadBase64, 'base64')
    const entropy = Buffer.from(request.entropyBase64, 'base64')
    const empty = Buffer.alloc(1)
    const output: OutputBlob = {}
    let owned: Buffer | undefined
    try {
      if (request.operation !== 'protect' && request.operation !== 'unprotect') throw unavailable()
      const operation = request.operation === 'protect' ? protect : unprotect
      const ok = await new Promise<unknown>((resolve, reject) => {
        operation.async(
          { cbData: payload.length, pbData: payload.length ? payload : empty },
          null,
          { cbData: entropy.length, pbData: entropy.length ? entropy : empty },
          null,
          null,
          // Without CRYPTPROTECT_LOCAL_MACHINE the scope is CurrentUser.
          CRYPTPROTECT_UI_FORBIDDEN,
          output,
          (error: unknown, result: unknown) => {
            if (error) reject(unavailable())
            else resolve(result)
          },
        )
      })
      const length = output.cbData
      if (typeof ok !== 'number' || ok === 0 || length === undefined || !Number.isSafeInteger(length) || length < 0 ||
        length > MAX_NATIVE_BYTES || 4 * Math.ceil(length / 3) + 2 > MAX_NATIVE_BYTES || (length > 0 && !output.pbData)) throw unavailable()
      owned = Buffer.alloc(length)
      // koffi.view is not supported under Electron; copy to owned memory.
      if (length > 0) copy(owned, output.pbData, length)
      return Buffer.from(JSON.stringify(owned.toString('base64')))
    } finally {
      payload.fill(0)
      entropy.fill(0)
      empty.fill(0)
      owned?.fill(0)
      if (output.pbData) {
        try {
          const length = output.cbData
          if (length !== undefined && Number.isSafeInteger(length) && length > 0 && length <= MAX_NATIVE_BYTES) {
            copy(output.pbData, owned ?? Buffer.alloc(length), length)
          }
        } finally {
          free(output.pbData)
        }
      }
    }
  }

  // A native OS call cannot be forcibly cancelled. Report the same 30-second
  // deadline without blocking the event loop, and refuse new native work while
  // a timed-out call is outstanding. Its late completion still wipes all buffers.
  let stalled = 0
  return async (exe, args, options, stdin) => {
    if (stalled > 0) throw unavailable()
    const task = native(exe, args, options, stdin)
    return new Promise<Buffer>((resolve, reject) => {
      let timedOut = false
      const timeout = setTimeout(() => {
        timedOut = true
        stalled += 1
        reject(unavailable())
      }, 30_000)
      void task.then(response => {
        clearTimeout(timeout)
        if (timedOut) {
          stalled -= 1
          response.fill(0)
        } else resolve(response)
      }, () => {
        clearTimeout(timeout)
        if (timedOut) stalled -= 1
        else reject(unavailable())
      })
    })
  }
}
