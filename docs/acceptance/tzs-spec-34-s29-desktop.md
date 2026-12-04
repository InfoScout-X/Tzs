Tzs v0.3.x — Agent-S29：AME v2 / M17 · 黄金样例 Q 桌面实机验收
================================================================

[基线、工作树与源码边界]
基线 SHA：260ecb1727677df69a3da19b66b19323292c4cbc（origin/main，Merge PR #28 feat/v03-w3b-release-gate）
工作树：D:\MyProject\Test.Project\personal-agent\work\v03-qa-s29
分支：qa/v03-s29-memory-desktop（自 origin/main 拉出，track origin/main），PR InfoScout-X/Tzs#31
首轮验收 commit：20117a9a0293cb73f57eb21a60aff188d2e520d8
  该 commit 的双平台 CI（run 47085297615）在 ubuntu-latest 与 windows-latest 均 fail，唯一失败用例为
  s29-memory-inspector.e2e.spec.ts 的 Electron 环境缺失守卫；其余 10 个 e2e 文件、35 个用例全绿。
  本轮据此修两个验收阻塞：检索漏项、实机用例被常规 e2e 误收集。
运行时：node v24.22.3；pnpm v11.28.5（packageManager）；Electron 文件版本 44.7.0（TZS_ELECTRON_PATH=D:\PATH\electron）
依赖：pnpm install --frozen-lockfile → INSTALL_EXIT=0（28.8s），锁文件未改动
构建：本轮跑通全量构建 node node_modules/tsx/dist/cli.mjs scripts/build.ts
  BUILD_EXIT=0 — "build PASS — 6 gate(s) in 39203 ms"，6 worker
  （host-typert 16220ms / client-references 1319ms / host-references 4069ms / bundle 12819ms /
   client-check 4308ms / host-check 6077ms）
  说明：工作树初始化时 lib/ 曾从同源 worktree work\v03-w3b 复制（469 个目录，两棵树源码字节一致），
  故本树仍非"空目录冷构建"；但本轮改动后的全部产物（apps/desktop-host/lib、dist-runtime、dist-electron、
  apps/web/dist）均由本次全量构建重新生成，不是复用旧包。冷构建缺陷见 D4。
