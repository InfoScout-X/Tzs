/**
 * 复用形态: F4 | 来源: vitest.config.ts:20-31
 * 同步: 照根 lane 的 plugins/pool/timeout 抄了一份，只把 include 收窄到本 mod
 * sync-upstream: no
 *
 * `mods/` sits outside the pnpm workspace, so the root `vitest.config.ts` globs
 * never reach it. This lane is the smallest way to make the mod's spec runnable
 * without touching the root config while S17 is in flight:
 *
 *   node node_modules/vitest/vitest.mjs run --config mods/tzs-ponytail/vitest.config.ts
 *
 * When S19.2 adds `mods/tzs-ponytail/tests/mode.spec.ts` to the root include
 * list, delete this file.
 */
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { standardDecoratorPlugin } from '../../vitest.shared.ts'

export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['mods/tzs-ponytail/tests/**/*.spec.ts'],
    exclude: ['**/node_modules/**', '**/lib/**'],
    environment: 'node',
    pool: 'forks',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
