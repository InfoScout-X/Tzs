import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defaultParallelism } from './scripts/parallelism.ts'
import { standardDecoratorPlugin } from './vitest.shared.ts'

/**
 * Contract lane. These specs pin published surface — vendored Cordis contracts,
 * the persistence format, plugin conformance — rather than unit behaviour, so
 * they run separately from the unit lane and a failure names a broken contract
 * instead of a broken function.
 */
export default defineConfig({
  // Resolution must go through the source graph, never a built `lib/`: a second
  // copy of cordis would be a second module singleton.
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: [
      'packages/*/*/tests/**/*.contract.spec.ts',
      'apps/*/tests/**/*.contract.spec.ts',
    ],
    exclude: ['**/node_modules/**', '**/lib/**'],
    passWithNoTests: true,
    environment: 'node',
    pool: 'forks',
    maxWorkers: defaultParallelism(process.env, undefined, 8),
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
