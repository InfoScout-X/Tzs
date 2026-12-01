/**
 * Reference-stable localized label bundles for `@tzs/client-ui-primitives`
 * (`MarkdownText`, `DiffBlock`, `TerminalBlock`, `ReadBlock`, `SearchBlock`, `JsonTree`).
 */

import type {
  CodeToolbarLabels,
  DiffBlockLabels,
  JsonTreeLabels,
  MarkdownLabels,
  ReadBlockLabels,
  SearchBlockLabels,
  TerminalBlockLabels,
} from '@tzs/client-ui-primitives'
import type { Locale } from '../shell/AppShell.tsx'

export interface PrimitiveLabelBundle {
  readonly codeToolbar: CodeToolbarLabels
  readonly markdown: MarkdownLabels
  readonly diff: DiffBlockLabels
  readonly terminal: TerminalBlockLabels
  readonly read: ReadBlockLabels
  readonly search: SearchBlockLabels
  readonly jsonTree: JsonTreeLabels
}

function buildBundle(locale: Locale): PrimitiveLabelBundle {
  const zh = locale === 'zh-Hans'
  const codeToolbar: CodeToolbarLabels = {
    codeLabel: zh ? '代码' : 'Code',
    wrapLabel: zh ? '自动换行' : 'Wrap lines',
    unwrapLabel: zh ? '取消换行' : 'Unwrap lines',
  }
  const copy = zh ? '复制' : 'Copy'
  const copied = zh ? '已复制' : 'Copied'
  return {
    codeToolbar,
    markdown: {
      code: {
        copyLabel: copy,
        copiedLabel: copied,
        toolbarLabels: codeToolbar,
      },
      footnotes: zh ? '脚注' : 'Footnotes',
    },
    diff: {
      ...codeToolbar,
      copy,
      copied,
      collapseAria: zh ? '收起差异' : 'Collapse diff',
      collapse: zh ? '收起' : 'Collapse',
      expandAria: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Expand ${String(hidden)} hidden lines`),
      expand: (hidden: number) => (zh ? `展开全部（+${String(hidden)} 行）` : `Show ${String(hidden)} more lines`),
    },
    terminal: {
      commandLine: (line: number) => (zh ? `第 ${String(line)} 行命令` : `Command line ${String(line)}`),
      signal: (sig: string) => (zh ? `信号 ${sig}` : `Signal ${sig}`),
      exitCode: (code: number) => (zh ? `退出码 ${String(code)}` : `Exit ${String(code)}`),
      noExitCode: zh ? '无退出码' : 'No exit code',
      running: zh ? '运行中' : 'Running',
      failed: zh ? '失败' : 'Failed',
      done: zh ? '完成' : 'Done',
      copy,
      copied,
      noOutput: zh ? '（无输出）' : '(No output)',
      collapseAria: zh ? '收起终端输出' : 'Collapse output',
      collapse: zh ? '收起' : 'Collapse',
      expandAria: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Expand ${String(hidden)} hidden lines`),
      expand: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Show ${String(hidden)} more lines`),
    },
    read: {
      ...codeToolbar,
      window: (shown: number, total: number) =>
        zh ? `显示 ${String(shown)} / 共 ${String(total)} 行` : `Showing ${String(shown)} of ${String(total)} lines`,
      copy,
      copied,
      collapseAria: zh ? '收起文件内容' : 'Collapse file',
      collapse: zh ? '收起' : 'Collapse',
      expandAria: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Expand ${String(hidden)} hidden lines`),
      expand: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Show ${String(hidden)} more lines`),
    },
    search: {
      pathsSummary: (shown: number, total: number, truncated: boolean) =>
        zh
          ? truncated
            ? `显示前 ${String(shown)} 个文件 / 共 ${String(total)} 个`
            : `共 ${String(total)} 个文件`
          : truncated
            ? `Showing ${String(shown)} of ${String(total)} files`
            : `${String(total)} files`,
      matchesSummary: (shown: number, total: number, files: number, truncated: boolean) =>
        zh
          ? truncated
            ? `显示 ${String(shown)} / 共 ${String(total)} 处匹配（${String(files)} 个文件）`
            : `${String(total)} 处匹配（${String(files)} 个文件）`
          : truncated
            ? `Showing ${String(shown)} of ${String(total)} matches across ${String(files)} files`
            : `${String(total)} matches across ${String(files)} files`,
      copy,
      copied,
      noResults: zh ? '无匹配结果' : 'No matches found',
      collapseAria: zh ? '收起搜索结果' : 'Collapse results',
      collapse: zh ? '收起' : 'Collapse',
      expandAria: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Expand ${String(hidden)} hidden lines`),
      expand: (hidden: number) => (zh ? `展开其余 ${String(hidden)} 行` : `Show ${String(hidden)} more lines`),
    },
    jsonTree: {
      copyValue: zh ? '复制值' : 'Copy value',
      copyJson: zh ? '复制紧凑 JSON' : 'Copy compact JSON',
      copyPath: zh ? '复制路径' : 'Copy path',
      copyPrettyJson: zh ? '复制格式化 JSON' : 'Copy formatted JSON',
      copyCompactJson: zh ? '复制紧凑 JSON' : 'Copy compact JSON',
      copied,
      copyFailed: zh ? '复制失败' : 'Copy failed',
      collapseNode: zh ? '收起节点' : 'Collapse node',
      expandNode: zh ? '展开节点' : 'Expand node',
      copyButtonTitle: (action: string) => action,
    },
  }
}

const CACHE: Partial<Record<Locale, PrimitiveLabelBundle>> = {}

export function getPrimitiveLabels(locale: Locale): PrimitiveLabelBundle {
  CACHE[locale] ??= buildBundle(locale)
  return CACHE[locale]!
}
