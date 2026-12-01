import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const DESKTOP_DIR = import.meta.dirname
const REPO_ROOT = resolve(DESKTOP_DIR, '../..')

export default defineConfig({
  root: resolve(DESKTOP_DIR, 'renderer'),
  base: './',
  resolve: {
    alias: {
      '@tzs/panel': resolve(REPO_ROOT, 'packages/client/panel/src/index.ts'),
      '@tzs/contracts': resolve(REPO_ROOT, 'packages/orchestration/contracts/src/index.ts'),
      '@tzs/error': resolve(REPO_ROOT, 'packages/platform/error/src/index.ts'),
    },
  },
  build: {
    outDir: resolve(DESKTOP_DIR, 'dist-renderer'),
    emptyOutDir: true,
    sourcemap: false,
    target: 'chrome134',
  },
})
