/**
 * Deterministic generator for `types/tzs-plugin-api.d.ts`.
 *
 * Composes the three Tzs plugin API declaration blocks (`@tzs/plugin-api`,
 * `@tzs/plugin-api/testing`, `@tzs/plugin-api/shader`) and the core noun
 * surface (`CoreEngineInterface`) from the structured templates under
 * `types/templates/`.
 *
 * Usage:
 *   node scripts/generate-tzs-plugin-dts.mjs          # regenerate types/tzs-plugin-api.d.ts
 *   node scripts/generate-tzs-plugin-dts.mjs --check  # verify the generated file is up to date
 *
 * @module scripts/generate-tzs-plugin-dts
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATE_DIR = join(ROOT, 'types', 'templates')
const MANIFEST_PATH = join(TEMPLATE_DIR, 'manifest.json')
const CORE_NOUNS_TEMPLATE = 'core-engine-nouns.d.ts.txt'
const UNRESOLVED_TOKEN_RE = /@@TZS:[A-Z0-9_]+@@/g

/**
 * Normalize line endings to LF for deterministic cross-platform output.
 *
 * @param {string} text - Raw file content.
 * @returns {string} Content with LF line endings only.
 */
function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n')
}

/**
 * Load and validate the template manifest.
 *
 * @returns {{
 *   schemaVersion: number,
 *   generator: string,
 *   output: string,
 *   tokens: Record<string, string>,
 *   coreNouns: string[],
 *   blocks: string[]
 * }} Parsed manifest object.
 */
function loadManifest() {
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error(`Missing plugin d.ts template manifest: ${MANIFEST_PATH}`)
  }
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.blocks) || !Array.isArray(raw.coreNouns)) {
    throw new Error(`Invalid plugin d.ts template manifest: ${MANIFEST_PATH}`)
  }
  return raw
}

/**
 * Verify that every declared core noun appears in the `CoreEngineInterface` template.
 *
 * @param {string} coreNounsSource - Rendered or raw `core-engine-nouns.d.ts.txt` content.
 * @param {readonly string[]} expectedNouns - Expected noun names from `manifest.json`.
 */
function verifyCoreNouns(coreNounsSource, expectedNouns) {
  const missing = []
  for (const noun of expectedNouns) {
    const declRe = new RegExp(`^\\s{6}${noun}\\s*:`, 'm')
    if (!declRe.test(coreNounsSource)) {
      missing.push(noun)
    }
  }
  if (missing.length > 0) {
    throw new Error(`CoreEngineInterface template is missing declared nouns: ${missing.join(', ')}`)
  }
}

/**
 * Render the complete `types/tzs-plugin-api.d.ts` declaration text from templates.
 *
 * @returns {{
 *   outputPath: string,
 *   content: string,
 *   coreNounCount: number,
 *   blockCount: number
 * }} Rendered output metadata and full text.
 */
export function renderPluginApiDts() {
  const manifest = loadManifest()
  const coreNounsRaw = normalizeLf(
    readFileSync(join(TEMPLATE_DIR, CORE_NOUNS_TEMPLATE), 'utf8'),
  ).trimEnd()
  verifyCoreNouns(coreNounsRaw, manifest.coreNouns)

  const renderedBlocks = manifest.blocks.map(blockFile => {
    const raw = normalizeLf(readFileSync(join(TEMPLATE_DIR, blockFile), 'utf8')).trimEnd()
    return raw.replaceAll('@@TZS:CORE_ENGINE_INTERFACE@@', () => coreNounsRaw)
  })

  let combined = renderedBlocks.join('\n\n') + '\n'
  for (const [key, value] of Object.entries(manifest.tokens)) {
    combined = combined.replaceAll(`@@TZS:${key}@@`, () => value)
  }

  const unresolved = combined.match(UNRESOLVED_TOKEN_RE)
  if (unresolved && unresolved.length > 0) {
    const unique = [...new Set(unresolved)].join(', ')
    throw new Error(`Unresolved template placeholders in rendered plugin d.ts: ${unique}`)
  }

  const requiredModules = [
    `declare module '${manifest.tokens.MODULE_CORE}' {`,
    `declare module '${manifest.tokens.MODULE_TESTING}' {`,
    `declare module '${manifest.tokens.MODULE_SHADER}' {`,
  ]
  for (const marker of requiredModules) {
    if (!combined.includes(marker)) {
      throw new Error(`Rendered plugin d.ts is missing required module block: ${marker}`)
    }
  }

  return {
    outputPath: resolve(ROOT, manifest.output),
    content: combined,
    coreNounCount: manifest.coreNouns.length,
    blockCount: manifest.blocks.length,
  }
}

/**
 * CLI entrypoint.
 *
 * @param {readonly string[]} argv - Command-line arguments after the script name.
 */
function main(argv) {
  const checkMode = argv.includes('--check')
  const unknownFlags = argv.filter(arg => arg !== '--check')
  if (unknownFlags.length > 0) {
    console.error(`Usage: node scripts/generate-tzs-plugin-dts.mjs [--check]`)
    console.error(`Unknown arguments: ${unknownFlags.join(' ')}`)
    process.exit(2)
  }

  const { outputPath, content, coreNounCount, blockCount } = renderPluginApiDts()

  if (checkMode) {
    if (!existsSync(outputPath)) {
      console.error(`FAIL: generated declaration file is missing: ${outputPath}`)
      console.error('Run `node scripts/generate-tzs-plugin-dts.mjs` to generate it.')
      process.exit(1)
    }
    const existing = normalizeLf(readFileSync(outputPath, 'utf8'))
    if (existing !== content) {
      console.error(`FAIL: ${outputPath} is out of date with types/templates/.`)
      console.error('Run `node scripts/generate-tzs-plugin-dts.mjs` to regenerate it.')
      process.exit(1)
    }
    const lineCount = content.split('\n').length - 1
    console.log(
      `OK: types/tzs-plugin-api.d.ts is up to date (${lineCount} lines, ${Buffer.byteLength(content, 'utf8')} bytes, ${blockCount} blocks, ${coreNounCount} core nouns).`,
    )
    return
  }

  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, content, 'utf8')
  const lineCount = content.split('\n').length - 1
  console.log(
    `Generated types/tzs-plugin-api.d.ts (${lineCount} lines, ${Buffer.byteLength(content, 'utf8')} bytes, ${blockCount} blocks, ${coreNounCount} core nouns).`,
  )
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
