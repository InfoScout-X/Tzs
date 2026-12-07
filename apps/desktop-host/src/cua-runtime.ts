// reuse-exempt: The Host binds a trusted arm/kill control and the existing approval UI to the S33 controller.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { invalidParams, type DesktopCuaTarget } from '@tzs/contracts'
import {
  CUA_TRACE_DIR_ENV, createCuaTrace, DesktopCuaController, DesktopCuaError, parseDesktopAllowlist, selectDesktopUiaDriver,
  type DesktopAllowRule, type DesktopCuaCommand, type DesktopUiaDriver,
} from '@tzs/desktop-cua'
import type { ToolDefinition } from '@tzs/tools'

export interface CuaRuntime {
  tool(tainted: () => boolean, approve: (proposal: Record<string, unknown>) => Promise<boolean>): ToolDefinition
  kill(): void
  close(): void
}

function field(input: unknown, key: string): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) invalidParams(key, 'Expected an object')
  return input as Record<string, unknown>
}

function text(input: unknown, key: string, max = 1024): string {
  if (typeof input !== 'string' || input.trim() === '' || input.length > max) invalidParams(key, 'Expected a nonempty string')
  return input
}

export async function readCuaAllowlist(path: string): Promise<readonly DesktopAllowRule[]> {
  try {
    const source = await readFile(path)
    const sha256 = process.env['TZS_CUA_SHELL_POLICY_SHA256']
    if (source.length > 512 * 1024 || (sha256 !== undefined && createHash('sha256').update(source).digest('hex') !== sha256)) {
      throw new Error('Invalid policy source')
    }
    const decoded: unknown = JSON.parse(source.toString('utf8'))
    // Local legacy launches accepted snapshots of observed windows. Ignore their
    // unrelated metadata without letting it participate in the Shell policy.
    const selected = sha256 === undefined && Array.isArray(decoded) && decoded.length <= 64
      ? decoded.map((value: unknown) => {
        const rule = field(value, 'target')
        return {
          windowHandle: rule['windowHandle'], processName: rule['processName'],
          windowTitle: rule['windowTitle'], executablePath: rule['executablePath'],
        }
      })
      : decoded
    const rules = parseDesktopAllowlist(selected)
    if (sha256 === undefined && rules.some(rule => rule.windowHandle === undefined)) {
      // Keep the existing local CLI contract pinned to a particular HWND. Only a
      // native-confirmed Shell policy may bind future windows by exact identity.
      throw new Error('A legacy launch requires an explicit window handle')
    }
    return rules
  } catch {
    return invalidParams('allow', 'Invalid desktop window allowlist')
  }
}

function command(args: Record<string, unknown>): DesktopCuaCommand {
  switch (args['kind']) {
    case 'inspect': return { kind: 'inspect' }
    case 'screenshot': return { kind: 'screenshot' }
    case 'typeText': return { kind: 'typeText', text: text(args['text'], 'text', 4096) }
    case 'pressKey': return { kind: 'pressKey', key: text(args['key'], 'key', 64) }
    case 'click': {
      if (args['ref'] !== undefined) return { kind: 'click', ref: text(args['ref'], 'ref', 256) }
      const x = args['x']
      const y = args['y']
      if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
        invalidParams('position', 'Click requires a control reference or coordinates')
      }
      return { kind: 'click', x, y }
    }
    default: return invalidParams('kind', 'Unknown desktop action')
  }
}

export async function startCua(
  allow: readonly DesktopAllowRule[], arm: boolean, driver?: DesktopUiaDriver,
  registerKill?: (stop: () => void) => () => void,
): Promise<CuaRuntime> {
  const dir = arm && process.platform === 'win32' ? process.env[CUA_TRACE_DIR_ENV] : undefined
  const trace = dir === undefined ? undefined : createCuaTrace(dir, 'host')
  const controller = new DesktopCuaController({ allow, driver: driver ?? await selectDesktopUiaDriver(AbortSignal.timeout(5_000)),
    ...(trace === undefined ? {} : { trace }),
  })
  // The Host kill endpoint owns this callback for the lifetime of the controller.
  let stop: (() => void) | undefined
  const detach = controller.registerKillSwitch(handler => {
    stop = handler
    const release = registerKill?.(handler)
    return () => { stop = undefined; release?.() }
  })
  if (arm) controller.arm()
  trace?.('armed')
  return {
    kill: () => { stop?.() },
    close: detach,
    tool(tainted, approve) {
      return {
        name: 'desktop_cua',
        description: 'Use listAllowedWindows without a target to obtain authorized window handles; other actions require a specific allowed target.',
        parameters: {
          type: 'object', required: ['action'], additionalProperties: false,
          properties: {
            target: {
              type: 'object', required: ['windowHandle', 'processName', 'windowTitle'], additionalProperties: false,
              properties: { windowHandle: { type: 'string' }, processName: { type: 'string' },
                windowTitle: { type: 'string' }, automationId: { type: 'string' } },
            },
            action: {
              type: 'object', required: ['kind'], additionalProperties: false,
              properties: { kind: { type: 'string', enum: ['listAllowedWindows', 'inspect', 'screenshot', 'click', 'typeText', 'pressKey'] },
                text: { type: 'string' }, key: { type: 'string' }, ref: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } },
            },
          },
        },
        output: { schema: { type: 'object' }, render: (_args, output) => [{ type: 'text', text: JSON.stringify(output) }] },
        async execute(value, exec) {
          const args = field(value, 'arguments')
          const actionFields = field(args['action'], 'action')
          if (actionFields['kind'] === 'listAllowedWindows') {
            if (Object.keys(args).length !== 1 || Object.keys(actionFields).length !== 1) {
              return invalidParams('action', 'Window discovery does not accept a target or action arguments')
            }
            if (tainted()) throw new DesktopCuaError('target-denied')
            const windows = await controller.listAllowedWindows(exec.signal)
            if (tainted()) throw new DesktopCuaError('target-denied')
            return { kind: 'listAllowedWindows', windows }
          }
          const targetFields = field(args['target'], 'target')
          const automationId = targetFields['automationId']
          const target: DesktopCuaTarget = {
            windowHandle: text(targetFields['windowHandle'], 'windowHandle'),
            processName: text(targetFields['processName'], 'processName'),
            windowTitle: text(targetFields['windowTitle'], 'windowTitle'),
            ...(automationId === undefined ? {} : { automationId: text(automationId, 'automationId') }),
          }
          const action = command(actionFields)
          const isTainted = tainted()
          const guard = await controller.guard(target, action, { tainted: isTainted })
          const approvalToken = guard.decision === 'require-approval' && await approve({ target, action })
            ? controller.grantApproval(target, action) : undefined
          exec.signal.throwIfAborted()
          return await controller.execute(target, action, {
            tainted: isTainted || tainted(), ...(approvalToken === undefined ? {} : { approvalToken }),
          })
        },
      }
    },
  }
}
