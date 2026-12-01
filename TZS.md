# TZS.md — Tzs 仓库工程规范（进入仓库先读这一页）

本文件是 Tzs 仓库的入口规范。最高依据是
`feasibility-study/19-dsh-ecosystem-integration-and-ponytail-spec.md`（下称 TZS-SPEC-19）；
本文件不复述验收标准，只把每天都要用到的纪律写在一页里。冲突时以 TZS-SPEC-19 为准。

## 复用优先

**「复用」不等于「import」。** 任何新增源文件在创建前，先走合适性四问，再选形态，最后在文件首块注释写证据行。
查过但判定不合适（附四问理由）是合格的复用决策；查都没查就自造是不合格的。
门禁检查的是证据行是否存在且可解析，不是「有没有 import」。

六种形态（TZS-SPEC-19 §7 R7）：F1 直接依赖、F2 工作区依赖、F3 别名挂载（仅兼容层）、
F4 抄写适配、F5 规格重写、F6 自造。

```
复用形态: F2 | 来源: packages/context/context-forge:src/budget.ts:112
复用形态: F4 | 来源: DSH 0.2.2-rc.5 @01b3962 packages/client/ui-conversation:src/skeleton/InputBar.tsx:540
复用形态: F5 | 来源: SA 原型 src/core/stage.ts:9-21（仅取分类表，代码全新）
复用形态: F6 | 四问全否：<Q1 理由> / <Q2 理由> / <Q3 理由> / <Q4 理由>
```

合适性四问（缺一即降级到下一形态）：Q1 语义同构吗（签名、边界行为、错误语义三者都要同）；
Q2 依赖方向合法吗（不逆流、不跨层）；Q3 实例必须唯一吗（Cordis、React、zod、schemastery、
typert-protocol 只允许 F1/F2/F3，永不 F4）；Q4 演化要跟随吗（F4 必须写 `sync-upstream: yes|no`）。

**复用判定以 `package.json` 的 `description` 与导出签名为准，不以名字像为准。**
跨 `packages/<域>/` 边界复用需显式说明契约一致性。找不到就按第七条做最小实现，不要为了复用而引入耦合。

四种假复用一律禁止：名字像就 import；为复用而逆流；把别名（`DSH_TO_TZS_PACKAGE_ALIASES`）当移植；
抄组件带依赖。

不查的对象（TZS-SPEC-19 附录 E.2）：`feasibility-study/**`、`tools/**`、`docs/**`、
`**/tests/**`、`**/*.spec.ts(x)`、`lib/**`、`*.d.ts`、`docs/cordis-api/catalog.txt`、单文件 < 20 行。
确实无上游可复用、又不足 20 行时无需声明。

门禁：`pnpm run check:reuse`（`scripts/check-reuse-evidence.ts`），与 `check:identity` 同级，
排在 CI 第 13 步。`SKIP_REUSE=1` 只在 `feasibility-study/` 与 `tools/` 下生效。

## 单切片施工

一个切片 = 一次 6 步闭环，走完才允许进下一片：

1. 读：定位小切片，读完「开发前调查」列出的源码与规格条款。
2. 定契约：先写测试与夹具，确认未改生产代码前能准确复现缺失行为（红灯）。
3. 写代码：按步骤实施；新建 ≥20 行的 `.ts`/`.tsx` 首块注释写证据行。
4. 局部验证：跑完本切片全部单测、边界、异常与回归，无编译错误、无新增 lint error。
5. 归档证据：`docs/acceptance/` 下按字段模板追加记录（切片/用例、规格依据、快照 SHA-256、
   原失败与根因、变更摘要、验证命令与结果、Trace/健康/脱敏、下一可执行切片）。
6. 门禁守恒：交付标准缺任一条，禁止进入下一小切片。

Windows 16 GiB 基线：构建带 `--serial`，`NODE_OPTIONS=--max-old-space-size=8192`、
`RAYON_NUM_THREADS=1`、`TOKIO_WORKER_THREADS=1`；单测 `--maxWorkers 1`（或 `--pool=threads --maxWorkers=2`）。
不删旧测试，不降验收标准。

## R15 本机 DSH 目录只读

`D:\DeepSeek_Harness` 与 `D:\DeepSeek_Harness_tools` 是操作者环境，不是仓库的输入、缓存或工作区。
开发、测试、打包、探针和一次性脚本一律不得移动、重命名、删除、覆盖或原地改写这两个目录下的任何文件。

需要其中的插件、工件、快照或配置时，先复制到隔离目录（`.tmp-qa/` 或临时目录），在副本上操作。
Windows 复制唯一合法方式是 `robocopy <源> <副本> /E /SJ`（退出码 < 8 视为成功），
`Copy-Item -Recurse` 会展开 pnpm junction 导致 `Cannot find package`。
副本用完即清理，否则 `check:identity` 会扫到 `.tmp-qa/` 造成大量误报。

只读探测必须来自显式配置或环境变量，不得作为默认兜底路径写进产品代码（R12：源码不绑盘符）。
