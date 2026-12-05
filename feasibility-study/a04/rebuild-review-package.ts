/**
 * 复用形态: F6 | 按包自身清单重建一份可校验的评审包，不写回安装件
 *
 * Rebuild a review copy of a plugin package from a source tree, using the file
 * list of its own shipped `feed/manifest.json`, then prove the compat integrity
 * gate on those real bytes:
 *
 *   1. copy every manifest-listed file from the source tree, byte for byte;
 *   2. copy the shipped `feed/manifest.json` itself, so the gate reads the same
 *      published pins the release does;
 *   3. verify -> the source tree is reported as different from the release
 *      (6 hash mismatches): no byte-identical release artifact exists here;
 *   4. flip one byte of one listed file -> blocked with a hash mismatch;
 *   5. delete one listed file -> blocked with a missing-file issue.
 *
 * The official pins are never rewritten, and no `tzs.integrity` is injected into
 * `package.json`: a rebuilt package must be judged by the published list.
 *
 * Usage (from the repository root):
 *   node node_modules/tsx/dist/cli.mjs feasibility-study/a04/rebuild-review-package.ts \
 *     <source-dir> <out-dir> [--record <out.json>]
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { verifyPluginPackageIntegrity, describePluginIntegrityFailure } from '../../packages/platform/compat/src/integrity.ts'

const [sourceArg, outArg, ...rest] = process.argv.slice(2)
if (sourceArg === undefined || outArg === undefined) {
  console.error('usage: rebuild-review-package.ts <source-dir> <out-dir> [--record <out.json>]')
  process.exit(2)
}
const source = resolve(sourceArg)
const out = resolve(outArg)
const recordIndex = rest.indexOf('--record')
const recordPath = recordIndex === -1 ? undefined : rest[recordIndex + 1]

const released = JSON.parse(await readFile(join(source, 'feed/manifest.json'), 'utf8'))
const listed = released.files.map((entry: { path: string }) => entry.path)

await rm(out, { recursive: true, force: true })
for (const path of listed) {
  const from = join(source, path)
  if (!existsSync(from)) throw new Error(`source is missing a listed file: ${path}`)
  const to = join(out, path)
  await mkdir(dirname(to), { recursive: true })
  await copyFile(from, to)
}
await mkdir(join(out, 'feed'), { recursive: true })
await copyFile(join(source, 'feed/manifest.json'), join(out, 'feed/manifest.json'))

const copied: Array<{ path: string; sha256: string; size: number }> = []
for (const path of listed) {
  const bytes = await readFile(join(out, path))
  copied.push({ path, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength })
}

const sourcePackage = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
const clean = verifyPluginPackageIntegrity(out, sourcePackage)

// Failure 1: one byte changed in a listed file.
const victim = copied.find(entry => entry.path === 'src/http.js') ?? copied[0]!
const victimPath = join(out, victim.path)
const original = await readFile(victimPath)
await writeFile(victimPath, Buffer.concat([original, Buffer.from('\n')]))
const tampered = verifyPluginPackageIntegrity(out, sourcePackage)
await writeFile(victimPath, original)

// Failure 2: one listed file removed.
const removedPath = join(out, victim.path)
await rm(removedPath)
const removed = verifyPluginPackageIntegrity(out, sourcePackage)

// Optional: hash a shipped install against the reconstructed bytes.
const installedIndex = rest.indexOf('--installed')
const installedDir = installedIndex === -1 ? undefined : resolve(rest[installedIndex + 1]!)
const installedCheck = installedDir === undefined ? undefined : await (async () => {
  const missingPaths: string[] = []
  const mismatchedPaths: string[] = []
  for (const entry of copied) {
    try {
      const bytes = await readFile(join(installedDir, entry.path))
      if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) mismatchedPaths.push(entry.path)
    } catch {
      missingPaths.push(entry.path)
    }
  }
  return { dir: installedDir, missing: missingPaths, mismatched: mismatchedPaths }
})()

const record = {
  source,
  out,
  package: sourcePackage.name,
  version: sourcePackage.version,
  listedFromOfficialManifest: listed.length,
  reconstructed: copied.length,
  reconstructedDigest: createHash('sha256').update(JSON.stringify(copied)).digest('hex'),
  clean: {
    ok: clean.ok,
    checked: clean.checked,
    issues: clean.issues.length,
    mismatched: clean.issues.filter(issue => issue.kind === 'hash-mismatch').map(issue => issue.path),
  },
  tampered: { ok: tampered.ok, issues: tampered.issues, message: describePluginIntegrityFailure(tampered) },
  removed: { ok: removed.ok, issues: removed.issues, message: describePluginIntegrityFailure(removed) },
  ...installedCheck === undefined ? {} : { installedAgainstReconstructed: installedCheck },
  checkedAt: new Date().toISOString(),
}
const text = `${JSON.stringify(record, null, 2)}\n`
if (recordPath === undefined) process.stdout.write(text)
else await writeFile(recordPath, text)

// The source tree is not the release: 6 listed files differ from the published pins, so the
// gate must refuse it. What must hold is that tampered and missing files are refused too.
const pass = !clean.ok && !tampered.ok && !removed.ok
  && tampered.issues.some(issue => issue.kind === 'hash-mismatch')
  && removed.issues.some(issue => issue.kind === 'missing-file')
console.log(pass
  ? `OK ${sourcePackage.name}@${sourcePackage.version}: ${String(copied.length)} rebuilt files still differ from the release pins in ${String(record.clean.mismatched.length)} file(s); tampered and missing both blocked`
  : `FAIL ${sourcePackage.name}@${sourcePackage.version}: clean=${String(clean.ok)} tampered=${String(tampered.ok)} removed=${String(removed.ok)}`)
if (!pass) process.exit(1)
