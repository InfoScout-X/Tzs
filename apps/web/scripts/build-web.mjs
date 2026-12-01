/**
 * Runs Vite production build for `@tzs/web-frontend` with single-threaded Rayon/Tokio
 * workers on Windows to avoid Rolldown multi-thread teardown access violations (`0xC0000005`).
 */

import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const require = createRequire(import.meta.url)
const vitePkgPath = require.resolve('vite/package.json', { paths: [webDir] })
const viteBin = resolve(dirname(vitePkgPath), 'bin/vite.js')

const result = spawnSync(process.execPath, [viteBin, 'build'], {
  cwd: webDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    RAYON_NUM_THREADS: '1',
    TOKIO_WORKER_THREADS: '1',
  },
})

if (result.error !== undefined) {
  throw result.error
}
if (result.status !== 0) process.exit(result.status ?? 1)

const packagePaths = JSON.parse(readFileSync(resolve(webDir, 'client-packages.json'), 'utf8'))
const staging = resolve(webDir, 'dist/.client-packages')
const names = new Set()
for (const path of packagePaths) {
  const source = resolve(webDir, '../../packages', path)
  const manifestPath = resolve(source, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!/^@tzs\/[a-z0-9-]+$/.test(manifest.name) || names.has(manifest.name)) {
    throw new Error(`Invalid or duplicate client package name: ${manifest.name}`)
  }
  names.add(manifest.name)
  const target = resolve(staging, manifest.name)
  mkdirSync(resolve(target, 'lib'), { recursive: true })
  cpSync(manifestPath, resolve(target, 'package.json'))
  const paths = readdirSync(resolve(source, 'lib'))
  if (!paths.includes('client.js')) throw new Error(`Missing built client.js for ${manifest.name}`)
  for (const file of paths) {
    if (file !== 'assets' && (!/^client(?:\.[a-zA-Z0-9._-]+)?\.js(?:\.map)?$/.test(file) || /^client\.node\./.test(file))) continue
    cpSync(resolve(source, 'lib', file), resolve(target, 'lib', file), { recursive: file === 'assets' })
  }
}
writeFileSync(resolve(staging, 'index.json'), JSON.stringify([...names]))
