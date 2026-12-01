import { globSync } from 'node:fs'
import { defineConfig } from 'tsdown'
import { workspacePackageGlobs } from './scripts/workspace-package-globs.ts'

/**
 * The ordinary workspace build consumes the JavaScript that the Host TypeScript
 * project emitted under `lib/types`. Vendor packages with a package-local
 * tsdown config (loader, logger-console, schemastery) override this shape for
 * their published entries; every other package takes this workspace pass.
 */
const packages = workspacePackageGlobs(globSync(['vendor/*/package.json', 'packages/*/*/package.json']))
  .filter(directory => directory !== 'packages/test-support/client-runtime') // Source-only Vitest fixtures.

export default defineConfig({
  workspace: [...packages, 'apps/cli', 'apps/desktop', 'apps/desktop-host'],
  entry: ['lib/types/{index,startup}.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
