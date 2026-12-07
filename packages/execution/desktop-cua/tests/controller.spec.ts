// reuse-exempt: S33 黄金样例用确定性驱动覆盖坐标、急停、审批和审计，不依赖真实桌面。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import {
  calibrateDisplays, DesktopCuaController, logicalToPhysical, MockDesktopUiaDriver, physicalToLogical,
  type DesktopCuaControllerOptions, type DesktopSnapshot, type DriverNode, type UiNode,
} from '../src/index.ts'
import { displays, node, target, windowOf } from './fixture.ts'

function controller(driver: MockDesktopUiaDriver, options: Partial<DesktopCuaControllerOptions> = {}) {
  const cua = new DesktopCuaController({ driver, allow: [{ windowHandle: '0x2a', processName: 'EDITOR', windowTitle: 'test document' }], minIntervalMs: 0, ...options })
  let esc: () => void = () => { throw new Error('Esc listener was not registered') }
  const register = () => cua.registerKillSwitch(handler => {
    esc = handler
    return () => undefined
  })
  const arm = () => { register(); cua.arm() }
  return { cua, arm, register, triggerEsc: () => esc() }
}

function fixture(options: Partial<DesktopCuaControllerOptions> = {}) {
  const driver = new MockDesktopUiaDriver({ windows: [windowOf()], displays })
  return { driver, ...controller(driver, options) }
}

async function snapshot(cua: DesktopCuaController): Promise<DesktopSnapshot> {
  const result = await cua.execute(target, { kind: 'inspect' })
  if (result.kind !== 'inspect') throw new Error('Expected a tree')
  return result.snapshot
}

const e31 = 'CUA_KILLED_OR_DENIED'

describe('allowed window discovery', () => {
  it('projects only exact allowlist matches and excludes protected or unverified identities', async () => {
    const image = 'C:\\Fixture\\Editor.exe'
    const allowed = { ...target, executablePath: image }
    const wrongImage = { ...allowed, windowHandle: '43', executablePath: 'C:\\Other\\Editor.exe' }
    const unknown = { ...allowed, windowHandle: '44', windowTitle: 'Private unrelated content' }
    const blocked = { ...allowed, windowHandle: '45', processName: '1password', windowTitle: 'Password Manager' }
    const secure = { ...allowed, windowHandle: '46', processName: 'winlogon', windowTitle: 'Security sign-in' }
    const missingImage = { ...target, windowHandle: '47' }
    const driver = new MockDesktopUiaDriver({ displays, windows: [allowed, wrongImage, unknown, blocked, secure, missingImage].map(window => windowOf(window)) })
    const { cua, arm } = controller(driver, { allow: [
      { processName: allowed.processName, windowTitle: allowed.windowTitle, executablePath: image },
      { processName: blocked.processName, windowTitle: blocked.windowTitle },
      { processName: secure.processName, windowTitle: secure.windowTitle },
    ] })
    arm()
    const { windowHandle, windowTitle, processName, windowBounds } = allowed
    await expect(cua.listAllowedWindows(new AbortController().signal)).resolves
      .toEqual([{ windowHandle, windowTitle, processName, windowBounds }])
    driver.secureDesktop = true
    await expect(cua.listAllowedWindows(new AbortController().signal)).rejects.toMatchObject({ reason: 'secure-desktop' })
  })

  it('does not discover when unarmed or stopped and aborts a pending inventory', async () => {
    const { cua, driver, arm, triggerEsc } = fixture()
    const cancel = new AbortController()
    await expect(cua.listAllowedWindows(cancel.signal)).rejects.toMatchObject({ reason: 'not-armed' })
    arm()
    let finish = (_windows: readonly (typeof target)[]) => {}
    let signal: AbortSignal | undefined
    driver.listWindows = effective => {
      signal = effective
      return new Promise(resolve => { finish = resolve })
    }
    const pending = cua.listAllowedWindows(cancel.signal)
    await expect(cua.listAllowedWindows(cancel.signal)).rejects.toMatchObject({ reason: 'rate-limited' })
    triggerEsc()
    expect(signal?.aborted).toBe(true)
    finish([target])
    await expect(pending).rejects.toMatchObject({ reason: 'killed' })
    await expect(cua.listAllowedWindows(cancel.signal)).rejects.toMatchObject({ reason: 'killed' })
    expect(driver.actions).toHaveLength(0)
  })
})