写名单内改动（本轮）：
  M packages/orchestration/api/src/v03-routes.ts   （memory.entries 端口增加可选 query 参数）
  M apps/desktop-host/src/v03-management.ts        （Host 侧 excerpt LIKE 过滤）
  M apps/web/src/api/wave2.ts                      （memoryEntries 增加 query 参数）
  M apps/web/src/views/MemoryInspector.tsx         （检索改为 Host 侧作用域查询 + 取消/迟到防护）
  M apps/web/tests/s29-memory-inspector-filter.spec.tsx  （6 例，覆盖漏项/迟到/失败/隔离）
  A apps/desktop-host/tests/s29-memory-retrieval.e2e.spec.ts （Host 检索回归，默认 e2e 车道）
  R apps/desktop-host/tests/s29-memory-inspector.e2e.spec.ts → s29-memory-inspector.desktop.spec.ts
  A vitest.desktop.config.ts                       （显式桌面验收入口）
  M vitest.config.ts                               （exclude 增加 **/*.desktop.spec.ts，一行）
  A packages/context/ame-memory/tests/s29-migration-parity.spec.ts
未触碰：锁文件、编排存储（orchestrator.sqlite/agent-runs.sqlite/context-ledger.sqlite）、apps/desktop/electron/*、
  packages/context/ame-memory/src/*、R15 参考目录（D:\DeepSeek_Harness、D:\DeepSeek_Harness_tools、
  dsh-synapse-main、agent-autoloop-main）。
  会话分页契约（sessionFragment/sessionFragments、history.index 形参、indexPage）与 S34 PR #29 的改动区域无交集，
  已逐个文件核对差异后保留原样。vitest.config.ts 上与 PR #29 唯一的相邻处是 exclude 数组（本轮加一行）
  与它新增的 archive-performance project（不同区段），语义互不影响。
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
命令：node node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts \
      apps/desktop-host/tests/v03-host-api.e2e.spec.ts apps/desktop-host/tests/s29-memory-retrieval.e2e.spec.ts \
      --pool=threads --maxWorkers=1
HOST_E2E_EXIT=0 — 2 files / 4 tests，16.02s
  ✓ Q: scopes AME queries and reverses a 100-entry decay merge through Host HTTP 2928ms
  ✓ K/V 5435ms、O 498ms
  ✓ S29 retrieval: a Host-side query pages through every match in the scope 3104ms
覆盖点（既有用例，未改）：跨 scope 的 entries/archive 返回 404；POST /memory/consolidate 归档 100 条并保 pinned/recent 活跃；
  rollback 逐条复原；stats 一致；foreign scope 完全不受影响。

[检索回归：Host 侧作用域查询与游标翻页]
用例：apps/desktop-host/tests/s29-memory-retrieval.e2e.spec.ts（仅需 Host 进程，无 Electron，留在默认车道）
夹具：workspace:fixture 内 250 行 mem-000..249，摘要 "alpha webhook batch N records the retry policy decision."，
  其中仅 mem-200 追加 " zeta"；mem-210 置 pinned；另有 mem-escape（含字面下划线）与 workspace:foreign 的 mem-foreign。
实测断言（全部通过，3.10s）：
  1) q=alpha 经游标翻页共 251 条，无重复、无 mem-foreign；
  2) 第一页（limit=100）含 mem-010、不含 mem-210，nextCursor != null；行字段完整 17 个键
     （含 pinned/decayScore/status/version/consolidatedInto），故检索结果行仍可 Pin、看热度、看历史；
  3) 第三页的 mem-210 返回 pinned=true / version=1（保护状态跨页不丢）；
  4) q=zeta 只返回 ['mem-200']，而未过滤的第一页并不含它 —— 即"只有第 201 条命中"；
  5) q=no-such-needle → items [] 且 nextCursor null（真无匹配，与截断可区分）；
  6) q=alpha_ → ['mem-escape']（LIKE 通配符已转义）；
  7) workspace:foreign + q=alpha → ['mem-foreign']（外域同名不串）；
  8) archive mem-042 后 q='batch 42 ' 仍返回 {id mem-042, status archived}（归档来源仍可检回以供撤回）；
  9) 空白 q=' ' → HTTP 400（invalid-params）。

[测试分层]
问题：首轮把实机用例放在 apps/desktop-host/tests/s29-memory-inspector.e2e.spec.ts，被
  vitest.e2e.config.ts 的 apps/*/tests/**/*.e2e.spec.ts 收集，而 GitHub 的两个 runner 都不带 Electron，
  导致 ubuntu-latest / windows-latest 的 pnpm test:e2e 双平台 fail（run 47085297615）。
修复：用例改名为 s29-memory-inspector.desktop.spec.ts（脱离 *.e2e.spec.ts glob），
  新增 vitest.desktop.config.ts（include apps/*/tests/**/*.desktop.spec.ts，passWithNoTests:false，
  testTimeout 300s）与 package.json 脚本 "test:desktop": "vitest run --config vitest.desktop.config.ts"。
  仍留在 apps/desktop-host/tests/ —— tsconfig.host.json 已 include 该路径并引用 packages/context/ame-memory；
  若挪到 apps/desktop/tests/ 会被 tsconfig.client.json 的 "apps/desktop/**/*.ts" 吸入 client 程序，
  触发 TS6307（首轮已实测），因此不动 tsconfig。
默认车道验证：node node_modules/vitest/vitest.mjs list --config vitest.e2e.config.ts
  E2E_LIST_EXIT=0 — 共 36 个用例；s29-memory-inspector.desktop 收集数 = 0；s29-memory-retrieval 收集数 = 1。
