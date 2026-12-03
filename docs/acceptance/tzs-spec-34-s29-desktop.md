Tzs v0.3.x — Agent-S29：AME v2 / M17 · 黄金样例 Q 桌面实机验收
================================================================

[基线、工作树与源码边界]
基线 SHA：260ecb1727677df69a3da19b66b19323292c4cbc（origin/main，Merge PR #28 feat/v03-w3b-release-gate）
工作树：D:\MyProject\Test.Project\personal-agent\work\v03-qa-s29
分支：qa/v03-s29-memory-desktop（自 origin/main 拉出，track origin/main）
运行时：node v24.22.3；pnpm v11.28.5（packageManager）；Electron 文件版本 44.7.0（TZS_ELECTRON_PATH=D:\PATH\electron）
依赖：pnpm install --frozen-lockfile → INSTALL_EXIT=0（28.8s），锁文件未改动
构建输入：从同源 worktree work\v03-w3b 复制 469 个 git-ignored lib/ 目录（robocopy，COPIED_LIB_DIRS=469）。
  两棵树源码字节一致：git -C work\v03-w3b diff --stat 24ab893..260ecb1 为空，且该树工作区干净，
  因此这是"同源产物复用"，不等于冷构建成功；冷构建在本机仍会失败（见下）。
  冷构建失败事实：pnpm run build:desktop-electron 首次执行报
  ERR_MODULE_NOT_FOUND node_modules/@tzs/compat/lib/index.js；补 lib/ 后 BUILD_EXIT=0。
写名单内改动：
  M apps/web/src/views/MemoryInspector.tsx
  A apps/web/tests/s29-memory-inspector-filter.spec.tsx
  A apps/desktop-host/tests/s29-memory-inspector.e2e.spec.ts
  A packages/context/ame-memory/tests/s29-migration-parity.spec.ts
  A docs/acceptance/tzs-spec-34-s29-desktop.md
