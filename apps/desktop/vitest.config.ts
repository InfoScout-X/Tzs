import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'

export default defineConfig({
  plugins: [tsconfigPaths({ projects: [resolve(import.meta.dirname, '../../tsconfig.base.json')] })],
  test: {
    include: ['apps/desktop/tests/**/*.spec.{ts,tsx}'],
    environment: 'node',
    pool: 'forks',
  },
})
