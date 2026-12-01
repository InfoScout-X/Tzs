import { defineConfig } from 'tsdown'

/**
 * Bundle the compiled desktop host entry (`lib/types/index.js`) into the
 * executable artifact `lib/index.js` spawned by the Electron Shell (`§8.13`).
 */
export default defineConfig({
  entry: ['lib/types/index.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