改名后的第二处泄漏（本轮实测发现并修掉）：*.desktop.spec.ts 仍匹配 vitest.config.ts 单元车道的
  apps/*/tests/**/*.spec.ts，于是 pnpm test 会把实机用例拉进 unit project 并因缺 Electron 失败
  （UNIT 首跑：2 failed / 4841 passed，其中一条即该用例 8ms 失败）。修法是在 vitest.config.ts 的
  exclude 增加 '**/*.desktop.spec.ts' 一行（附注释说明它需要本机 Electron 与独立 config），
  未改任何 include、未动 unit/browser-io 两个 project 的分组与其它排除项。重跑 UNIT_EXIT=0。
缺环境时的失败形态（显式车道）：缺 TZS_ELECTRON_PATH → "Set TZS_ELECTRON_PATH to a directory holding electron.exe
  before running S29 desktop acceptance."；缺产物 → "Missing <main.cjs|apps/web/dist> at <path>.
  Run pnpm run build:desktop-electron first." 两者都是直接抛错，不会静默跳过。

[桌面实机：Electron → Host → SQLite]
用例：apps/desktop-host/tests/s29-memory-inspector.desktop.spec.ts（真实 Electron 窗口 + 真实 primary-runtime Host + 真实 ame.sqlite）
命令：$env:TZS_ELECTRON_PATH="D:\PATH\electron"；$env:TZS_S29_EVIDENCE_DIR="%TEMP%\s29-evidence-turn2"；
      node node_modules/vitest/vitest.mjs run --config vitest.desktop.config.ts --pool=threads --maxWorkers=1