describe('physical desktop coordinates', () => {
  it('round-trips monitors with different scales and negative origins', () => {
    const calibrated = calibrateDisplays([displays[1]!, displays[0]!])
    expect(calibrated).toEqual(displays)
    for (const logical of [{ x: -999.5, y: 20.25 }, { x: -30, y: 112.75 }, { x: 300, y: 400 }]) {
      const point = physicalToLogical(logicalToPhysical(logical, calibrated), calibrated)
      expect(point.x).toBeCloseTo(logical.x, 8)
      expect(point.y).toBeCloseTo(logical.y, 8)
    }
    const right = calibrateDisplays([
      displays[0]!, { physicalBounds: { x: 1920, y: 0, width: 1536, height: 960 }, scaleFactor: 1.5 },
    ])
    expect(logicalToPhysical({ x: 2020, y: 50 }, right)).toEqual({ x: 2070, y: 75 })
    const invalidScale = [{ ...displays[0]!, scaleFactor: -1 }]
    expect(() => logicalToPhysical({ x: 10, y: 10 }, invalidScale)).toThrowError(expect.objectContaining({ code: e31, reason: 'target-denied' }))
  })

  it('maps fixed coordinates across mixed-DPI seams and rejects points in desktop gaps', () => {
    const primary = { physicalBounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }
    const left = { physicalBounds: { x: -1500, y: 120, width: 1500, height: 900 }, scaleFactor: 1.5 }
    const leftLayout = calibrateDisplays([left, primary])
    expect(physicalToLogical({ x: -1350, y: 270 }, leftLayout)).toEqual({ x: -900, y: 220 })
    expect(logicalToPhysical({ x: -100, y: 220 }, leftLayout)).toEqual({ x: -150, y: 270 })
    expect(logicalToPhysical({ x: 0, y: 220 }, leftLayout)).toEqual({ x: 0, y: 220 })
    expect(() => physicalToLogical({ x: -1, y: 119 }, leftLayout)).toThrowError(expect.objectContaining({ code: e31 }))

    const above = { physicalBounds: { x: 300, y: -900, width: 1500, height: 900 }, scaleFactor: 1.5 }
    const aboveLayout = calibrateDisplays([primary, above])
    expect(physicalToLogical({ x: 450, y: -750 }, aboveLayout)).toEqual({ x: 400, y: -500 })
    expect(logicalToPhysical({ x: 500, y: -400 }, aboveLayout)).toEqual({ x: 600, y: -600 })
    expect(logicalToPhysical({ x: 500, y: 0 }, aboveLayout)).toEqual({ x: 500, y: 0 })
    expect(() => logicalToPhysical({ x: 299, y: -1 }, aboveLayout)).toThrowError(expect.objectContaining({ code: e31 }))
  })

  it('accepts an authorized physical pixel and refuses outside, nonfinite or rounded-out pixels', async () => {
    const { cua, arm, driver } = fixture()
    arm()
    expect(await cua.execute(target, { kind: 'click', x: -780, y: 100 })).toEqual({ kind: 'click' })
    expect(driver.actions[0]?.action).toEqual({ kind: 'click', point: { x: -1170, y: 150 } })
    for (const x of [0, Number.NaN, Infinity, -500.1]) {
      await expect(cua.execute(target, { kind: 'click', x, y: 100 })).rejects.toMatchObject({ code: e31, reason: 'target-denied' })
    }
    expect(driver.actions).toHaveLength(1)
  })
})

