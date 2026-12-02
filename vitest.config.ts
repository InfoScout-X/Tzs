/**
 * Unit-lane Vitest configuration.
 *
 * The tsconfig-paths plugin resolves every workspace import to `src`, never to a
 * built `lib/`: a second copy of cordis loaded from `lib/` would be a second
 * module singleton, and Cordis identity is object identity.
 */
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defaultParallelism, LOCAL_TEST_PARALLELISM_CAP } from './scripts/parallelism.ts'
import { standardDecoratorPlugin } from './vitest.shared.ts'

export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    // `.spec.tsx` is spelled out separately: the panel's components are the only things in the
    // workspace that need JSX, and a glob ending in `.ts` silently skips them.
    include: [
      'packages/*/*/tests/**/*.spec.ts',
      'packages/*/*/tests/**/*.spec.tsx',
      'packages/*/*/src/**/*.spec.ts',
      'apps/*/tests/**/*.spec.ts',
      'apps/*/tests/**/*.spec.tsx',
      'scripts/**/*.spec.ts',
      // `mods/` sits outside the pnpm workspace, so no workspace glob reaches it.
      'mods/tzs-ponytail/tests/mode.spec.ts',
    ],
    // The contract, conformance and e2e lanes own these; running them here too
    // would report one broken contract twice, would let a real-composition boot
    // race the unit lane's shared scratch trees, and would spawn child Hosts
    // from inside the unit lane.
    exclude: ['**/node_modules/**', '**/lib/**', '**/*.contract.spec.ts', '**/*.conformance.spec.ts', '**/*.e2e.spec.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: defaultParallelism(process.env, undefined, LOCAL_TEST_PARALLELISM_CAP),
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Vitest polls for one second by default. Several suites poll a turn that includes a real
    // compaction pass, which takes seconds on a shared 2-core CI runner and milliseconds on a
    // developer machine; the default turned a slow host into a fake assertion failure.
    expect: { poll: { timeout: 15_000, interval: 100 } },
  },
})
