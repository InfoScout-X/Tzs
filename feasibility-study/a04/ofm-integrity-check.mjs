/**
 * 复用形态: F6 | 复核官方发布清单，不重写它 / 只读安装件与 R15 源
 *
 * Trusted rebuild check for a shipped Our Free Model / WorkBuddy package.
 *
 * The package's own signed `feed/manifest.json` is the authority: every file it
 * lists is hashed from the installed directory and compared against the signed
 * pin. This script never writes a manifest, never edits the installed package
 * and never invents a hash — it only records what the official document says
 * versus what is actually on disk.
 *
 * Usage:
 *   node feasibility-study/a04/ofm-integrity-check.mjs <installed-dir> [--record <out.json>]
 *
 * Exit code: 0 when the signed manifest verifies and every listed file matches,
 * 1 when anything is missing, mismatched, unsigned or unreadable.
 */
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [dirArg, ...rest] = process.argv.slice(2)
if (dirArg === undefined) {
  console.error('usage: node ofm-integrity-check.mjs <installed-dir> [--record <out.json>]')
  process.exit(2)
}
const root = resolve(dirArg)
const recordIndex = rest.indexOf('--record')
const recordPath = recordIndex === -1 ? undefined : rest[recordIndex + 1]

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Verify the Ed25519 signature with the key the package itself pins. */
async function verifySignature(manifest) {
  const updater = await import(pathToFileURL(join(root, 'src/updater.js')).href)
  return {
    signed: typeof manifest.signature === 'string' && manifest.signature.length > 0,
    valid: updater.verifyManifestSignature(manifest, updater.PINNED_MANIFEST_PUBLIC_KEY),
  }
}

const manifestPath = join(root, 'feed/manifest.json')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
const signature = await verifySignature(manifest).catch(error => ({ signed: false, valid: false, error: String(error) }))

const missing = []
const mismatched = []
for (const entry of manifest.files) {
  let bytes
  try {
    bytes = await readFile(join(root, entry.path))
  } catch {
    missing.push(entry.path)
    continue
  }
  const digest = sha256(bytes)
  if (digest !== entry.sha256 || bytes.byteLength !== entry.size) {
    mismatched.push({
      path: entry.path,
      expectedSha256: entry.sha256,
      actualSha256: digest,
      expectedSize: entry.size,
      actualSize: bytes.byteLength,
    })
  }
}

const record = {
  package: JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).name,
  version: manifest.version,
  manifestPath,
  manifestSha256: sha256(await readFile(manifestPath)),
  signature,
  listedFiles: manifest.files.length,
  verified: manifest.files.length - missing.length - mismatched.length,
  missing,
  mismatched,
  checkedAt: new Date().toISOString(),
}

const text = `${JSON.stringify(record, null, 2)}\n`
if (recordPath === undefined) process.stdout.write(text)
else await writeFile(recordPath, text)

const ok = signature.valid && missing.length === 0 && mismatched.length === 0
if (!ok) {
  console.error(`FAIL ${record.package}@${record.version}: signed=${String(signature.valid)} missing=${String(missing.length)} mismatched=${String(mismatched.length)}`)
  process.exit(1)
}
console.log(`OK ${record.package}@${record.version}: ${String(record.verified)}/${String(record.listedFiles)} files match the signed manifest`)
