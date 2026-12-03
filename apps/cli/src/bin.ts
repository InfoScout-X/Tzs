#!/usr/bin/env node
/**
 * `tzs` executable: parse the launcher surface, resolve the config, and boot one
 * tree. Process lifetime belongs to the mounted plugins; this file only chooses
 * which config to mount and what to do when the tree settles.
 * @module @tzs/cli/bin
 */

import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { resolveConfigPath, loadOverlayPatches } from '@tzs/app-boot'
import type { PatchOptions } from '@tzs/cordis-plugin-include'
import { createLaunchEnvironmentSnapshot } from '@tzs/launch-environment'
import { NAME, runConfig, runProfile, repositoryProfilesDir } from './profile-boot.ts'
import { autoloopCommand } from './commands/autoloop.ts'
import { backupCommand, restoreCommand } from './commands/backup.ts'
import { doctorCommand } from './commands/doctor.ts'
import { evalCommand } from './commands/eval.ts'
import { rollbackCommand } from './commands/rollback.ts'

/**
 * Operational subcommands. A first positional outside this table keeps the
 * launcher path, so `tzs --profile …` and `tzs <config>` behave as before.
 */
const SUBCOMMANDS: Readonly<Record<string, (argv: readonly string[]) => Promise<number>>> = {
  rollback: rollbackCommand,
  doctor: doctorCommand,
  backup: backupCommand,
  restore: restoreCommand,
  eval: evalCommand,
  autoloop: autoloopCommand,
}

type BootSnapshotMode = 'off' | 'record' | 'replay'

interface LauncherArguments {
  readonly config: string
  readonly patches: readonly string[]
  readonly snapshotMode: BootSnapshotMode
  readonly profile: string | undefined
}

function usage(): string {
  return `usage: ${NAME} [--config <path>] [--patch <file>]... [--profile <name>] [--snapshot <mode>]
       ${NAME} <${Object.keys(SUBCOMMANDS).join('|')}> [options]`
}

/**
 * Route to an operational subcommand when the first positional names one.
 * @param argv - process arguments after the executable.
 * @returns the subcommand exit code, or undefined when argv is launcher-shaped.
 */
async function runSubcommand(argv: readonly string[]): Promise<number | undefined> {
  const [first] = argv
  if (first === undefined) return undefined
  const handler = SUBCOMMANDS[first]
  return handler === undefined ? undefined : handler(argv.slice(1))
}

/**
 * Parse launcher arguments. `--config` defaults to the repository's M0
 * composition at `profiles/cordis.yml`, so a bare `tzs` from this checkout
 * boots the checked-in tree.
 * @param argv - process arguments after the executable.
 * @returns the resolved launcher arguments.
 * @throws when an unknown flag or malformed value is supplied.
 */
export function parseLauncherArguments(argv: readonly string[]): LauncherArguments {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      config: { type: 'string', multiple: false },
      patch: { type: 'string', multiple: true },
      profile: { type: 'string', multiple: false },
      snapshot: { type: 'string', multiple: false },
    },
  })
  const snapshotMode = parseSnapshotMode(values.snapshot)
  const patches = values.patch ?? []
  const config = values.config ?? resolve(repositoryProfilesDir(), 'cordis.yml')
  return { config: resolve(config), patches, snapshotMode, profile: values.profile }
}

function parseSnapshotMode(value: string | undefined): BootSnapshotMode {
  if (value === undefined || value === 'off') return 'off'
  if (value === 'record' || value === 'replay') return value
  throw new Error(`${NAME}: --snapshot must be one of off, record, replay; got ${JSON.stringify(value)}`)
}

function collectPatches(patches: readonly string[]): PatchOptions[] {
  const layers: PatchOptions[] = []
  for (const file of patches) layers.push(...loadOverlayPatches(NAME, resolve(file)))
  return layers
}

/**
 * Boot the tree the arguments select and log the settled composition.
 * @param argv - process arguments after the executable.
 * @returns the process exit code.
 */
export async function main(argv: readonly string[]): Promise<number> {
  const subcommand = await runSubcommand(argv)
  if (subcommand !== undefined) return subcommand
  let args: LauncherArguments
  try {
    args = parseLauncherArguments(argv)
  } catch (error) {
    process.stderr.write(`${NAME}: ${error instanceof Error ? error.message : String(error)}\n${usage()}\n`)
    return 2
  }
  try {
    if (args.profile !== undefined) {
      const app = await runProfile({
        profile: args.profile,
        environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env as Record<string, string> }]),
        patchFiles: args.patches,
      })
      try {
        process.stdout.write(`${NAME}: profile ${JSON.stringify(args.profile)} booted (${String(app.ctx.fiber.state)})\n`)
        return 0
      } finally {
        // The launcher's job ends once the tree settles, so it hands the state directory back
        // instead of leaving the lock to expire against the next launch.
        await app.dispose()
      }
    }
    const configPath = resolveConfigPath(args.config, args.snapshotMode)
    if (!existsSync(configPath)) {
      process.stderr.write(`${NAME}: config not found: ${configPath}\n`)
      return 1
    }
    const app = await runConfig({ configPath, patches: collectPatches(args.patches) })
    try {
      const echo = app.ctx.get('echo')
      process.stdout.write(
        `${NAME}: booted ${configPath} (${String(app.ctx.fiber.state)})${echo === undefined ? '' : ', echo service present'}\n`,
      )
      return 0
    } finally {
      await app.dispose()
    }
  } catch (error) {
    process.stderr.write(`${NAME}: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
