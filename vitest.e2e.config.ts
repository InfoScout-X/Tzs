/**
 * End-to-end lane: start the real `tzs` binary in a child process and talk to
 * it from the outside.
 *
 * Every other lane runs inside the process under test — it can reach a service
 * object, so it can observe state a user cannot. This lane only sees argv,
 * stdout, stderr and the exit code, which is what an operator sees. That
 * asymmetry is the point: it catches a composition that boots but cannot be
 * launched, and a launcher that exits 0 while reporting failure.
 *
 * The lane runs the built artifacts (`apps/cli/lib/bin.js`), so it depends on
 * `pnpm build` having run. A missing artifact is reported as such instead of
 * being silently skipped.
 */
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defaultParallelism } from './scripts/parallelism.ts'
import { standardDecoratorPlugin } from './vitest.shared.ts'

export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ['./tsconfig.base.json'] })],
  test: {
    include: ['apps/*/tests/**/*.e2e.spec.ts', 'packages/*/*/tests/**/*.e2e.spec.ts'],
    exclude: ['**/node_modules/**', '**/lib/**'],
    passWithNoTests: true,
    environment: 'node',
    pool: 'forks',
    // Each case spawns a real Host process; keep the machine from thrashing.
    maxWorkers: defaultParallelism(process.env, undefined, 4),
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})