describe('snapshot and scoped references', () => {
  it('bounds depth, width and text, and redacts a password subtree at the output boundary', async () => {
    const password = { ...node('password', { isPassword: true, name: 'secret-control', children: [node('secret-child')] }), value: 'secret-value' }
    let tall: DriverNode = node('tip')
    for (let i = 0; i < 12; i++) tall = node(`tall-${i}`, { children: [tall], name: 'x'.repeat(800) })
    const driver = new MockDesktopUiaDriver({
      displays, windows: [windowOf(target, [password, tall, ...Array.from({ length: 350 }, (_, index) => node(`wide-${index}`))])],
    })
    const { cua } = controller(driver)
    const result = await snapshot(cua)
    const depth = (row: UiNode): number => 1 + Math.max(0, ...row.children.map(depth))
    expect(result).toMatchObject({ nodeCount: 300, passwordCount: 1, truncated: true })
    expect(depth(result.root)).toBe(8)
    expect(result.root.children[0]).toMatchObject({ name: '', automationId: '', isPassword: true, children: [] })
    expect(result.root.children[1]?.name).toHaveLength(256)
    expect(JSON.stringify(result)).not.toContain('secret-')
  })

  it('resolves a ref against live bounds after movement and invalidates it on the next snapshot', async () => {
    const { cua, arm, driver } = fixture()
    arm()
    const first = await snapshot(cua)
    const ref = first.root.children[0]?.ref ?? ''
    expect(ref).toMatch(/^@snap[a-f0-9]+:e2$/)
    const moved = { ...target, windowBounds: { ...target.windowBounds, x: -1050 } }
    driver.windows = [windowOf(moved, [node('button', { bounds: { x: -990, y: 170, width: 40, height: 40 } })])]
    await cua.execute(target, { kind: 'click', ref })
    expect(driver.actions[0]?.action).toMatchObject({ kind: 'click', point: { x: -970, y: 190 }, element: { id: 'button' } })
    await cua.execute(target, { kind: 'typeText', text: 'text' }, { ref })
    expect(driver.actions[1]?.action).toMatchObject({ kind: 'typeText', element: { id: 'button' } })
    await snapshot(cua)
    await expect(cua.execute(target, { kind: 'click', ref })).rejects.toMatchObject({ code: e31, reason: 'target-denied' })
    expect(driver.actions).toHaveLength(2)
  })

  it('blocks reads, screenshots, writes and keys targeting a password control', async () => {
    const driver = new MockDesktopUiaDriver({
      displays, windows: [windowOf(target, [node('password', { name: 'private text', isPassword: true })], 'password')],
    })
    const { cua, arm } = controller(driver)
    arm()
    const root = await snapshot(cua)
    const ref = root.root.children[0]?.ref ?? ''
    const denied = { code: e31, reason: 'password-control' }
    await expect(cua.execute(target, { kind: 'inspect' }, { ref })).rejects.toMatchObject(denied)
    await expect(cua.execute({ ...target, automationId: 'password' }, { kind: 'inspect' })).rejects.toMatchObject(denied)
    await expect(cua.execute(target, { kind: 'screenshot' })).rejects.toMatchObject(denied)
    await expect(cua.execute(target, { kind: 'typeText', text: 'private input' }, { ref })).rejects.toMatchObject(denied)
    await expect(cua.execute(target, { kind: 'pressKey', key: 'Enter' })).rejects.toMatchObject(denied)
    expect(driver.actions).toHaveLength(0)
    expect(inspect(cua.getAuditLog(), { depth: null })).not.toContain('private input')
  })
})

