/**
 * Desktop-acceptance lane: specs that drive a real Electron window.
 *
 * Kept out of `vitest.e2e.config.ts` on purpose. That lane runs on both CI
 * platforms, and no CI runner has an Electron runtime installed, so a real
 * window there fails for a missing binary rather than for a product defect.
 * `*.desktop.spec.ts` therefore has its own include, and the specs themselves
 * refuse to run with a message naming the missing artifact.
 *
 * Run it with `pnpm test:desktop` after `pnpm run build:desktop-electron`, and
 * point `TZS_ELECTRON_PATH` at a directory holding `electron.exe`.
 */
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defaultParallelism } from './scripts/parallelism.ts'
import { standardDecoratorPlugin } from './vitest.shared.ts'

export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['apps/*/tests/**/*.desktop.spec.ts'],
    exclude: ['**/node_modules/**', '**/lib/**'],
    passWithNoTests: false,
    environment: 'node',
    pool: 'forks',
    // One real window at a time: each case owns a state dir, a port, and an SQLite file.
    maxWorkers: defaultParallelism(process.env, undefined, 1),
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
})
