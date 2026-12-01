/** Checkout web roster for client contract tests. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDshClient } from '@tzs/client-modules/client'
import { readPackageTzsManifest, type TzsPackageManifest } from '@tzs/package-manifest'
import { ClientRoster, type ClientRosterRow } from './roster.ts'

const checkout = fileURLToPath(new URL('../../../../../', import.meta.url))
const packagePaths: string[] = JSON.parse(readFileSync(resolve(checkout, 'apps/web/client-packages.json'), 'utf8'))

/** Build test dependency closures from the same package list as the built web client. */
export const webApp = ClientRoster.of(
  packagePaths.flatMap(path => {
    const manifest = JSON.parse(readFileSync(resolve(checkout, 'packages', path, 'package.json'), 'utf8')) as TzsPackageManifest
    const declaration = parseDshClient(manifest.name, readPackageTzsManifest(manifest)?.client)
    if (declaration?.platform !== 'web') return []
    return [{ name: manifest.name, inject: declaration.inject ?? [], immediately: declaration.immediately === true }] satisfies ClientRosterRow[]
  }),
)
