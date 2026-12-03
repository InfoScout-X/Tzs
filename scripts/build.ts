/**
 * Build repository artifacts, type-check the aggregate test and script programs, or both.
 *
 * `--scope artifacts` generates the Typert declarations from source, compiles the
 * Host reference graph, and bundles the publish entries with tsdown. `--scope
 * typecheck` generates Typert, then compiles each face's references and its
 * aggregate program without bundling. The default runs the artifact graph and
 * both aggregate checks as one dependency graph.
 */
import { globSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import {
  aggregateCheckArgs,
  contractSteps,
  referencedProjectsCompilerArgs,
  typertStep,
} from './compile-referenced-projects.ts'
import type { CompilerFace } from './compile-referenced-projects.ts'
import { defaultParallelism, describeDefaultParallelism } from './parallelism.ts'
import { pruneOrphanBuildOutputs } from './prune-orphan-build-outputs.ts'
import { runAggregate } from './run-gates.ts'
import type { Gate } from './run-gates.ts'
import { workspacePackageGlobs } from './workspace-package-globs.ts'

/** Steps one build invocation runs. */
export type BuildScope = 'complete' | 'artifacts' | 'check' | 'typecheck'

/** Parsed command-line selection of one build invocation. */
export interface BuildArguments {
  readonly scope: BuildScope
  /** Run build steps without overlap. */
  readonly serial: boolean
}

/**
 * Parse the build command line.
 * @param args - Arguments after the script path.
 * @returns The selected scope and serial flag.
 * @throws If an option is unknown or the scope is not `artifacts`, `check`, or `typecheck`.
 */
export function parseBuildArguments(args: readonly string[]): BuildArguments {
  const { values } = parseArgs({
    args: [...args],
    options: {
      scope: { type: 'string' },
      serial: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  if (values.scope !== undefined && values.scope !== 'artifacts' && values.scope !== 'check' && values.scope !== 'typecheck') {
    throw new Error(`build: --scope must be artifacts, check, or typecheck, got ${JSON.stringify(values.scope)}; omit it for the complete build`)
  }
  return { scope: values.scope ?? 'complete', serial: values.serial }
}

const FACES: readonly CompilerFace[] = ['host', 'client']

/**
 * Construct the build steps of one scope as a gate dependency graph.
 * @param root - Repository root containing the compiler and bundle configurations.
 * @param scope - Steps to include.
 * @param serial - Whether each step must wait for the preceding step in report order.
 * @returns The gate graph in report order.
 */
export function buildGates(root: string, scope: BuildScope, serial = false): Gate[] {
  const gates: Gate[] = []
  const artifacts = scope === 'complete' || scope === 'artifacts'
  const checks = scope === 'complete' || scope === 'check' || scope === 'typecheck'

  if (artifacts) {
    // Typert reads workspace packages from source and rejects build outputs, so it writes every
    // contributor's `lib/typert.*` declarations before either face compiles them.
    const typert = typertStep()
    gates.push({
      id: typert.id,
      label: typert.label,
      displayCommand: typert.displayCommand,
      command: typert.command,
      args: [...typert.args],
      needs: [],
    })
    for (const face of FACES) {
      gates.push({
        id: `${face}-references`,
        label: `${face} project references`,
        displayCommand: `tsc -b <tsconfig.${face}.json references>`,
        command: process.execPath,
        args: referencedProjectsCompilerArgs(root, face),
        needs: ['host-typert'],
      })
    }
    gates.push({
      id: 'bundle',
      label: 'bundle publish entries',
      displayCommand: 'tsdown',
      command: process.execPath,
      args: [resolve(root, 'node_modules/tsdown/dist/run.mjs')],
      needs: FACES.map(face => `${face}-references`),
    })
  }

  // The typecheck scope compiles references and then the aggregate program in build mode; it emits no
  // bundle, so `contractSteps` owns its whole graph. The other scopes check in project mode, which reads
  // the declarations the artifact step emitted and compiles no reference of its own.
  if (scope === 'typecheck') {
    for (const step of contractSteps(root, FACES)) {
      gates.push({
        id: step.id,
        label: step.label,
        displayCommand: step.displayCommand,
        command: step.command,
        args: [...step.args],
        needs: [...step.needs],
      })
    }
  } else if (checks) {
    for (const face of FACES) {
      gates.push({
        id: `${face}-check`,
        label: `${face} aggregate check`,
        displayCommand: `tsc -p tsconfig.${face}.json`,
        command: process.execPath,
        args: aggregateCheckArgs(face),
        // `--scope check` alone reads whatever declarations are already on disk.
        //
        // The checks wait for `bundle` rather than only for their own references. Every check runs a
        // Host- or Client-face `tsc` with an 8 GiB old-space cap, and tsdown is a third large process;
        // on a 16 GiB machine without a page file the overlap dies as a native access violation
        // (exit 0xC0000005 with no diagnostic, which reads like a flaky build). The graph is already
        // a chain once `bundle` waits for both reference builds, so this costs the bundle's runtime
        // and nothing else.
        needs: artifacts ? [`${face}-references`, 'bundle'] : [],
      })
    }
  }

  if (!serial) return gates
  return gates.map((gate, index) => {
    const previous = gates[index - 1]
    return previous === undefined ? gate : { ...gate, needs: [...new Set([...(gate.needs ?? []), previous.id])] }
  })
}

async function main(): Promise<number> {
  // tsdown.config.ts loads only through Node type stripping; name the cause before tsdown fails.
  if (!process.features.typescript) {
    throw new Error('build: Node.js TypeScript type stripping is unavailable in this Node.js process; use a Node.js build with TypeScript support')
  }
  const { scope, serial } = parseBuildArguments(process.argv.slice(2))
  const root = resolve(import.meta.dirname, '..')
  const name = scope === 'complete' ? 'build' : scope === 'typecheck' ? 'typecheck' : `build:${scope}`
  // A restored `lib/types` cache makes `tsc -b` skip projects by signature, so an output whose
  // source was deleted since the cache was written would still import. Prune first, then compile.
  if (scope !== 'check') {
    const packages = workspacePackageGlobs(globSync(['vendor/*/package.json', 'packages/*/*/package.json']))
    const pruned = pruneOrphanBuildOutputs(root, [...packages, 'apps/cli', 'apps/desktop', 'apps/desktop-host'])
    if (pruned.orphans.length > 0) {
      console.log(`build: pruned ${String(pruned.orphans.length)} orphan output(s) and ${String(pruned.stateFiles.length)} stale tsbuildinfo in ${String(pruned.packages.length)} package(s)`)
    }
  }
  const gates = buildGates(root, scope, serial)
  const workers = serial ? 1 : Math.min(gates.length, defaultParallelism())
  console.log(`build: ${scope} with ${String(workers)} worker(s) (${serial ? '--serial' : describeDefaultParallelism()})`)
  return runAggregate(name, gates, workers)
}

if (import.meta.main) process.exitCode = await main()
