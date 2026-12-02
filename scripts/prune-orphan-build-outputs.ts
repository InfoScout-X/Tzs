/**
 * 复用形态: F2 | 来源: tools/identity/gate.mjs:120
 *
 * `lib/types` 里删掉已经没有对应 `src` 源文件的产物，并让那个包的 `tsbuildinfo` 失效。
 *
 * CI 恢复 `lib/types` + `*.tsbuildinfo` 缓存后，`tsc -b` 会凭签名判定项目「没变」而整体跳过。
 * 如果上一次构建留下的产物对应的源文件在这次提交里被删了，跳过的结果就是那个模块仍然
 * 可以被 import —— 磁盘上留着孤儿 `.d.ts`/`.js`，门禁全绿，而源码里根本没有它。这个
 * 清理步骤是缓存能上 CI 的前提：每次恢复缓存之后、`tsc -b` 之前跑一遍，孤儿产物先没了，
 * 靠它活着的 import 必然失败。
 */
import { readdirSync, rmSync, statSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join, posix } from 'node:path'

/** `tsc` 为单个源模块写出的产物后缀，长的在前以便先剥。 */
const EMIT_SUFFIXES = ['.d.ts.map', '.d.ts', '.js.map', '.js'] as const
/** 一个源模块可能带的后缀。 */
const SOURCE_SUFFIXES = ['.ts', '.tsx', '.mts', '.cts', '.d.ts'] as const

/** 一次清理计划。 */
export interface PrunePlan {
  /** 将被删除的孤儿产物，仓内相对 posix 路径。 */
  readonly orphans: string[]
  /** 因所属包出现孤儿而被删掉的 tsbuildinfo，仓内相对 posix 路径。 */
  readonly stateFiles: string[]
  /** 受影响的包目录，仓内相对 posix 路径。 */
  readonly packages: string[]
}

function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

function walk(dir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) walk(abs, out)
    else out.push(abs)
  }
}

/** 产物基名：`x.d.ts.map` → `x`，`x.js` → `x`。 */
export function emittedBase(name: string): string | undefined {
  for (const suffix of EMIT_SUFFIXES) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length)
  }
  return undefined
}

/** `src` 下是否存在能产出这个基名的源文件。 */
function hasSource(srcRoot: string, base: string): boolean {
  return SOURCE_SUFFIXES.some((suffix) => {
    try {
      return statSync(join(srcRoot, `${base}${suffix}`)).isFile()
    } catch {
      return false
    }
  })
}

/**
 * 算出要删什么，不动磁盘。
 * @param root - 仓库根目录。
 * @param packageDirs - 工作区包目录，仓内相对 posix 路径。
 * @returns 孤儿产物、需要失效的 tsbuildinfo，以及受影响的包。
 */
export function planPrune(root: string, packageDirs: readonly string[]): PrunePlan {
  const orphans: string[] = []
  const stateFiles: string[] = []
  const packages: string[] = []

  for (const pkg of packageDirs) {
    const typesRoot = join(root, pkg, 'lib/types')
    const srcRoot = join(root, pkg, 'src')
    const emitted: string[] = []
    walk(typesRoot, emitted)
    if (emitted.length === 0) continue

    const kept: string[] = []
    for (const file of emitted) {
      const rel = toPosix(file.slice(typesRoot.length + 1))
      const base = emittedBase(posix.basename(rel))
      if (base === undefined) continue
      const relBase = rel.slice(0, rel.length - posix.basename(rel).length) + base
      if (hasSource(srcRoot, relBase)) kept.push(file)
      else orphans.push(toPosix(file.slice(root.length + 1)))
    }
    if (kept.length === emitted.length) continue

    packages.push(pkg)
    let libEntries: Dirent[]
    try {
      libEntries = readdirSync(join(root, pkg, 'lib'), { withFileTypes: true })
    } catch {
      libEntries = []
    }
    for (const entry of libEntries) {
      if (entry.isFile() && entry.name.endsWith('.tsbuildinfo')) {
        stateFiles.push(toPosix(join(pkg, 'lib', entry.name)))
      }
    }
  }

  return { orphans, stateFiles, packages }
}

/**
 * 执行清理。
 * @param root - 仓库根目录。
 * @param packageDirs - 工作区包目录，仓内相对 posix 路径。
 * @returns 删掉了什么；空计划即无事可做。
 */
export function pruneOrphanBuildOutputs(root: string, packageDirs: readonly string[]): PrunePlan {
  const plan = planPrune(root, packageDirs)
  for (const file of [...plan.orphans, ...plan.stateFiles]) {
    rmSync(join(root, file), { force: true })
  }
  return plan
}
