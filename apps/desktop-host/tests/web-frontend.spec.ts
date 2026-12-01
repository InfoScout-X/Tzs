import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWebFrontendHandler } from '../src/web-frontend.ts'

describe('desktop-host web-frontend handler', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('serves SPA HTML with window.__TZS_BOOT__, static assets, /modules/* bundles, and blocks path traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tzs-web-frontend-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const distDir = join(dir, 'dist')
    const assetsDir = join(distDir, 'assets')
    const pluginDir = join(dir, 'plugin-a')
    mkdirSync(assetsDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })

    writeFileSync(join(distDir, 'index.html'), '<!doctype html><html><head><title>Tzs</title></head><body><div id="root"></div></body></html>')
    writeFileSync(join(assetsDir, 'app-123.js'), 'console.log("tzs");')
    writeFileSync(join(pluginDir, 'client.js'), 'window.__ModuleLoader__.load({ id: "plugin-a" });')
    writeFileSync(join(dir, 'secret.txt'), 'TOP_SECRET')

    const handler = createWebFrontendHandler({
      webDistDir: distDir,
      version: '0.1.0',
      build: 'test',
      getClientModules: () => [
        {
          id: 'plugin-a',
          name: 'Plugin A',
          entryPath: join(pluginDir, 'client.js'),
          rootDir: pluginDir,
          enabled: true,
        },
      ],
    })

    const server = createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404)
          res.end('miss')
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`

    // 1. SPA root injects window.__TZS_BOOT__ with zero secrets
    const indexRes = await fetch(`${origin}/`)
    expect(indexRes.status).toBe(200)
    const html = await indexRes.text()
    expect(html).toContain('window.__TZS_BOOT__=')
    expect(html).toContain('"brand":"Tzs"')
    expect(html).toContain('/modules/plugin-a/client.js')
    expect(html).not.toContain('TOP_SECRET')

    // 2. Hashed asset served with immutable caching
    const assetRes = await fetch(`${origin}/assets/app-123.js`)
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get('cache-control')).toContain('immutable')
    expect(await assetRes.text()).toContain('console.log("tzs")')

    // 3. External plugin client bundle served under /modules/<id>/client.js
    const modRes = await fetch(`${origin}/modules/plugin-a/client.js`)
    expect(modRes.status).toBe(200)
    expect(modRes.headers.get('content-type')).toContain('javascript')
    expect(await modRes.text()).toContain('__ModuleLoader__')

    // 4. Path traversal outside distDir or pluginDir is blocked with 403
    const travRes = await fetch(`${origin}/..%2fsecret.txt`)
    expect(travRes.status).toBe(403)
    const modTravRes = await fetch(`${origin}/modules/plugin-a/..%2fsecret.txt`)
    expect(modTravRes.status).toBe(403)
  })

  it('publishes the packaged boot graph and its revisioned combo through the desktop entry', async () => {
    const distDir = mkdtempSync(join(tmpdir(), 'tzs-web-packaged-'))
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }))
    const stage = join(distDir, '.client-packages')
    const names = ['@tzs/client-modules', '@tzs/client-ui-renderer']
    for (const name of names) {
      const dir = join(stage, name)
      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name,
        exports: { './client': './lib/client.js' },
        tzs: { client: { platform: 'web' } },
      }))
      writeFileSync(join(dir, 'lib/client.js'), `window.__ModuleLoader__.load({id:${JSON.stringify(name)}})`)
    }
    writeFileSync(join(stage, 'index.json'), JSON.stringify(names))
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body></body></html>')
    const handler = createWebFrontendHandler({ webDistDir: distDir, version: '0.2.0', build: 'fixture' })
    const server = createServer((request, response) => { void handler(request, response) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const response = await fetch(origin)
    expect(response.status).toBe(200)
    const html = await response.text()
    const json = /globalThis\["__TZS_BOOT__"\] = (.*?)<\/script>/.exec(html)?.[1]
    expect(json).toBeDefined()
    const graph = JSON.parse(json!) as {
      release: { version: string; commit: string }
      entries: { id: string }[]
      batches: { url: string; entries: string[] }[]
    }
    expect(graph.release).toEqual({ version: '0.2.0', commit: 'fixture' })
    expect(graph.entries.map(({ id }) => id)).toEqual(names)
    for (const batch of graph.batches) {
      const request = await fetch(new URL(batch.url, origin))
      expect(request.status).toBe(200)
      const body = await request.text()
      for (const id of batch.entries) expect(body).toContain(id)
    }
    expect((await fetch(`${origin}/.client-packages/index.json`)).status).toBe(404)
  })
})
