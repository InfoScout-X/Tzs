import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { planPrune, pruneOrphanBuildOutputs } from './prune-orphan-build-outputs.ts'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'tzs-prune-'))
  mkdirSync(join(root, 'pkg/src/nested'), { recursive: true })
  mkdirSync(join(root, 'pkg/lib/types/nested'), { recursive: true })
  writeFileSync(join(root, 'pkg/src/alive.ts'), 'export const alive = 1\n')
  writeFileSync(join(root, 'pkg/src/nested/deep.tsx'), 'export const deep = 1\n')
  writeFileSync(join(root, 'pkg/lib/tsconfig.host.tsbuildinfo'), '{}')
  for (const name of ['alive.d.ts', 'alive.d.ts.map', 'alive.js', 'alive.js.map']) {
    writeFileSync(join(root, 'pkg/lib/types', name), '')
  }
  for (const name of ['deep.d.ts', 'deep.js']) {
    writeFileSync(join(root, 'pkg/lib/types/nested', name), '')
  }
  // 源码被删掉的那个模块：四个产物都还在，且 js 是能成功 import 的真 ESM。
  writeFileSync(join(root, 'pkg/lib/types/deleted.js'), 'export const deleted = 1\n')
  for (const name of ['deleted.d.ts', 'deleted.d.ts.map', 'deleted.js.map']) {
    writeFileSync(join(root, 'pkg/lib/types', name), '')
  }
  return root
}

describe('pruneOrphanBuildOutputs', () => {
  it('deletes exactly the outputs whose source is gone, and invalidates that package state', () => {
    const root = fixture()
    const plan = planPrune(root, ['pkg'])
    expect(plan.orphans.sort()).toEqual([
      'pkg/lib/types/deleted.d.ts',
      'pkg/lib/types/deleted.d.ts.map',
      'pkg/lib/types/deleted.js',
      'pkg/lib/types/deleted.js.map',
    ])
    expect(plan.packages).toEqual(['pkg'])
    expect(plan.stateFiles).toEqual(['pkg/lib/tsconfig.host.tsbuildinfo'])

    pruneOrphanBuildOutputs(root, ['pkg'])
    expect(readdirSync(join(root, 'pkg/lib/types')).sort()).toEqual([
      'alive.d.ts',
      'alive.d.ts.map',
      'alive.js',
      'alive.js.map',
      'nested',
    ])
    expect(readdirSync(join(root, 'pkg/lib')).sort()).toEqual(['types'])
    // 子目录里被保住的产物证明按相对路径而不是按裸文件名比对源。
    expect(readdirSync(join(root, 'pkg/lib/types/nested')).sort()).toEqual(['deep.d.ts', 'deep.js'])
  })

  it('makes an import of the deleted module fail instead of silently resolving stale output', async () => {
    const root = fixture()
    const orphan = join(root, 'pkg/lib/types/deleted.js')
    // 先证明这份陈旧产物确实能 import 成功——这正是缓存放行的假绿风险。
    await expect(import(pathToFileURL(orphan).href)).resolves.toMatchObject({ deleted: 1 })

    pruneOrphanBuildOutputs(root, ['pkg'])
    // 换一个 URL 绕开 ESM 模块缓存，确保读的是磁盘。
    await expect(import(`${pathToFileURL(orphan).href}?after-prune`)).rejects.toThrow(/Cannot find module/u)
  })

  it('leaves a package alone when every output still has a source', () => {
    const root = mkdtempSync(join(tmpdir(), 'tzs-prune-clean-'))
    mkdirSync(join(root, 'pkg/src'), { recursive: true })
    mkdirSync(join(root, 'pkg/lib/types'), { recursive: true })
    writeFileSync(join(root, 'pkg/src/index.ts'), 'export {}\n')
    writeFileSync(join(root, 'pkg/lib/types/index.d.ts'), '')
    writeFileSync(join(root, 'pkg/lib/tsconfig.tsbuildinfo'), '{}')

    expect(planPrune(root, ['pkg'])).toEqual({ orphans: [], stateFiles: [], packages: [] })
  })

  it('finds nothing to prune in the real workspace tree it has just built', () => {
    const root = join(import.meta.dirname, '..')
    const packages = readdirSync(join(root, 'packages'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((area) =>
        readdirSync(join(root, 'packages', area.name), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => `packages/${area.name}/${entry.name}`),
      )
    expect(planPrune(root, [...packages, 'apps/cli', 'apps/desktop-host']).orphans).toEqual([])
  })
})