DESKTOP_EXIT=0 — 1 passed，66.98s（总 67.74s）
  驱动方式：CDP（--remote-debugging-port）连入真实 BrowserWindow，只用 DOM 操作 UI（点击/输入），
  每次 UI 动作后经 window.tzsShell.getHostConnection() 取 Bearer token 直接打 /api/v1/memory/* 交叉核对，
  并用只读 sqlite 连接直读 ame.sqlite 校验落盘。座位入口为侧栏"记忆"→ 记忆检查器。
  产物来源：apps/desktop/dist-electron/{main,preload}.cjs、apps/desktop/dist-runtime/primary-runtime/index.mjs、
  apps/web/dist —— 均由本轮 19:04 的构建生成（web bundle 哈希 index-BSYKy1Qo.js）。

  步骤 1 检索（作用域加载）
    载入 workspace:fixture → 面板 25 行，标题 "活跃 102 · 归档 0"；Host stats 与库直读同为 active 102 / archived 0。
  步骤 2 检索（跨页，同作用域内复查）
    筛选 "batch 7 records" → 1 行（webhook batch 7 records the retry policy decision.）。
    筛选 "batch 90 records" → 1 行（webhook batch 90 …）。首轮修复前该查询在 UI 返回 0 行而 store.search 能命中
    mem-old-090，见"实测缺陷 D1"；本轮该查询由 Host 执行，逐步留证见"[检索回归]"。
  步骤 2b 检索（真跨页：只有第 201 条命中）
    切到 workspace:paged（250 行）→ 标题 "活跃 250 · 归档 0"，面板 25 行；
    输入 "needle-zeta" → 面板只剩 1 行 "paged batch 200 needle-zeta"，该行是 250 行里第 201 条，
    首轮实现在此处必然显示"当前没有匹配条目"。该行仍带 active · v1、热度条与 固定/归档/版本历史 三个操作。
    再输入 "needle-absent" → 面板显示 "当前没有匹配条目。"（真无匹配，与"截断"可区分）。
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

  脱敏证据（%TEMP%\s29-evidence-turn2，路径与 token 未包含在图片内）
    s29-01-opened.png            34019 B  窗口与侧栏"记忆"座位
    s29-02-loaded.png            70489 B  作用域加载，活跃 102 · 归档 0
    s29-02b-paged-hit.png        46063 B  workspace:paged 250 行中第 201 条命中 needle-zeta
    s29-03-pinned.png            47450 B  Pin 后 v2 / 取消固定
    s29-04-history-diff.png      70399 B  create/update 与 pinned: false → true
    s29-05-merge-inspected.png  131123 B  99 条来源 + 合并摘要
    s29-06-rolled-back.png      132603 B  撤销后行恢复
    s29-07-restarted.png         70391 B  重启后 活跃 102 · 归档 1 + create/archive/rollback
    s29-desktop-report.json       2633 B  上述全部计数的机器可读记录
  说明：截图仅含测试夹具内容（webhook batch N records the retry policy decision.），无真实用户数据、无 token、
  无绝对路径文本。01–07 均为 1602x1020 的窗口原始截图。

[实测缺陷]
D1（首轮已修，本轮重做为 Host 侧查询）检索只作用于已加载页
  首轮修法：在 apps/web/src/views/MemoryInspector.tsx 里用 cursor 循环扫描，最多 8 页 = 200 行，命中即 break。
  该修法仍有两个验收级缺陷（本轮实测确认）：
    (a) 命中即 break → 第一页命中后，后续页的匹配被整体丢掉；
    (b) 上限 200 行 → 只有第 201 条命中时，面板显示"当前没有匹配条目"，与真无匹配不可区分。
  实测（%TEMP% 探针，seed 100 条 2020 时间戳）：筛 "batch 90 records" 面板 []，同库 store.search 命中
  mem-old-090；切到 250 行的 workspace:paged 后筛 "needle-zeta"（只在第 201 条，即 mem-200）面板仍 []。
  本轮修复：把查询下推到 Host。
    packages/orchestration/api/src/v03-routes.ts:63   memory.entries 端口增加可选 query 形参
    packages/orchestration/api/src/v03-routes.ts:263  GET memory/entries 解析 q（string('q', ..., 1000)，空白 → 400）
    apps/desktop-host/src/v03-management.ts          WHERE ... AND excerpt LIKE ? ESCAPE '\'，复用既有 after(cursor)
                                                     编解码与 created_at DESC, id ASC 排序，limit 仍 1..100
    apps/web/src/api/wave2.ts:193                    memoryEntries(scope, signal?, memoryId?, cursor?, query?)
    apps/web/src/views/MemoryInspector.tsx           list 与 stats 拆成两个 effect；用 sequence ref + AbortController
                                                     丢弃迟到响应；失败显示 role=alert；查询串进入 key，
                                                     作用域/关键词变化即重查
  为什么不用 GET /memory/search：该路由的 MemorySearchInput 没有 cursor（packages/orchestration/api/src/routes.ts
  searchMemory 只组 q/trigram/scope/limit），且 searchMemoryWithDiagnostics 硬编码 status != 'archived'
  （packages/context/ame-memory/src/search.ts:138），会隐藏合并后的归档来源，导致"查看合并结果/撤回"失效。
  改用既有 memory/entries 路由保持同一 row 契约（17 个字段全在），检索结果行照常可 Pin、看热度、看历史。
  边界与取舍：LIKE 走 excerpt 一列（面板展示的就是 excerpt；仅 entity/attribute 命中而 excerpt 不含时会出现
  "行可见但看起来不该被命中"的观感问题），且暂未走 FTS 索引，已按约定在 v03-management.ts 内以
  "shortcut: unindexed LIKE per page; add an FTS-backed path if a scope outgrows a few thousand rows." 标注。
  回归：apps/desktop-host/tests/s29-memory-retrieval.e2e.spec.ts（9 组断言，含第 201 条命中、真无匹配、
  首末页双命中、外域隔离、归档来源可检回、通配符转义、空白 q 400）；
  apps/web/tests/s29-memory-inspector-filter.spec.tsx（6 例，含迟到响应、失败提示、切作用域重查、外域同名不串）。
D2（本轮发现，第三轮修复）面板没有把检索做成独立 FTS 入口
  Host 已有 GET /memory/search（packages/orchestration/api/src/routes.ts:1234 → searchMemory，桌面宿主在
  apps/desktop-host/src/index.ts:779 注入 createMemorySearchHandler），但该路由无 cursor 因而无法分页，
  且过滤掉 archived；apps/web/src/api/wave2.ts 仍无 memorySearch 方法。
  建议交收官组：给该路由补 cursor 与 includeArchived，再让面板提供独立的 FTS 检索框（与当前"作用域内筛选"并存）。
D3（本轮发现，第三轮修复）合并摘要拼接未做语义压缩
  consolidation-engine.ts 的 defaultConsolidationSummary 以 " | " 拼接去重摘要，99 条合并后条目文本长达数千字符
  （截断上限 MAX_EXCERPT_LENGTH=4000）。功能可用、可逆，但不是"精华条目"的语义提炼。属 S29.2 范围外实现细节。
D4（记录，非 S29 缺陷）空目录冷构建不可复现
  全新 worktree 直接 pnpm run build:desktop-electron 必失败（缺 @tzs/* lib/），本树仍靠同源 lib/ 起步；
  但随后 node scripts/build.ts 全量构建 BUILD_EXIT=0，桌面产物与 host bundle 均由本轮构建生成，
  不存在"用旧包冒充新代码"的风险（host bundle 内含本轮新增的 excerpt LIKE 分支，已被检索回归证伪/证实）。

[静态与合规]
typecheck：node node_modules/tsx/dist/cli.mjs scripts/build.ts --scope typecheck → TYPECHECK_EXIT=0
  host-typert ✔ / host-references ✔ / client-references ✔ / host-program ✔ / client-program ✔
  全量构建：node node_modules/tsx/dist/cli.mjs scripts/build.ts → BUILD_EXIT=0，"build PASS — 6 gate(s) in 39203 ms"
oxlint（本轮改动文件）：OXLINT_EXIT=0 — 0 warnings, 0 errors
web 单测：node node_modules/vitest/vitest.mjs run apps/web/tests --pool=threads --maxWorkers=1
  WEB_TESTS_EXIT=0 — 7 files / 36 tests
全量单测：node node_modules/vitest/vitest.mjs run --pool=threads → UNIT_EXIT=0
  Test Files 325 passed | 1 skipped (326)，Tests 4842 passed | 43 skipped (4885)，57.58s
  （首跑 2 failed：实机用例被 unit 车道误收集 + routes 端口形参断言未同步；两处均已修，见上）
路由单测：node node_modules/vitest/vitest.mjs run packages/orchestration/api/tests/v03-routes.spec.ts → ROUTES_EXIT=0（10 例）
  其中 "requires a scope on memory reads and writes" 新增两条断言：
    GET memory/entries?scope=one&q=retry → 端口收到 ('one', 25, undefined, undefined, 'retry')
    GET memory/entries?scope=one&q=%20   → 400（空白 q 被 string() 拒绝）
typecheck 修复说明：新增桌面用例初版放在 apps/desktop/tests/，被 tsconfig.client.json 的
  "apps/desktop/**/*.ts" 吸入 client 程序并拖入 Host 面源码，触发 14 条 TS6307；
  移到 apps/desktop-host/tests/（tsconfig.host.json 已 include）后两端 tsc 均为 0 错误。未改任何 tsconfig。

