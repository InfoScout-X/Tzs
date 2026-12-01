import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defaultParallelism } from './scripts/parallelism.ts'
import { standardDecoratorPlugin } from './vitest.shared.ts'

/**
 * Conformance lane. These specs boot a real composition through the Loader and
 * observe it converge — mount, unload, hot config, restart — instead of calling
 * one function in isolation.
 *
 * They run apart from the unit lane because they mutate shared filesystem
 * state (profile scratch trees) and because a failure here means "the
 * composition contract broke", not "a function returned the wrong value".
 */
export default defineConfig({
  // Source-graph resolution: a second cordis loaded from `lib/` would be a
  // second module singleton, and Cordis identity is object identity.
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: [
      'packages/*/*/tests/**/*.conformance.spec.ts',
      'apps/*/tests/**/*.conformance.spec.ts',
    ],
    exclude: ['**/node_modules/**', '**/lib/**'],
    passWithNoTests: true,
    environment: 'node',
    pool: 'forks',
    maxWorkers: defaultParallelism(process.env, undefined, 4),
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
