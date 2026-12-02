/**
 * 复用形态: F2 | 来源: packages/client/tsdown.client.ts:469
 *
 * PRE-05: fold a shared rolldown runtime chunk back into its consumers.
 *
 * Shaped after `asyncChunkRequirePlugin` in the shared client build: the same hook
 * (`generateBundle`), the same escape-the-specifier regex, the same refusal to guess when the
 * emitted text does not match what rolldown claimed. What differs is the target — that plugin
 * rewrites dynamic `import()` into `require.async`, this one removes a synchronous `require` the
 * module table can never answer.
 *
 * Once two or more split chunks need the CJS interop helpers (`__toESM`, …), rolldown
 * hoists them into `client.rolldown-runtime.js` and every chunk opens with a synchronous
 * `require("./client.rolldown-runtime.js")`. That chunk is package-local, and the loader
 * only materialises package-local chunks through `require.async`, so the synchronous
 * require finds no factory and throws `missed the module table`.
 *
 * Living here rather than in `tsdown.config.ts` keeps this file inside the client program:
 * the spec needs the transform, and importing a build config would pull
 * `packages/client/tsdown.client.ts` into a project that does not list it (TS6307). The
 * config is a two-line wrapper over `inlineRolldownRuntimeChunk`.
 */

const ACCESSOR = '__tzsRolldownRuntime'
const FACTORY_HEADER = 'factory: (require) => {'
const FACTORY_TAIL = 'return module.exports;'

/** The fields this transform reads off an emitted chunk. */
export interface OutputChunkLike {
  type: 'chunk'
  fileName: string
  code: string
  modules: Record<string, unknown>
  imports: string[]
  dynamicImports: string[]
}

/** An emitted bundle: chunks plus the assets that pass through untouched. */
export type BundleLike = Record<string, OutputChunkLike | { type: string }>

/** Narrow an emitted output to a chunk; the asset half carries no `code`. */
function isChunk(output: OutputChunkLike | { type: string }): output is OutputChunkLike {
  return output.type === 'chunk'
}

/** Append a declaration after the code but before the trailing sourcemap comment, which only resolves while it stays last. */
export function appendBeforeSourceMapComment(code: string, declaration: string): string {
  const marker = code.lastIndexOf('\n//# sourceMappingURL=')
  return marker < 0 ? `${code}\n${declaration}` : `${code.slice(0, marker)}\n${declaration}${code.slice(marker)}`
}

/**
 * Replace every synchronous require of the runtime chunk with a call to an accessor holding
 * its body, then drop that chunk. Throws rather than shipping a bundle whose helpers vanished.
 */
export function inlineRolldownRuntimeChunk(bundle: BundleLike, runtimeModuleId: string): void {
  const runtime = Object.values(bundle).filter(isChunk)
    .filter(output => output.modules[runtimeModuleId] !== undefined)
  if (runtime.length === 0) return
  if (runtime.length > 1) {
    throw new Error(`client bundle compiler: ${String(runtime.length)} rolldown runtime chunks in one bundle, expected at most one`)
  }
  const [chunk] = runtime
  if (chunk === undefined) return
  const bodyStart = chunk.code.indexOf(FACTORY_HEADER)
  const bodyEnd = bodyStart < 0 ? -1 : chunk.code.indexOf(FACTORY_TAIL, bodyStart)
  if (bodyStart < 0 || bodyEnd < 0) {
    throw new Error(`client bundle compiler: rolldown runtime chunk ${JSON.stringify(chunk.fileName)} has no factory body`)
  }
  const body = chunk.code.slice(bodyStart + FACTORY_HEADER.length, bodyEnd + FACTORY_TAIL.length)
  const declaration = `function ${ACCESSOR}() {${body}\n}`
  const escaped = chunk.fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const request = new RegExp(`require\\((['"])\\./${escaped}\\1\\)`, 'g')
  let replacements = 0
  for (const output of Object.values(bundle)) {
    if (!isChunk(output)) continue
    output.code = output.code.replace(request, () => {
      replacements += 1
      return `${ACCESSOR}()`
    })
    output.imports = output.imports.filter(specifier => specifier !== `./${chunk.fileName}`)
    output.dynamicImports = output.dynamicImports.filter(specifier => specifier !== `./${chunk.fileName}`)
    if (output.code.includes(`./${chunk.fileName}`)) {
      throw new Error(`client bundle compiler: ${output.fileName} still requires ${JSON.stringify(chunk.fileName)} after inlining`)
    }
    if (output.code.includes(ACCESSOR)) output.code = appendBeforeSourceMapComment(output.code, declaration)
  }
  if (replacements === 0) {
    throw new Error(`client bundle compiler: rolldown runtime chunk ${JSON.stringify(chunk.fileName)} was emitted but nothing required it`)
  }
  delete bundle[chunk.fileName]
  delete bundle[`${chunk.fileName}.map`]
}