[双平台 CI]
被验收 commit：a187d61b6ab78cadf031deaf767f32731f10634d（本分支 tip 之前的修复提交；本文件的 CI 记录即针对它）
  运行：https://github.com/InfoScout-X/Tzs/actions/runs/47093691780（pull_request，workflow "ci"，job "gates"）
  gates (ubuntu-latest, 24)  pass  4m14s  job 144208951416
  gates (windows-latest, 24) pass  7m23s  job 144208951890
  对照：上一轮 20117a9 的 run 47085297615 两端均 fail，唯一失败用例是缺 Electron 的实机用例。
  本轮日志中可核对的片段（两个平台相同结论）：
    ✓ apps/desktop-host/tests/s29-memory-retrieval.e2e.spec.ts (1 test)   ubuntu 2325ms / windows 3575ms
    ✓ apps/web/tests/s29-memory-inspector-filter.spec.tsx (6 tests)       ubuntu 209ms  / windows 299ms
    Run pnpm run test:e2e → Test Files 11 passed (11)                     （两端；不含 *.desktop.spec.ts）
    Run pnpm vitest run   → Test Files 324 passed | 2 skipped (326)        （两端）
  即：跨页检索回归在 Windows 与 Ubuntu 上都被真实执行并通过；依赖本机 Electron 的实机用例不再进入任何默认车道。
  签收口径：代码与用例的验收对象是 a187d61（上述 run）。其后提交（若存在）仅修改本文件，
  不改变任何被验证行为；对应 run 同样要求双平台 pass。
  缺环境自证：清空 TZS_ELECTRON_PATH 后 node … --config vitest.desktop.config.ts →
    "Error: Set TZS_ELECTRON_PATH to a directory holding electron.exe before running S29 desktop acceptance."
    Test Files 1 failed (1) / Tests 1 failed (1)，退出码 1 —— 显式车道在缺环境时清楚失败，不静默跳过。