describe('execution guardrails', () => {
  it('requires both an Esc registration and arming', async () => {
    const { cua, register } = fixture()
    const action = { kind: 'pressKey', key: 'Enter' } as const
    expect(() => cua.arm()).toThrowError(expect.objectContaining({ reason: 'not-armed' }))
    await expect(cua.execute(target, action)).rejects.toMatchObject({ code: e31, reason: 'not-armed' })
    const unregister = register()
    await expect(cua.execute(target, action)).rejects.toMatchObject({ code: e31, reason: 'not-armed' })
    cua.arm()
    await expect(cua.execute(target, action)).resolves.toMatchObject({ kind: 'pressKey' })
    unregister()
    expect(() => cua.rearm()).toThrowError(expect.objectContaining({ reason: 'not-armed' }))
  })

  it('handles Esc within 100ms, aborts the active action, and drops every queued action', async () => {
    const evidence: Array<{ event: string; counts?: unknown }> = []
    const { cua, driver, arm, triggerEsc } = fixture({ trace: (event, counts) => {
      evidence.push({ event, counts })
      if (event === 'kill-applied') throw new Error('simulated diagnostic failure')
    } })
    arm()
    driver.actionDelayMs = 3_000
    const action = { kind: 'pressKey', key: 'Enter' } as const
    const results = Promise.allSettled([
      cua.execute(target, action), cua.execute(target, action), cua.execute(target, action),
    ])
    await expect.poll(() => driver.started).toBe(1)
    const started = performance.now()
    triggerEsc()
    const all = await results
    expect(performance.now() - started).toBeLessThan(100)
    expect(all).toEqual(Array.from({ length: 3 }, () => ({
      status: 'rejected', reason: expect.objectContaining({ code: e31, reason: 'killed' }),
    })))
    await expect(cua.execute(target, action)).rejects.toMatchObject({ reason: 'killed' })
    await expect(cua.execute(target, { kind: 'inspect' })).rejects.toMatchObject({ reason: 'killed' })
    expect(driver.started).toBe(1)
    expect(driver.actions).toHaveLength(0)
    expect(evidence).toContainEqual({ event: 'kill-begin', counts: {
      active: 1, queued: 2, dispatched: 1, settled: 0, cancelled: 0,
    } })
    expect(evidence).toContainEqual({ event: 'kill-applied', counts: {
      active: 1, queued: 0, dispatched: 1, settled: 0, cancelled: 3,
    } })
    expect(evidence.filter(row => row.event === 'native-dispatch')).toHaveLength(1)
    cua.reset()
    await expect(cua.execute(target, action)).rejects.toMatchObject({ reason: 'not-armed' })
    driver.actionDelayMs = 0
    cua.rearm()
    await expect(cua.execute(target, action)).resolves.toMatchObject({ kind: 'pressKey' })
    expect(driver.actions).toHaveLength(1)
  })

  it('drops armed work and cannot rearm after the owner IPC disconnects', async () => {
    const index = new URL('../src/index.ts', import.meta.url).href
    const fixture = new URL('./fixture.ts', import.meta.url).href
    const script = [
      'import { DesktopCuaController, MockDesktopUiaDriver } from ' + JSON.stringify(index),
      'import { displays, target, windowOf } from ' + JSON.stringify(fixture),
      'const driver = new MockDesktopUiaDriver({ displays, windows: [windowOf()], actionDelayMs: 6000 })',
      'const cua = new DesktopCuaController({ driver, allow: [target] })',
      'cua.registerKillSwitch(() => () => {}); cua.arm()',
      'const action = {kind:"pressKey",key:"Enter"}',
      'const all = Promise.allSettled([cua.execute(target, action), cua.execute(target, action)])',
      'while (driver.started === 0) await new Promise(r => setTimeout(r, 10))',
      'process.send("started")',
      'const result = await all',
      'try { cua.rearm(); process.exitCode = 3 } catch (error) { if (error.reason !== "not-armed") process.exitCode = 4 }',
      'if (driver.started !== 1 || driver.actions.length !== 0 || result.some(x => x.status !== "rejected" || x.reason.reason !== "killed")) process.exitCode = 5',
    ].join('\n')
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const exited = once(child, 'exit')
    let errors = ''
    child.stderr?.on('data', chunk => { errors = (errors + String(chunk)).slice(-2000) })
    const ready = once(child, 'message', { signal: AbortSignal.timeout(4000) })
    try {
      const [message] = await Promise.race([ready, exited])
      expect(message).toBe('started')
      child.disconnect()
      await expect(exited, errors).resolves.toEqual([0, null])
    } finally {
      if (child.exitCode === null) child.kill()
    }
  }, 7000)

  it('matches process names without case or executable suffix and rejects unknown windows and unsafe keys', async () => {
    const { cua, driver, arm } = fixture()
    arm()
    await expect(cua.execute({ ...target, processName: 'eDiToR' }, { kind: 'pressKey', key: 'Enter' })).resolves.toMatchObject({ kind: 'pressKey' })
    for (const forbidden of [
      { ...target, windowHandle: '43' },
      { ...target, windowTitle: 'other title' },
      { ...target, processName: 'EDITOR.exe.exe' },
      { ...target, processName: 'C:\\temp\\EDITOR.exe' },
      { ...target, processName: '' },
    ]) {
      await expect(cua.execute(forbidden, { kind: 'pressKey', key: 'Enter' })).rejects.toMatchObject({ code: e31, reason: 'target-denied' })
    }
    await expect(cua.execute(target, { kind: 'pressKey', key: 'Win+r' })).rejects.toMatchObject({ reason: 'target-denied' })
    expect(driver.actions).toHaveLength(1)
  })

  it.each([
    ['1PASSWORD.EXE', 'Vault', 'target-denied'],
    ['Bitwarden.exe', 'Vault', 'target-denied'],
    ['keepassxc.exe', 'Vault', 'target-denied'],
    ['editor.exe', 'Online Banking', 'target-denied'],
    ['Consent.Exe', 'Prompt', 'secure-desktop'],
    ['LogonUI.EXE', 'Login', 'secure-desktop'],
    ['winlogon.exe', 'Session', 'secure-desktop'],
    ['editor.exe', 'Windows Security', 'secure-desktop'],
  ])('rejects protected process %s with title %s even when allowlisted', async (processName, windowTitle, reason) => {
    const window = { ...target, processName, windowTitle }
    const driver = new MockDesktopUiaDriver({ displays, windows: [windowOf(window)] })
    const { cua, arm } = controller(driver, { allow: [{ windowHandle: '42' }] })
    arm()
    await expect(cua.execute(window, { kind: 'pressKey', key: 'Enter' })).rejects.toMatchObject({ code: e31, reason })
    expect(driver.started).toBe(0)
  })

  it('blocks a secure desktop and foreground changes between audit and dispatch', async () => {
    const another = { ...target, windowHandle: '43', windowTitle: 'Other window', processId: 102 }
    class FocusChange extends MockDesktopUiaDriver {
      override async screenshot(...args: Parameters<MockDesktopUiaDriver['screenshot']>) {
        const result = await super.screenshot(...args)
        this.foregroundHandle = another.windowHandle
        return result
      }
    }
    const driver = new FocusChange({ windows: [windowOf(), windowOf(another)], displays })
    const { cua, arm } = controller(driver, { allow: [{ processName: 'editor' }] })
    arm()
    driver.secureDesktop = true
    await expect(cua.execute(target, { kind: 'pressKey', key: 'Enter' })).rejects.toMatchObject({ code: e31, reason: 'secure-desktop' })
    driver.secureDesktop = false
    await expect(cua.execute(target, { kind: 'typeText', text: 'should not type' })).rejects.toMatchObject({ code: e31, reason: 'target-denied' })
    expect(driver.started).toBe(0)
  })

  it('requires a single-use approval for exactly the proposed tainted action', async () => {
    const { cua, driver, arm } = fixture()
    arm()
    const command = { kind: 'typeText', text: 'human approved text' } as const
    expect(await cua.guard(target, command, { tainted: true })).toEqual({ decision: 'require-approval', reason: 'tainted-context' })
    await expect(cua.execute(target, command, { tainted: true })).rejects.toMatchObject({ code: e31, reason: 'tainted-context' })
    const approvalToken = cua.grantApproval(target, command)
    const context = { tainted: true, approvalToken }
    await expect(cua.execute(target, { ...command, text: 'changed' }, context)).rejects.toMatchObject({ reason: 'tainted-context' })
    await expect(cua.execute(target, command, context)).resolves.toMatchObject({ kind: 'typeText' })
    await expect(cua.execute(target, command, context)).rejects.toMatchObject({ reason: 'tainted-context' })
    expect(driver.actions).toHaveLength(1)
  })

  it('enforces an interval and window quota and records only text length and screenshot digests', async () => {
    let now = 0
    const { cua, arm, driver } = fixture({ now: () => now, minIntervalMs: 10, windowMs: 100, maxActions: 2 })
    arm()
    const text = 'never serialize this!'
    const action = { kind: 'typeText', text } as const
    await cua.execute(target, action)
    await expect(cua.execute(target, action)).rejects.toMatchObject({ code: e31, reason: 'rate-limited' })
    now = 10
    await cua.execute(target, action)
    now = 70
    await expect(cua.execute(target, action)).rejects.toMatchObject({ code: e31, reason: 'rate-limited' })
    now = 110
    await cua.execute(target, action)
    expect(driver.actions).toHaveLength(3)
    const entries = cua.getAuditLog()
    expect(entries[0]).toMatchObject({
      kind: 'typeText', textLength: text.length, decision: { decision: 'allow' }, windowHandle: '42',
      before: { nodeCount: 2, screenshotSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      after: { nodeCount: 2, screenshotSha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    })
    expect(JSON.stringify(entries)).not.toContain(text)
  })
})
