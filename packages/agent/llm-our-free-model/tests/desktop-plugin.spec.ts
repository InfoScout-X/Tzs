// reuse-exempt: Verify the packaged OFM entry retains state, sealing policy, and route disposal.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@tzs/cordis'
import type { OsSealBackend } from '@tzs/contracts'
import { LlmService } from '@tzs/llm'
import { expect, it, vi } from 'vitest'
import { ALL_OUR_FREE_MODEL_ROUTES, providerPlugin } from '../src/index.ts'

it('uses the existing pool directory, mounts all routes, and never weakens strict sealing', async () => {
  const llmRootDir = await mkdtemp(join(tmpdir(), 'tzs-ofm-plugin-'))
  const ctx = new Context()
  try {
    const seal = vi.fn(async () => { throw new Error('unexpected seal call') })
    const sealer: OsSealBackend = {
      kind: 'unavailable',
      isAvailable: async () => false,
      seal,
      unseal: async () => { throw new Error('unexpected unseal call') },
    }
    await ctx.plugin(LlmService)
    const { plugin, pool } = await providerPlugin.activate({ llmRootDir, sealer, sealPolicyMode: 'strict' })
    expect(pool.statePath).toBe(join(llmRootDir, 'our-free-model', 'channel-pack', 'state.json'))
    expect(ctx.llm.listProviders()).toEqual([])
    const fiber = await ctx.plugin(plugin)
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual([...ALL_OUR_FREE_MODEL_ROUTES].sort())
    await fiber.dispose()
    expect(ctx.llm.listProviders()).toEqual([])

    await expect(pool.addAccount({
      id: 'fixture-account',
      provider: 'qoder',
      credential: { token: 'fixture-token' },
    })).rejects.toThrow()
    expect(seal).not.toHaveBeenCalled()
    expect(pool.listAccountsByProvider('qoder')).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    await rm(llmRootDir, { recursive: true, force: true })
  }
})
