import { defineConfig } from 'tsdown'

/**
 * Bundle the pure-client desktop shell & React renderer surface without Node or Host internals.
 */
export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'browser',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: {
    neverBundle: ['react', 'react-dom', 'react/jsx-runtime', '@tzs/contracts', '@tzs/panel'],
  },
})
