/**
 * Minimal dependency-graph gate runner.
 *
 * A gate is one child process plus the ids it must wait for. The runner starts a
 * gate once every id in `needs` has settled, keeps at most `concurrency` child
 * processes alive, and reports one line per gate. It fails the aggregate when a
 * non-`allowFailure` gate exits non-zero or never starts because a dependency
 * failed.
 */
import { spawn } from 'node:child_process'

/** A command and its dependency metadata inside one aggregate. */
export interface Gate {
  readonly id: string
  readonly label: string
  readonly displayCommand: string
  readonly command: string
  readonly args: readonly string[]
  readonly needs?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Keep a failure visible without failing the aggregate. */
  readonly allowFailure?: boolean
}

/** The observed outcome of one gate process. */
export interface GateResult {
  readonly gate: Gate
  readonly status: 'passed' | 'failed' | 'skipped'
  readonly durationMs: number
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

/** Scheduling options for one aggregate. */
export interface RunGatesOptions {
  /** Stop starting new gates after the first blocking failure. */
  readonly failFast?: boolean
  /** Write child output as it arrives instead of buffering it. */
  readonly streamOutput?: boolean
}

/**
 * Run one gate's command to completion.
 * @param gate - The gate to execute.
 * @param options - Scheduling options that also shape output handling.
 * @returns The settled result; never rejects for a non-zero exit.
 */
export function runGate(gate: Gate, options: RunGatesOptions = {}): Promise<GateResult> {
  const startedAt = performance.now()
  const environment = { ...process.env }
  for (const [name, value] of Object.entries(gate.env ?? {})) {
    if (value === undefined) delete environment[name]
    else environment[name] = value
  }
  return new Promise<GateResult>((resolvePromise, reject) => {
    const child = spawn(gate.command, [...gate.args], {
      env: environment,
      stdio: ['ignore', options.streamOutput === true ? 'inherit' : 'pipe', options.streamOutput === true ? 'inherit' : 'pipe'],
      windowsHide: true,
    })
    const stdout: string[] = []
    const stderr: string[] = []
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: string) => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', (exitCode, signalCode) => {
      resolvePromise({
        gate,
        status: exitCode === 0 && signalCode === null ? 'passed' : 'failed',
        durationMs: performance.now() - startedAt,
        exitCode,
        signalCode,
        stdout: stdout.join(''),
        stderr: stderr.join(''),
      })
    })
  })
}

/**
 * Run an aggregate, honouring `needs` and a worker bound.
 * @param name - Aggregate name printed in the start and summary lines.
 * @param gates - Complete gate list; ids must be unique.
 * @param concurrency - Maximum simultaneously running children.
 * @param options - Scheduling options.
 * @returns 0 when every blocking gate passed, otherwise 1.
 */
export async function runAggregate(
  name: string,
  gates: readonly Gate[],
  concurrency: number,
  options: RunGatesOptions = {},
): Promise<number> {
  const byId = new Map<string, Gate>()
  for (const gate of gates) {
    if (byId.has(gate.id)) throw new Error(`run-gates: duplicate gate id ${JSON.stringify(gate.id)}`)
    byId.set(gate.id, gate)
  }
  for (const gate of gates) {
    for (const need of gate.needs ?? []) {
      if (!byId.has(need)) throw new Error(`run-gates: gate ${gate.id} needs unknown gate ${need}`)
    }
  }

  const settled = new Map<string, GateResult>()
  const pending = [...gates]
  const running = new Map<string, Promise<GateResult>>()
  const startedAt = performance.now()
  let blockingFailure = false

  console.log(`run-gates: ${name} running ${String(gates.length)} gate(s), ${String(concurrency)} worker(s).`)

  const ready = (gate: Gate): boolean => (gate.needs ?? []).every(need => settled.has(need))
  const blockedByFailure = (gate: Gate): boolean =>
    (gate.needs ?? []).some(need => settled.get(need)?.status !== 'passed')

  while (pending.length > 0 || running.size > 0) {
    if (options.failFast === true && blockingFailure) {
      for (const gate of pending.splice(0)) {
        settled.set(gate.id, {
          gate,
          status: 'skipped',
          durationMs: 0,
          exitCode: null,
          signalCode: null,
          stdout: '',
          stderr: '',
        })
      }
      await Promise.all(running.values())
      break
    }

    // Skipping the dependent of a failed gate makes that dependent's own dependents skippable, and
    // they only become visible once the first one is settled. Re-scan candidate gates until a pass
    // settles nothing, so a chain of skips resolves inside one iteration instead of reading as a
    // dependency cycle on the next one.
    let progressed = false
    do {
      progressed = false
      for (const [index, gate] of [...pending.entries()].reverse()) {
        if (running.size >= concurrency || !ready(gate)) continue
        pending.splice(index, 1)
        if (blockedByFailure(gate)) {
          settled.set(gate.id, {
            gate,
            status: 'skipped',
            durationMs: 0,
            exitCode: null,
            signalCode: null,
            stdout: '',
            stderr: '',
          })
          if (gate.allowFailure !== true) blockingFailure = true
          progressed = true
          continue
        }
        console.log(`run-gates: ▶ ${gate.id} — ${gate.label}: ${gate.displayCommand}`)
        running.set(gate.id, runGate(gate, options))
        progressed = true
      }
    } while (progressed && running.size === 0)

    if (running.size === 0) {
      if (pending.length > 0) throw new Error(`run-gates: dependency cycle among ${pending.map(gate => gate.id).join(', ')}`)
      break
    }

    const [id, result] = await Promise.race([...running.entries()].map(async entry => [entry[0], await entry[1]] as const))
    running.delete(id)
    settled.set(id, result)
    const marker = result.status === 'passed' ? '✔' : '✘'
    // A gate that dies before it prints anything is the case where the exit status is the only
    // evidence left, so it always belongs on the line that reports the failure.
    const outcome = result.status === 'passed'
      ? `passed in ${String(Math.round(result.durationMs))} ms`
      : `failed in ${String(Math.round(result.durationMs))} ms (exit ${String(result.exitCode)}, signal ${String(result.signalCode)})`
    console.log(`run-gates: ${marker} ${id} — ${outcome}`)
    if (result.status !== 'passed') {
      const detail = `${result.stdout}${result.stderr}`.trim()
      if (detail !== '') console.error(detail.split(/\r?\n/).slice(-40).join('\n'))
      else console.error(`run-gates: ${id} printed nothing; exit ${String(result.exitCode)} signal ${String(result.signalCode)} is the whole story.`)
      if (result.gate.allowFailure !== true) blockingFailure = true
    }
  }

  const blocked = blockingFailure ? 1 : 0
  const elapsed = Math.round(performance.now() - startedAt)
  console.log(`run-gates: ${name} ${blocked === 0 ? 'PASS' : 'FAIL'} — ${String(settled.size)} gate(s) in ${String(elapsed)} ms`)
  return blocked
}
