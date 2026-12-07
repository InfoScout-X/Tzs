// reuse-exempt: Verify the packaged WorkBuddy entry reuses the legacy pools and unloads all routes.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@tzs/cordis'
import { LlmService } from '@tzs/llm'
import { expect, it } from 'vitest'
import { providerPlugin, WorkBuddyAccountPool } from '../src/index.ts'

it('mounts and unmounts both routes without relocating the legacy pools', async () => {
  const llmRootDir = await mkdtemp(join(tmpdir(), 'tzs-workbuddy-plugin-'))
  const ctx = new Context()
  try {
    await ctx.plugin(LlmService)
    const { plugin } = providerPlugin.activate({ llmRootDir })
    expect(ctx.llm.listProviders()).toEqual([])
    const fiber = await ctx.plugin(plugin, {})
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual(['workbuddy', 'workbuddy-global'])
    await fiber.dispose()
    expect(ctx.llm.listProviders()).toEqual([])

    const legacyPool = new WorkBuddyAccountPool({ region: 'cn', stateDir: join(llmRootDir, 'workbuddy') })
    const seeded = await legacyPool.addAccount({
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      expiresAtMs: Date.now() + 3600_000,
      domain: 'codebuddy.cn',
      uid: 'fixture-user',
    })
    const { cnPool, globalPool } = providerPlugin.activate({ llmRootDir })
    expect((await cnPool.listAccounts()).map(account => account.id)).toContain(seeded.id)
    expect(await globalPool.listAccounts()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    await rm(llmRootDir, { recursive: true, force: true })
  }
})
