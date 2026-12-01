/**
 * Loopback static SPA + `/modules/*` client plugin bundle server for `@tzs/desktop-host`.
 *
 * Serves the built `@tzs/web-frontend` (`apps/web/dist`) directly on the Host's loopback
 * HTTP origin alongside `/api/v1/*`, injects `window.__TZS_BOOT__` (without secrets), and
 * exposes registered DSH-compatible plugin client bundles under `/modules/<pluginId>/*`.
 * @module @tzs/desktop-host/web-frontend
 */

import { existsSync, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ClientModuleRegistry, bootInjections } from '@tzs/client-modules'
import { Context } from '@tzs/cordis'
import { renderIndexInjections } from '@tzs/host-webserver'

/** Descriptor for one plugin client bundle mountable under `/modules/<id>/client.js`. */
export interface ClientModuleRegistration {
  readonly id: string
  readonly name: string
  readonly entryPath: string
  readonly rootDir: string
  readonly enabled: boolean
}

/** Configuration for {@link createWebFrontendHandler}. */
export interface WebFrontendOptions {
  readonly webDistDir: string
  readonly version: string
  readonly build: string
  readonly getClientModules?: () => readonly ClientModuleRegistration[]
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
}

function contentTypeFor(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function isContained(rootDir: string, targetPath: string): boolean {
  const offset = relative(rootDir, targetPath)
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`)
}

function escapeBootJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

async function sendFile(
  response: ServerResponse,
  filePath: string,
  cacheControl: string,
  headOnly: boolean,
): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    const body = await readFile(filePath)
    response.writeHead(200, {
      'content-type': contentTypeFor(filePath),
      'content-length': String(body.byteLength),
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
    })
    if (headOnly) response.end()
    else response.end(body)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the static `web-dist` directory automatically when `--web-dist` is not explicitly passed.
 * Checks packaged `resources/web-dist` next to `primary-runtime/index.mjs`, then workspace `apps/web/dist`.
 */
export function resolveDefaultWebDistDir(moduleDir: string): string | undefined {
  const candidates = [
    resolve(moduleDir, '../web-dist'),
    resolve(moduleDir, '../../web-dist'),
    resolve(moduleDir, '../../web/dist'),
    resolve(moduleDir, '../../../apps/web/dist'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) {
      return dir
    }
  }
  return undefined
}

/**
 * Create a fallback HTTP handler serving the built Vite SPA and `/modules/*` plugin bundles.
 */
export function createWebFrontendHandler(
  options: WebFrontendOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const rootDir = resolve(options.webDistDir)
  const indexPath = join(rootDir, 'index.html')
  const staging = join(rootDir, '.client-packages')
  const rosterPath = join(staging, 'index.json')
  let modules: ClientModuleRegistry | undefined
  if (existsSync(rosterPath)) {
    const names: unknown = JSON.parse(readFileSync(rosterPath, 'utf8'))
    if (!Array.isArray(names) || !names.every((name): name is string =>
      typeof name === 'string' && /^@tzs\/[a-z0-9-]+$/.test(name))) {
      throw new Error('Invalid packaged client roster')
    }
    modules = new ClientModuleRegistry(new Context(), {
      manifests: names.map((name) => join(staging, name, 'package.json')),
      release: { version: options.version, commit: options.build },
    })
  }

  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const method = (request.method ?? 'GET').toUpperCase()
    const rawUrl = request.url ?? '/'
    const rawPathname = rawUrl.split('?', 1)[0] ?? '/'
    if (modules !== undefined && (rawPathname === '/plugins' || rawPathname.startsWith('/plugins/'))) {
      const etag = request.headers['if-none-match']
      const resource = await modules.fetchBundle(new Request(new URL(rawUrl, 'http://127.0.0.1'), {
        method,
        ...(etag === undefined ? {} : { headers: { 'if-none-match': etag } }),
      }))
      response.writeHead(resource.status, Object.fromEntries(resource.headers))
      if (resource.body === null) response.end()
      else await pipeline(resource.body, response)
      return true
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return false
    }
    const headOnly = method === 'HEAD'
    let pathname: string
    try {
      pathname = decodeURIComponent(rawPathname)
    } catch {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('Bad Request')
      return true
    }

    // 1. Dynamic external plugin module bundles: `/modules/<pluginId>/<relPath>`
    if (pathname.startsWith('/modules/')) {
      const rest = pathname.slice('/modules/'.length)
      const slash = rest.indexOf('/')
      const pluginId = slash === -1 ? rest : rest.slice(0, slash)
      const rel = slash === -1 ? 'client.js' : rest.slice(slash + 1)
      const modules = options.getClientModules?.() ?? []
      const match = modules.find((m) => m.id === pluginId && m.enabled)
      if (match === undefined) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Module not found')
        return true
      }
      const target = rel === 'client.js' || rel === '' ? resolve(match.entryPath) : resolve(match.rootDir, rel)
      if (!isContained(match.rootDir, target)) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Forbidden')
        return true
      }
      const served = await sendFile(response, target, 'no-cache', headOnly)
      if (!served) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Not Found')
      }
      return true
    }

    // 2. Direct static asset under `webDistDir` (never allow path escape)
    const stripped = pathname.replace(/^\/+/u, '')
    if (isContained(staging, resolve(rootDir, stripped))) {
      response.writeHead(404)
      response.end()
      return true
    }
    if (stripped.length > 0 && !stripped.endsWith('/')) {
      const candidate = resolve(rootDir, stripped)
      if (!isContained(rootDir, candidate)) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Forbidden')
        return true
      }
      const isHashedAsset = stripped.startsWith('assets/')
      const cacheControl = isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
      if (await sendFile(response, candidate, cacheControl, headOnly)) {
        return true
      }
      // Missing file with explicit extension -> 404 (don't swallow missing assets into HTML)
      if (extname(stripped) !== '') {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('Not Found')
        return true
      }
    }

    // Never mask missing/unloaded backend or plugin API routes with SPA index.html
    if (
      pathname === '/api'
      || pathname.startsWith('/api/')
      || pathname === '/bili'
      || pathname.startsWith('/bili/')
      || pathname === '/__bili'
      || pathname.startsWith('/__bili/')
    ) {
      response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: { code: 'not-found', message: 'Endpoint not found' } }))
      return true
    }

    // 3. SPA HTML entry with `window.__TZS_BOOT__` manifest (zero auth secrets)
    if (!existsSync(indexPath)) {
      return false
    }
    const rawHtml = await readFile(indexPath, 'utf8')
    const activeModules = (options.getClientModules?.() ?? [])
      .filter((m) => m.enabled)
      .map((m) => ({
        id: m.id,
        name: m.name,
        url: `/modules/${encodeURIComponent(m.id)}/client.js`,
      }))
    const bootManifest = {
      brand: 'Tzs',
      version: options.version,
      build: options.build,
      modules: activeModules,
    }
    const bootScript = `<script>window.__TZS_BOOT__=${escapeBootJson(bootManifest)};</script>`
    const html = modules !== undefined
      ? renderIndexInjections(rawHtml, bootInjections(modules.graph()))
      : rawHtml.includes('</head>')
        ? rawHtml.replace('</head>', `${bootScript}\n  </head>`)
        : `${bootScript}\n${rawHtml}`
    const buf = Buffer.from(html, 'utf8')
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(buf.byteLength),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    if (headOnly) response.end()
    else response.end(buf)
    return true
  }
}
