import { defineConfig } from 'tsdown'

/**
 * The launcher publishes two entries rather than the workspace default
 * `index`/`startup` pair: `bin.js` is the executable surface, and
 * `profile-boot.js` is the importable one that tests and hosts drive.
 */
export default defineConfig({
  entry: ['lib/types/bin.js', 'lib/types/profile-boot.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
