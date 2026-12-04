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

/**
 * The browser integration spec that gets the machine to itself.
 *
 * The desktop-host and orchestration suites used to be parked here too, in a single-worker
 * group. Vitest runs groups strictly one after another, so those nine files cost their full
 * duration in single-core time at the tail of every run — 62 s measured on the 2-core CI
 * runner, one core idle throughout. They isolate scratch space with `mkdtemp`/`tmpdir`, none
 * binds a fixed port, and the one `PATH` shim is per-process and restored, so they can share
 * the unit pool. This one launches a real Chromium and keeps its own group.
 */
const browserIo = ['packages/agent/agent-loop/tests/s7-browser-use-and-lsp.spec.ts']
// Keep the actual wall-clock/RSS budget assertions, without unrelated worker contention.
const archivePerformance = ['packages/session-query/session-paged-reader/tests/paged-reader.spec.ts']

// Contract, conformance and e2e run under their own configs.
// `*.desktop.spec.ts` needs a local Electron and its own config (vitest.desktop.config.ts); never run it here.
const exclude = [
  '**/node_modules/**', '**/lib/**', '**/*.contract.spec.ts', '**/*.conformance.spec.ts', '**/*.e2e.spec.ts',
  '**/*.desktop.spec.ts',
]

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
          exclude: [...exclude, ...browserIo, ...archivePerformance],
        },
      },
      {
        extends: true,
        test: {
          name: 'browser-io',
          include: browserIo,
          exclude,
          sequence: { groupOrder: 1 },
          fileParallelism: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'archive-performance',
          include: archivePerformance,
          exclude,
          sequence: { groupOrder: 2 },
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
