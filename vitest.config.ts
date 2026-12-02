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

const heavyIo = [
  'packages/orchestration/api/tests/full-acceptance.spec.ts',
  'packages/agent/agent-loop/tests/s7-browser-use-and-lsp.spec.ts',
  'packages/agent/agent-loop/tests/s5-security-and-sandbox.spec.ts',
  'packages/orchestration/worker-runtime/tests/coding-agent.spec.ts',
  'apps/desktop-host/tests/s13-compaction-wired.spec.ts',
  'apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts',
  'apps/desktop-host/tests/s18-integrated-runtime.spec.ts',
  'packages/platform/compat/tests/bundle-installer.spec.ts',
  'packages/orchestration/api/tests/bundles-api.spec.ts',
]

// Contract, conformance and e2e run under their own configs.
const exclude = ['**/node_modules/**', '**/lib/**', '**/*.contract.spec.ts', '**/*.conformance.spec.ts', '**/*.e2e.spec.ts']

export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          sequence: { groupOrder: 0 },
          include: [
            'packages/*/*/tests/**/*.spec.ts',
            'packages/*/*/tests/**/*.spec.tsx',
            'packages/*/*/src/**/*.spec.ts',
            'apps/*/tests/**/*.spec.ts',
            'apps/*/tests/**/*.spec.tsx',
            'scripts/**/*.spec.ts',
            'mods/tzs-ponytail/tests/mode.spec.ts',
          ],
          exclude: [...exclude, ...heavyIo],
        },
      },
      {
        extends: true,
        test: {
          name: 'heavy-io',
          include: heavyIo,
          exclude,
          // Isolate durable writes and child processes from the unit pool and from each other.
          sequence: { groupOrder: 1 },
          fileParallelism: false,
        },
      },
    ],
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
