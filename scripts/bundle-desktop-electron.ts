/**
 * Build the complete Electron desktop artifacts:
 * 1. Self-contained Host runtime (`apps/desktop/dist-runtime/primary-runtime/index.mjs`)
 * 2. Electron Main & Preload CJS bundles (`apps/desktop/dist-electron/{main,preload}.cjs`)
 * 3. Static React Renderer bundle (`apps/desktop/dist-renderer/`) via Vite
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { build as esbuild } from 'esbuild'
import { build as viteBuild } from 'vite'
import { bundleDesktopHost } from './bundle-desktop-host.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const DESKTOP_DIR = resolve(REPO_ROOT, 'apps/desktop')
const ELECTRON_OUT_DIR = resolve(DESKTOP_DIR, 'dist-electron')

export async function buildDesktopElectronArtifacts(): Promise<void> {
  // 1. Bundle standalone self-contained Host runtime
  await bundleDesktopHost()

  // 2. Bundle Electron main + preload scripts as CJS with `electron` external
  mkdirSync(ELECTRON_OUT_DIR, { recursive: true })
  await Promise.all([
    esbuild({
      entryPoints: [resolve(DESKTOP_DIR, 'electron/main.ts')],
      outfile: resolve(ELECTRON_OUT_DIR, 'main.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['electron'],
      loader: { '.css': 'text' },
      logLevel: 'info',
    }),
    esbuild({
      entryPoints: [resolve(DESKTOP_DIR, 'electron/preload.ts')],
      outfile: resolve(ELECTRON_OUT_DIR, 'preload.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['electron'],
      logLevel: 'info',
    }),
  ])

  // 3. Build static React Renderer fallback bundle with Vite
  await viteBuild({
    configFile: resolve(DESKTOP_DIR, 'vite.config.ts'),
  })

  // 4. Build primary `@tzs/web-frontend` DSH-grade SPA bundle into `apps/web/dist`
  const webDir = resolve(REPO_ROOT, 'apps/web')
  const webBuild = spawnSync(process.execPath, [resolve(webDir, 'scripts/build-web.mjs')], {
    cwd: webDir,
    stdio: 'inherit',
  })
  if (webBuild.error !== undefined) throw webBuild.error
  if ((webBuild.status ?? 1) !== 0) {
    throw new Error(`@tzs/web-frontend Vite build failed with exit code ${String(webBuild.status)}`)
  }
  const webIndex = resolve(webDir, 'dist/index.html')
  if (!existsSync(webIndex)) {
    throw new Error(`@tzs/web-frontend build did not emit ${webIndex}`)
  }

  console.log('bundle-desktop-electron: all Electron main, preload, renderer, web-dist, and host artifacts built')
}

if (import.meta.main) {
  await buildDesktopElectronArtifacts()
}
