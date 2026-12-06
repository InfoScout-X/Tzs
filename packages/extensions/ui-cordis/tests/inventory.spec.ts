// 复用形态: F4 | 来源: packages/api/gateway/tests/capabilities.client.spec.ts 的可用性负/正例
import { describe, expect, it, vi } from 'vitest'
import { CordisInventoryUnavailable, createCordisInventory } from '../src/client/inventory.ts'

describe('Cordis inventory availability', () => {
  it('distinguishes unavailable from a successful empty inventory and clears it after reconnect', async () => {
    const reportError = vi.fn()
    const read = vi.fn().mockRejectedValueOnce(new CordisInventoryUnavailable('not mounted')).mockResolvedValue([])
    const inventory = createCordisInventory({
      inventory: read,
      stop: async () => ({ ok: true }),
      remove: async () => ({ ok: true }),
    }, reportError)
    inventory.refresh()
    await expect.poll(() => inventory.getSnapshot().unavailable).toBe(true)
    expect(inventory.getSnapshot().read).toBe(false)
    expect(reportError).not.toHaveBeenCalled()
    inventory.reset()
    inventory.refresh()
    await expect.poll(() => inventory.getSnapshot().read).toBe(true)
    expect(inventory.getSnapshot().unavailable).toBeUndefined()
    expect(inventory.getSnapshot().rows).toEqual([])
    expect(read).toHaveBeenCalledTimes(2)
  })
})