[未验证 / 遗留]
- 安装包未重打：本次未跑 pnpm run package:win，故没有 NSIS/win-unpacked 新哈希；桌面证据来自
  dist-electron + dist-runtime + web/dist 的开发态产物（与本仓既有 W3B 证据同路径）。
- 真实模型调用未涉及：Pin/合并/撤回均由操作者手动触发，衰减任务本身（定时 recompute）未在实机上跑满一个 30 天半衰期。
  夹具用 decay_score=0 + 2020 时间戳直接构造"已衰减"状态。
- Ubuntu 实机未跑：本轮桌面证据只来自 Windows 的 Electron 44.7.0；Ubuntu runner 无 Electron，
  因此实机结论的跨平台部分仅由默认车道的 Host 侧回归（s29-memory-retrieval.e2e.spec.ts）背书。
- D1 的 200 行截断已消除，第二轮的摘要筛选使用 Host 侧 LIKE 和游标。D2、D3 的结果见第三轮。D4 为空目录构建记录。
- 未改 shared Host 路由的既有语义：memory/entries 只新增可选 q 形参，未改既有参数含义、未动会话分页契约
  （sessionFragment/sessionFragments、history.index、indexPage 与 S34 PR #29 的交集处已逐个核对，保持原样）。

## 第三轮 · 独立全文检索与抽取式合并摘要

- 记忆检查器新增「全文检索」和「包含归档」，保留摘要筛选。全文使用现有 `GET /api/v1/memory/search`，支持游标分页，按创建时间降序、同时间 ID 升序排列。启用归档检索时必须指定作用域，作用域在 SQL 层过滤。默认排除归档，三字符及以上使用既有 FTS5，短查询沿用 LIKE。
- 旧归档中被移出 FTS 的条目按指定作用域回查原文及结构化字段，兼容已有数据库。桌面可从命中行打开版本历史。
- 合并摘要在本地提取代表性原句，折叠只差批次编号的重复描述，保留原句中的数字与比较符。常规预算为四句、480 个 UTF-16 代码单元。只有候选原句都超出短预算时才保留排名第一的完整句子，以保住句尾条件。合并条目仍关联全部原始证据，现有事务负责归档、索引更新和撤回。
- 回归覆盖结构化字段命中、251 条跨页完整读取、归档开关、拒绝无作用域的归档检索、比较符保留及摘要中途中断时整批回滚。Windows Electron 夹具使用 100 条记忆，其中 99 条低热度记忆合并、一条固定条目保留。归档检索命中原第 90 批，撤回后全部原条目恢复。

文档和测试随 PR #31 交付。真实窗口证据来自重新构建的 Electron 与 Desktop Host，并使用一次性测试库。
