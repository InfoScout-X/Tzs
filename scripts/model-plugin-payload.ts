// reuse-exempt: product-specific assembly of official model provider plug-ins.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** Explicit shipping allowlist. A source folder or local profile cannot add executable plug-ins. */
export const SHIPPED_MODEL_PLUGINS = [
  'llm-provider-ollama',
  'llm-provider-lm-studio',
  'llm-provider-byok',
  'llm-workbuddy',
  'llm-our-free-model',
] as const

const MANIFEST_PATH = '.tzs-plugin/plugin.json'
export const MODEL_PLUGIN_FILES = ['package.json', MANIFEST_PATH, 'lib/index.js'] as const

function assertFile(path: string): void {
  if (!lstatSync(path).isFile()) throw new Error(`Model plugin payload must be a regular file: ${path}`)
}

/** Validate the exact artifacts the packaged loader expects before accepting an installer payload. */
export function assertModelPluginPayload(root: string): void {
  for (const id of SHIPPED_MODEL_PLUGINS) {
    const dir = join(root, id)
    if (!lstatSync(dir).isDirectory()) throw new Error(`Model plugin payload must be a directory: ${dir}`)
    if (!lstatSync(join(dir, '.tzs-plugin')).isDirectory() || !lstatSync(join(dir, 'lib')).isDirectory()) {
      throw new Error('Model plugin manifest and library must be inside the plugin directory')
    }
    for (const file of MODEL_PLUGIN_FILES) assertFile(join(dir, file))
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown }
    if (manifest?.name !== `@tzs/${id}`) throw new Error(`Unexpected name in model plugin package.json: ${id}`)
    const metadata = JSON.parse(readFileSync(join(dir, MANIFEST_PATH), 'utf8')) as { name?: unknown; version?: unknown }
    if ((metadata?.name !== id && metadata?.name !== manifest.name) || typeof metadata.version !== 'string') {
      throw new Error(`Unexpected metadata in model plugin manifest: ${id}`)
    }
  }
}

/** Stage only compiled entry/chunks and static metadata; never copy a worktree or state directory. */
export function stageModelPluginPayload(source: string, runtimeDir: string): void {
  assertModelPluginPayload(source)
  const runtimeRoot = resolve(runtimeDir)
  const destination = join(runtimeRoot, 'model-plugins')
  if (dirname(destination) !== runtimeRoot) throw new Error('Model plugin destination must stay in the packaged runtime')
  rmSync(destination, { recursive: true, force: true })
  for (const id of SHIPPED_MODEL_PLUGINS) {
    const from = join(source, id)
    const to = join(destination, id)
    mkdirSync(join(to, '.tzs-plugin'), { recursive: true })
    for (const file of ['package.json', MANIFEST_PATH]) copyFileSync(join(from, file), join(to, file))
    const copyJs = (input: string, output: string): void => {
      if (!lstatSync(input).isDirectory()) throw new Error(`Invalid model plugin lib directory: ${input}`)
      mkdirSync(output, { recursive: true })
      for (const entry of readdirSync(input, { withFileTypes: true })) {
        // The Web frontend ships its own browser artifacts in web-dist, never in the Host payload.
        if (entry.name === 'node_modules' || entry.name === 'types' || entry.name.startsWith('.')
          || entry.name.startsWith('client.')) continue
        const path = join(input, entry.name)
        const target = join(output, entry.name)
        if (entry.isDirectory()) copyJs(path, target)
        else if (entry.isFile() && /\.(?:mjs|cjs|js)$/u.test(entry.name)) copyFileSync(path, target)
      }
    }
    copyJs(join(from, 'lib'), join(to, 'lib'))
  }
}
