/**
 * Shared fixtures: a real loopback HTTP origin and a throwaway state directory.
 * Nothing here reaches the network — every artifact is served from 127.0.0.1.
 * @module @tzs/updater/tests/helpers
 */

import { generateKeyPairSync } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { signUpdateManifest, type UnsignedUpdateManifest } from '../src/index.ts'

export interface LoopbackServer {
  /** Absolute origin, e.g. `http://127.0.0.1:51234`. */
  readonly origin: string
  /** Every path requested so far, in order. */
  readonly requests: string[]
  close(): Promise<void>
}

/** A throwaway `<stateDir>` that the caller cleans up. */
export async function makeStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tzs-updater-'))
  return dir
}

/** Remove a state directory tree, ignoring a partially written one. */
export async function dropStateDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

/** Start an HTTP server bound to a random loopback port. */
export async function startLoopbackServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<LoopbackServer> {
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(request.url ?? '')
    handler(request, response)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('loopback server did not bind a port')
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    requests,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    },
  }
}

/** Serve one fixed body at `/artifact.bin`, 200 with a byte length. */
export function serveBody(body: Uint8Array): (request: IncomingMessage, response: ServerResponse) => void {
  return (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.byteLength) })
    response.end(Buffer.from(body))
  }
}

export interface TestKeys {
  readonly publicKeyPem: string
  readonly privateKeyPem: string
}

/** A fresh Ed25519 pair standing in for the release signing key. */
export function makeKeys(): TestKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

/** Manifest fields for one artifact served from `artifactUrl`. */
export function manifestFields(overrides: Partial<UnsignedUpdateManifest> & { readonly artifactUrl: string }): UnsignedUpdateManifest {
  return {
    version: '1.2.0',
    channel: 'stable',
    releaseDate: '2026-12-01T00:00:00Z',
    sha256: 'a'.repeat(64),
    sizeBytes: 4_096,
    minHostSchemaVersion: 0,
    ...overrides,
  }
}

/** Sign the fields and return the JSON document a release feed would serve. */
export function signManifest(fields: UnsignedUpdateManifest, keys: TestKeys): Record<string, unknown> {
  return {
    ...fields,
    ed25519SignatureBase64: signUpdateManifest(fields, keys.privateKeyPem, { allowLoopbackHttp: true }),
  }
}
