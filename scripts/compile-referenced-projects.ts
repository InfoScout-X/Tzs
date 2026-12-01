/**
 * Compile one TypeScript compiler face's project references.
 *
 * The two aggregate configurations (`tsconfig.host.json`, `tsconfig.client.json`)
 * are `noEmit` solution files: their own program is never emitted, they exist so
 * that `tsc -b` can walk the reference graph and `tsc -p` can type-check the
 * aggregate test and script program over the declarations the references emitted.
 *
 * Project mode (`tsc -p`) reads declarations and never compiles a reference, so it
 * stays cheap once the references are up to date; build mode (`tsc -b`) compiles
 * them. `referencedProjectsCompilerArgs` passes the reference paths explicitly
 * instead of the aggregate path so a build never emits the aggregate program.
 */
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/** How a build step treats diagnostics it meets in referenced projects. */
export type CompilationMode = 'checked' | 'benchmark-emit'

/** Compiler faces this repository has. */
export type CompilerFace = 'host' | 'client'

/** Everything one reference-compilation invocation needs to be described and run. */
export interface LibraryStep {
  readonly id: string
  readonly label: string
  readonly displayCommand: string
  readonly command: string
  readonly args: readonly string[]
  readonly needs: readonly string[]
}

/** 8 GiB of old space for the Host face; the reference graph is large enough to exhaust the default heap. */
function hostHeapArgs(face: CompilerFace): string[] {
  return face === 'host' ? ['--max-old-space-size=8192'] : []
}

/**
 * Resolve the Node arguments that compile one aggregate's project references with
 * the serial TypeScript builder.
 * @param root - Repository root containing `tsconfig.<face>.json`.
 * @param face - Compiler face whose references to compile.
 * @param mode - `checked` runs the checker; `benchmark-emit` skips it (`--noCheck`).
 * @returns Arguments for `process.execPath`, run from the repository root.
 * @throws If the aggregate configuration is unreadable, invalid, has no references, or can emit files.
 */
export function referencedProjectsCompilerArgs(
  root: string,
  face: CompilerFace,
  mode: CompilationMode = 'checked',
): string[] {
  const configPath = resolve(root, `tsconfig.${face}.json`)
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
    },
  })
  if (config === undefined) throw new Error(`compile-referenced-projects: cannot read ${configPath}`)
  const references = config.projectReferences
  if (references === undefined || references.length === 0) {
    throw new Error(`compile-referenced-projects: ${configPath} requires non-empty project references`)
  }
  if (config.errors.length > 0) {
    throw new Error(config.errors
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
      .join('\n'))
  }
  if (config.options.noEmit !== true) {
    throw new Error(`compile-referenced-projects: ${configPath} requires noEmit: true to exclude its aggregate program`)
  }
  return [
    ...hostHeapArgs(face),
    fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
    '-b',
    ...mode === 'benchmark-emit' ? ['--noCheck'] : [],
    // Relative arguments keep the complete workspace graph below Windows' command-line limit.
    ...references.map(reference => relative(root, reference.path)),
  ]
}

/**
 * Resolve the Node arguments that type-check one aggregate's own test and script
 * program in project mode. Project mode reads the declarations its references
 * already emitted and never compiles a reference, so missing package outputs
 * surface as compiler diagnostics.
 * @param face - Compiler face whose aggregate program is checked.
 * @returns Arguments for `process.execPath`, run from the repository root.
 */
export function aggregateCheckArgs(face: CompilerFace): string[] {
  return ['--max-old-space-size=8192', fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-p', `tsconfig.${face}.json`]
}

/**
 * Resolve the Node arguments that type-check one aggregate's own program in build
 * mode. Build mode skips the program when its tsbuildinfo is current; callers run
 * it only after the aggregate's references are compiled, so it finds every
 * reference up to date and compiles none.
 * @param face - Compiler face whose aggregate program is checked.
 * @returns Arguments for `process.execPath`, run from the repository root.
 */
export function aggregateBuildArgs(face: CompilerFace): string[] {
  return ['--max-old-space-size=8192', fileURLToPath(import.meta.resolve('typescript/bin/tsc')), '-b', `tsconfig.${face}.json`]
}

/**
 * Resolve the Node arguments that write the workspace's Typert artifacts.
 *
 * Typert reads workspace packages from source and rejects build outputs, so it
 * needs no compiled reference; it runs under tsx's ESM hook rather than through
 * `pnpm exec`, whose startup would lengthen the path before package compilation.
 * @returns Arguments for `process.execPath`, run from the repository root.
 */
export function typertGenerationArgs(): string[] {
  return ['--import', import.meta.resolve('tsx/esm'), fileURLToPath(new URL('generate-typert.ts', import.meta.url))]
}

/** The source-only Typert pass every face's references read declarations from. */
export function typertStep(): LibraryStep {
  return {
    id: 'host-typert',
    label: 'Host Typert',
    displayCommand: 'tsx scripts/generate-typert.ts',
    command: process.execPath,
    args: typertGenerationArgs(),
    needs: [],
  }
}

/** What the typecheck scope compiles: every face's references, then every face's aggregate program. */
export function contractSteps(root: string, faces: readonly CompilerFace[] = ['host', 'client']): LibraryStep[] {
  const steps: LibraryStep[] = [typertStep()]
  for (const face of faces) {
    steps.push({
      id: `${face}-references`,
      label: `${face} project references`,
      displayCommand: `tsc -b <tsconfig.${face}.json references>`,
      command: process.execPath,
      args: referencedProjectsCompilerArgs(root, face),
      // Both faces import the generated `lib/typert.host.d.ts` a contributor publishes.
      needs: ['host-typert'],
    })
    steps.push({
      id: `${face}-program`,
      label: `${face} aggregate program`,
      displayCommand: `tsc -b tsconfig.${face}.json`,
      command: process.execPath,
      args: aggregateBuildArgs(face),
      needs: [`${face}-references`],
    })
  }
  return steps
}
