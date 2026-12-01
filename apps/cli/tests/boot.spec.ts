/**
 * M0 acceptance: the repository profile boots through the real Loader, the
 * `echo` row activates, effects dispose in reverse order, and a volatile
 * config commit reaches the live plugin without restarting it.
 * @module @tzs/cli/tests/boot
 */

import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { boot } from '@tzs/app-boot'
// Loads the `echo` service declaration; without it `ctx.get('echo')` is untyped.
import type { EchoService } from '@tzs/echo'
import { Context, FiberState, type Plugin } from '@tzs/cordis'

const CONFIG_PATH = fileURLToPath(new URL('../../../profiles/cordis.yml', import.meta.url))

const booted: Context[] = []

afterEach(async () => {
  for (const ctx of booted.splice(0)) await ctx.fiber.dispose()
})

async function bootProfile(): Promise<Context> {
  const ctx = await boot('tzs', CONFIG_PATH)
  booted.push(ctx)
  return ctx
}

/** Resolve the echo service, failing the test when the plugin did not activate. */
function echoOf(ctx: Context): EchoService {
  const echo = ctx.get('echo')
  if (echo === undefined) throw new Error('the echo service is not registered')
  return echo
}

describe('M0 acceptance', () => {
  it('loads the profile and activates the echo entry', async () => {
    const ctx = await bootProfile()
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)
    const echo = echoOf(ctx)
    expect(echo.send('hello')).toEqual({ text: 'boot: hello', seq: 0 })
    expect(echo.received).toEqual([{ text: 'boot: hello', seq: 0 }])
  })

  it('runs effect disposers in reverse registration order on dispose', async () => {
    const ctx = new Context()
    const order: string[] = []
    const probe: Plugin.Object = {
      name: 'probe',
      apply(probeCtx) {
        probeCtx.effect(() => () => void order.push('first'), 'probe: first')
        probeCtx.effect(() => () => void order.push('second'), 'probe: second')
        probeCtx.effect(() => () => void order.push('third'), 'probe: third')
      },
    }
    const fiber = await ctx.plugin(probe)
    expect(order).toEqual([])
    await fiber.dispose()
    expect(order).toEqual(['third', 'second', 'first'])
    expect(fiber.state).toBe(FiberState.DISPOSED)
  })

  it('commits a volatile config value without restarting the plugin', async () => {
    const ctx = await bootProfile()
    const loader = ctx.get('loader')
    if (loader === undefined) throw new Error('the loader service is not registered')
    const entry = [...loader.entries()].find(row => row.options.id === 'echo')
    if (entry === undefined) throw new Error('the echo entry is not composed')
    const echo = echoOf(ctx)
    expect(echo.label).toBe('boot')
    echo.send('before')

    await entry.update({ config: { label: 'live', capacity: 8 } })

    // A restart would clear `records` and reset `seq`; both survive here.
    expect(echo.label).toBe('live')
    expect(echo.send('after')).toEqual({ text: 'live: after', seq: 1 })
    expect(echo.received.map(record => record.text)).toEqual(['boot: before', 'live: after'])
    expect(ctx.fiber.state).toBe(FiberState.ACTIVE)
  })
})