未触碰：锁文件、编排存储（orchestrator.sqlite/agent-runs.sqlite/context-ledger.sqlite）、apps/desktop/electron/*、
  packages/orchestration/api/src/v03-routes.ts、apps/desktop-host/src/*、R15 参考目录（D:\DeepSeek_Harness、
  D:\DeepSeek_Harness_tools、dsh-synapse-main、agent-autoloop-main）。
所有桌面实测使用独立 TZS_STATE_DIR（mkdtemp）与可重建的 ame.sqlite 测试库，测试结束即丢弃。

[组件回归：AME v1 → v2 迁移]
命令：node node_modules/vitest/vitest.mjs run packages/context/ame-memory/tests --pool=threads --maxWorkers=1 --reporter=verbose
COMPONENT_EXIT=0 — Test Files 4 passed (4)，Tests 32 passed (32)，1.22s
  含新增 s29-migration-parity.spec.ts > carries every v1 row, index, and search hit across the upgrade and records the matrix 248ms
  以及既有 migration-v2.spec.ts(5) / memory.spec.ts(15) / decay-and-consolidation.spec.ts(11)

v1→v2 迁移矩阵（用规范 V1_DDL 建真 v1 库，非手写近似；before 为 v1 文件直读，after 为 store 打开后直读）
  维度              before(v1)                                                       after(v2)
  user_version      1                                                                2
  memory_entry 列   12（id,type,scope,entity,attribute,value_text,excerpt,status,    17（+access_count,last_accessed_at,pinned,
                    version,evidence_refs,created_at,updated_at）                    decay_score,consolidated_into）
  索引              6（episode_scope_created, episode_session,                       8（+memory_entry_consolidated_into,
                    memory_consolidation_episode, memory_entry_entity_attr,          memory_entry_decay）
                    memory_entry_scope_status, memory_operation_memory）
  memory_entry 行   102                                                              102
  active/archived   101 / 1                                                          101 / 1
  memory_operation  101                                                              101
  memory_fts 行     102                                                              102
  FTS 命中          100（"retry policy decision" @ project:tzs）                     100（同一集合，searchParity=true）
  外域命中          0（workspace:foreign 对同一短语）                                0（scope 仍为 SQL 硬过滤）
  新列默认值        —                                                                accessCount 0 / lastAccessedAt null /
                                                                                     pinned false / decayScore 1 /
                                                                                     consolidatedInto null / version 1
  stats              —                                                                project:tzs {total 101, active 100, archived 1, pinned 0,
                                                                                     consolidated 0}；foreign {total 1, active 1}
  二次打开          —                                                                17 列不变（不重复迁移），schemaVersion()=2
真实缺陷记录：首版夹具把 memory_consolidation 写成 (id, consolidated_entry_id, source_entry_id)，
  迁移在 store.ts:306 抛 "no such column: episode_id"。v1 真实列为
  (idempotency_key PK, episode_id, memory_id, processed_at) STRICT — 之前未在任何文档中记录，已写入本报告。

[Host 回归：内存路由与持久化]
命令：node node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1
HOST_E2E_EXIT=0 — 3 passed，8.33s
  ✓ Q: scopes AME queries and reverses a 100-entry decay merge through Host HTTP 3052ms
  ✓ K/V 4720ms、O 559ms
覆盖点（既有用例，未改）：跨 scope 的 entries/archive 返回 404；POST /memory/consolidate 归档 100 条并保 pinned/recent 活跃；
  rollback 逐条复原；stats 一致；foreign scope 完全不受影响。

[桌面实机：Electron → Host → SQLite]
用例：apps/desktop-host/tests/s29-memory-inspector.e2e.spec.ts（真实 Electron 窗口 + 真实 primary-runtime Host + 真实 ame.sqlite）
命令：$env:TZS_ELECTRON_PATH="D:\PATH\electron"；$env:TZS_S29_EVIDENCE_DIR="%TEMP%\s29-evidence"；
      node node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/s29-memory-inspector.e2e.spec.ts --pool=threads --maxWorkers=1
DESKTOP_EXIT=0 — 1 passed，52.68s（总 53.34s）
  驱动方式：CDP（--remote-debugging-port）连入真实 BrowserWindow，只用 DOM 操作 UI（点击/输入），
  每次 UI 动作后经 window.tzsShell.getHostConnection() 取 Bearer token 直接打 /api/v1/memory/* 交叉核对，
  并用只读 sqlite 连接直读 ame.sqlite 校验落盘。座位入口为侧栏"记忆"→ 记忆检查器。

  步骤 1 检索（作用域加载）
    载入 workspace:fixture → 面板 25 行，标题 "活跃 102 · 归档 0"；Host stats 与库直读同为 active 102 / archived 0。
  步骤 2 检索（跨页）
    筛选 "batch 7 records" → 1 行（webhook batch 7 records the retry policy decision.）。
    筛选 "batch 90 records" → 1 行（webhook batch 90 …）。修复前该查询在 UI 返回 0 行而 store.search 能命中 mem-old-090，
    见"实测缺陷 D1"。
  步骤 3 Pin
    点"固定" → 行变 "active · v2 / 取消固定"；
    Host GET /memory/entries?memoryId=mem-old-007 → pinned true, version 2, decayScore 1, consolidatedInto null；
    stats pinned 1 → 2。
  步骤 4 操作历史与 Diff
    点"版本历史" → 历史两条：create v1、update v2；Diff 文本
      version: 1 → 2 / pinned: false → true / createdAt、updatedAt 变化。
    操作标识：memory_operation 由 pinMemory 追加（opType=update, version=2, actor=console）。
  步骤 5 合并
    点"合并低热度记忆" → 合并 1 组，归档 99 条（100 条旧记忆中 mem-old-007 已固定被保护）。
    面板 "查看合并结果" → 来源 99 行 + 历史摘要 1 条。
    库直读：{total 103, active 4, archived 99, pinned 2, decayed 1, consolidated 99, consolidatedParents 1}；
    对照 foreign：{total 1, active 1, archived 0, consolidated 0} —— scope 隔离成立。
  步骤 6 撤回
    点"撤销合并" → 库直读 {total 103, active 102, archived 1, pinned 2, consolidated 0}；
    mem-old-003 回到 active、consolidatedInto null、v3；合并条目状态 archived（不物理删除）。
  步骤 7 重启复验
    window.close() 优雅退出（退出码 0，锁 <stateDir>/orchestrator.lock 释放），同一 state dir 重新拉起 →
    面板 "活跃 102 · 归档 1"，可见 pinned 行；mem-old-003 历史为 create → archive → rollback；
    库直读仍为 {total 103, active 102, archived 1, pinned 2, consolidated 0}。
  退出码：DESKTOP_EXIT=0（用例进程）；窗口 close 后 Shell 进程 exit 0。

  脱敏证据（%TEMP%\s29-evidence，路径与 token 未包含在图片内）
    s29-01-opened.png            34019 B  窗口与侧栏"记忆"座位
    s29-02-loaded.png            70965 B  作用域加载，活跃 102 · 归档 0
    s29-03-pinned.png            49591 B  Pin 后 v2 / 取消固定
    s29-04-history-diff.png      72513 B  create/update 与 pinned: false → true
    s29-05-merge-inspected.png  131466 B  99 条来源 + 合并摘要
    s29-06-rolled-back.png      133024 B  撤销后行恢复
    s29-07-restarted.png         70368 B  重启后 活跃 102 · 归档 1 + create/archive/rollback
    s29-desktop-report.json       2633 B  上述全部计数的机器可读记录
  说明：截图仅含测试夹具内容（webhook batch N records the retry policy decision.），无真实用户数据、无 token、
  无绝对路径文本。01–07 均为 1602x1020 的窗口原始截图。

[实测缺陷]
D1（已修，属"实测确认的 S29 缺陷"）检索只作用于已加载页
  apps/web/src/views/MemoryInspector.tsx:58 原实现为
    data?.items.filter(row => row.excerpt.toLowerCase().includes(filter))
  而 apps/web/src/api/wave2.ts:195 把 limit 固定为 25，因此第 26 条之后的记忆在面板中永远检索不到。
  实测：筛 "batch 90 records" → [] 面板；同库 store.search({q:'batch 90 records'}) → ['mem-old-090']。
  修复：以 Host 的 cursor 分页把作用域扫到命中为止（最多 8 页 = 200 行，与 MAX_PAGE_LIMIT 对齐），
  仍保留"筛选的是带 pin/热度状态的列表行"这一语义，未改用 GET /memory/search（MemoryHit 不含 pinned/decayScore）。
  上限以 shortcut 注释标注在 FILTER_SCAN_PAGES 处。回归：apps/web/tests/s29-memory-inspector-filter.spec.tsx。
  边界：这是分页扫描，不是 SQL 过滤；scope 超过 200 行时 UI 仍会截断（已注释，需 Host 侧过滤接口才能根治）。
D2（未修，仅记录，超出写名单）面板没有把真实 FTS 检索暴露出来
  Host 已有 GET /memory/search（packages/orchestration/api/src/routes.ts:1234 → searchMemory，桌面宿主在
  apps/desktop-host/src/index.ts:779 注入 createMemorySearchHandler），但 apps/web/src/api/wave2.ts 没有任何
  memorySearch 方法，Inspector 也没有搜索框走该路由。M17/Q 的"检索"目前由列表筛选承担。
  建议交收官组：给 wave2.ts 增加 memorySearch(scope, q)，Inspector 增加 FTS 检索入口。
D3（未修，仅记录）合并摘要拼接未做语义压缩
  consolidation-engine.ts 的 defaultConsolidationSummary 以 " | " 拼接去重摘要，99 条合并后条目文本长达数千字符
  （截断上限 MAX_EXCERPT_LENGTH=4000）。功能可用、可逆，但不是"精华条目"的语义提炼。属 S29.2 范围外实现细节。
D4（记录，非 S29 缺陷）冷构建不可复现
  全新 worktree 直接 pnpm run build:desktop-electron 必失败（缺 @tzs/* lib/），需先全量 build 或复用同源 lib/。
  影响：本报告中的桌面实测建立在"同源 lib/ 复用"之上，不是从零构建。

[静态与合规]
typecheck：node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope typecheck → TYPECHECK_EXIT=0
  host-typert ✔ 14218ms / host-references ✔ / client-references ✔ / host-program ✔ / client-program ✔
oxlint（改动 4 文件）：OXLINT_EXIT=0 — 0 warnings, 0 errors
web 单测：node node_modules/vitest/vitest.mjs run apps/web/tests --pool=threads --maxWorkers=1
  WEB_TESTS_EXIT=0 — 7 files / 31 tests
typecheck 修复说明：新增桌面用例初版放在 apps/desktop/tests/，被 tsconfig.client.json 的
  "apps/desktop/**/*.ts" 吸入 client 程序并拖入 Host 面源码，触发 14 条 TS6307；
  移到 apps/desktop-host/tests/（tsconfig.host.json 已 include）后两端 tsc 均为 0 错误。未改任何 tsconfig。

[未验证 / 遗留]
- 安装包未重打：本次未跑 pnpm run package:win，故没有 NSIS/win-unpacked 新哈希；桌面证据来自
  dist-electron + dist-runtime + web/dist 的开发态产物（与本仓既有 W3B 证据同路径）。
- 真实模型调用未涉及：Pin/合并/撤回均由操作者手动触发，衰减任务本身（定时 recompute）未在实机上跑满一个 30 天半衰期。
  夹具用 decay_score=0 + 2020 时间戳直接构造"已衰减"状态。
- D2/D3/D4 未修；D1 的 200 行上限未消除。
- 未修改 shared Host 路由与桌面启动文件，因此没有需要上交收官组的复现（D2 是功能缺口，非回归）。
