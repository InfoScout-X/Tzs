# PROJECT_INVENTORY — Tzs 项目资产清单

> 阶段：Phase 1（资产盘点）。只读，未改动任何源码。
> 盘点时间：2026-11-30。盘点对象：`D:\MyProject\Test.Project\personal-agent\Tzs\`
> 证据规则：`[实测]` = 本次会话真实执行或读取源码确认；`[记录]` = 仓库内文档/验收日志自述，未在本次复核；`[推断]` = 由目录结构或依赖关系推出，未经运行验证。

---

## 0. 接管范围边界

`personal-agent/` 下并列 15 个仓库目录，其中 14 个是**参考源/上游代码**（claude-code-main、deepseek-harness-master、Context-Engineering、Execution-Engineering、Feedback-Engineering、Memory-Engineering、Orchestration-Engineering、prompt-engineering、superagent、sig-main、plugins-main、skills-main、ponytail-main、elephant-goldfish-model-main），只有 `Tzs/` 是自研 mono-repo 本体。`[实测]`

全部 15 个目录**都没有 `.git`**——无版本历史可追溯，无法 `git log`、无法 `git diff`、无法定位"哪次改动引入了问题"。这是接管的最大结构性盲区。`[实测]`

**本仓库之外、属于操作者环境的两个 DSH 目录**：`D:\DeepSeek_Harness`（Electron 分发安装目录，含 `DeepSeek Harness.exe` 246,341,104 B、`resources/`、`locales/`）与 `D:\DeepSeek_Harness_tools`（DSH 工作根，含 `plugins/`、`backup/`、`backups/`、`baselines/`、`state/`、`logs/`、`ledger.jsonl`、`rollback.ps1`、`verify-all.ps1`）。两者都不在 `Tzs/` 内，是本次施工的**只读环境**：需要其中的插件工件、备份或快照时复制到隔离目录再用，禁止移动、重命名、删除、覆盖或原地改写（规格 19 §7 R15）。`[实测]`

---

## 1. 项目目录树

剪枝（排除 `node_modules`、`.git`、`lib`、`dist*`、`build`）后共 **9540 个文件**。`[实测]`

```
Tzs/
├── 13 个一级目录 + 28 个根文件 + 8 个残留 tsbuildinfo
├──.github/workflows/ci.yml            单 job，ubuntu+windows × node24
├── apps/                              4 个可执行应用
│   ├── cli/                            @tzs/cli          bin: tzs
│   ├── desktop/                        @tzs/desktop      Electron 主进程 + renderer
│   ├── desktop-host/                   @tzs/desktop-host bin: tzs-desktop-host
│   └── web/                            @tzs/web-frontend Vite SPA 控制台
├── packages/                          46 组 / 288 个 workspace 包
│   ├── account/(1) agent/(13) api/(9) boot/(2) browser-use/(1)
│   ├── client/(72)                    全为 ui-* / client-* 前端包
│   ├── context/(13) credentials/(3) deliverables/(3) document/(1)
│   ├── execution/(5) experimental/(3) extensions/(3) feedback/(2) fs/(8)
│   ├── goal/(4) guard/(2) host/(7) identity/(1) interaction/(5)
│   ├── jobs/(3) lsp/(3) mcp/(3) orchestration/(6) plan/(1) platform/(18)
│   ├── preset/(2) sandbox/(4) schedule/(2) session/(21) session-query/(3)
│   ├── shell/(10) skill/(3) spill/(3) storage/(4) subagent/(5) subprocess/(3)
│   └── team/(2) telemetry/(1) terminal/(2) test-support/(3) todo/(1)
│       typert/(3) util/(19) web/(3) workflow/(2)
├── vendor/                            9 个 source-vendored Cordis 内核包（MIT，scope 改为 @tzs）
│   └── cordis cosmokit schemastery group hmr include loader logger-console timer
├── mods/                              7 个治理扩展（无 package.json，非 workspace 包）
│   └── tzs-agents-md tzs-compliance tzs-diff-view tzs-easel
│       tzs-outbound-guard tzs-policy-seat tzs-telemetry
├── native/system/                     独立 N-API 子仓 @tzs/node-addon-system（C + TS）
├── profiles/                          2 个组合根 YAML（cordis.yml / llm.yml）
├── presets/                           skills/(4 组 41 份 SKILL.md) + mcp/(142 条预设)
├── scripts/                           23 个构建/生成/发布脚本
├── tools/                             identity/(命名门禁) port/(DSH 包移植) slots/ aliases/
├── types/                             tzs-plugin-api.d.ts（898 KB 生成物）+ 6 份 d.ts 模板
├── docs/                              7 份：overview / acceptance / cordis-api / persistence / runbooks
├── feasibility-study/                 26 篇规格与研究文档（约 700 KB）
└── 根文件：package.json pnpm-workspace.yaml pnpm-lock.yaml(657 KB)
           tsconfig.base.json(37 KB) tsconfig.base.client.json tsconfig.node.base.json
           tsconfig.client.json tsconfig.host.json tsconfig.probe2.json
           vitest.config.ts vitest.{contract,conformance,e2e}.config.ts vitest.shared.ts
           tsdown.config.ts .oxlintrc.json .gitignore LICENSE THIRD_PARTY_NOTICES.md
           _slot-*.mjs ×9（临时探针脚本，未纳入 scripts）
```

**缺口**：根目录**没有 README、没有 AGENTS.md、没有 CLAUDE.md**。新接手者第一眼没有任何入口说明。`[实测]`

**残留物**：8 个 `*.tsbuildinfo` 躺在根目录（合计约 2.5 MB），已被 `.gitignore` 覆盖却不该存在于工作树。`[实测]`

---

## 2. 技术栈清单

| 层 | 选型 | 版本 | 证据 |
|---|---|---|---|
| 运行时 | Node.js | **v24.22.3**（engines 要求 `>=24.9.0`） | `[实测]` |
| 包管理 | pnpm | 本机 **12.14.0**，仓库 `packageManager` 锁 **11.28.5** | `[实测]`，**版本不一致** |
| 语言 | TypeScript | **6.0.3** | `[实测]` |
| 模块制 | ESM only（`"type": "module"`），`allowImportingTsExtensions` + `rewriteRelativeImportExtensions` | — | `[实测]` |
| 类型执行 | Node 原生 type stripping（`process.features.typescript` 缺失即报错） | — | `[实测]` |
| 插件内核 | **Cordis 4.1.0**（source-vendored，30+ 条本地补丁 V1–V31） | 4.1.0 | `[实测]` |
| 配置 schema | Schemastery 3.19.0（vendored） | 3.19.0 | `[实测]` |
| 构建 | tsdown 0.22.2（bundle）+ tsc -b（project references） | — | `[实测]` |
| 测试 | vitest 4.1.11，四条 lane（unit / contract / conformance / e2e） | — | `[实测]` |
| 静态检查 | oxlint 1.81.0 + oxlint-tsgolint 7.0.2001 | — | `[实测]` |
| 持久化 | **`node:sqlite`**（Node 内置 `DatabaseSync`），非 better-sqlite3 | — | `[实测]` |
| 文件锁 | proper-lockfile 4.1.2 | — | `[实测]` |
| 前端 | React 18.3.1 + zustand ~4.5.7 + immer ^10 + Vite 8 | — | `[实测]` |
| 桌面 | Electron（**未安装**，`node_modules/electron` 不存在）+ electron-builder | — | `[实测]` |
| 终端 | node-pty 1.2.0-**beta.15** + @xterm/* | — | `[实测]` |
| 文档渲染 | shiki 4 + katex + micromark 全套 + mermaid 生态 | — | `[实测]` |
| 原生加速 | koffi 3.1.1（FFI）、sharp 0.35.5、@vscode/ripgrep | — | `[实测]` |
| RPC | 自研 Typert（声明生成 + host/client 双面）+ WebSocket upgrade | — | `[实测]` |
| 可观测 | OpenTelemetry 0.222.0（logs + otlp-exporter） | — | `[实测]` |

---

## 3. 核心依赖清单

### 3.1 workspace 内部关键包（按被依赖扇出排序）`[实测]`

| 包 | workspace 依赖数 | 角色 |
|---|---|---|
| `@tzs/agent-loop` | 110 | 唯一 Agent Loop（ReactLoopAgent），Direct Chat 与 Worker 共用 |
| `@tzs/api-session-controller` | 92 | 会话 API + 客户端会话状态机（47 文件，最大 API 包） |
| `@tzs/client-ui-chat` | 84 | 前端聊天面板 |
| `@tzs/api-remotes` | 79 | 远端连接 |
| `@tzs/client-ui-conversation` | 77 | 会话视图 |
| `@tzs/client-ui-workspace` | 64 | 工作区面板 |
| `@tzs/client-ui-tool` / `@tzs/client-ui-deliverables` | 62 / 62 | 工具调用与产物渲染 |
| `@tzs/plugin-manager` / `@tzs/session-reference` | 54 / 54 | 插件市场 / 会话引用 |
| `@tzs/desktop-host` | 52 | 宿主进程（同时是应用与依赖枢纽） |
| `@tzs/subagent` | 51 | 子代理 |

### 3.2 单文件体量重心（源码）`[实测]`

| 文件 | 字节 |
|---|---|
| `packages/orchestration/core/src/engine.ts` | 91,952 |
| `packages/orchestration/api/src/routes.ts` | 101,840 |
| `packages/api/gateway/src/index.ts` | 67,979 |
| `packages/session/session/src/index.ts` | 71,066 |
| `packages/context/context-forge/src/model-compat.ts` | 56,546 |
| `packages/platform/app-boot/src/index.ts` | 48,493 |
| `packages/agent/llm/src/registry.ts` | 49,770 |
| `packages/api/session-controller/src/client/sessions/session.ts` | 47,889 |
| `apps/desktop-host/src/direct-chat.ts` | 118,000+ |
| `apps/web/src/views/DirectChatView.tsx` | 60,666 |

### 3.3 外部依赖（128 个非 workspace 包）`[实测]`

高频：zod（72 处引用，**三种版本约束并存**：`^4.3.6` / `4.6.6` / `^4.6.6`）、react（63）、react-dom（34）、clsx（20）、yaml（9，四种约束）、chokidar（6，**4.0.3 与 5.0.0 并存**）、koffi（7）、picomatch（**4.0.3 与 ^4.0.7 并存**）、typescript（6）。

**异常项**：
- `xlsx` 装自 `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz` —— 非 npm registry 的直链 tarball，离线环境装不上。`[实测]`
- `node-pty` 锁 `1.2.0-beta.15`（beta）。`[实测]`
- `@tzs/libreoffice-kit` 实为 `npm:@deepseek-ai/libreoffice-kit@0.2.4`，license **MPL-2.0**，是活的运行时依赖。`[实测]`

### 3.4 vendor 9 包

cordis 4.1.0 / cosmokit 1.9.0 / schemastery 3.19.0 / cordis-plugin-{group,hmr,include,loader,logger-console} 1.1.0 / cordis-plugin-timer 1.2.0。`[实测]`

`pnpm-workspace.yaml` 用 `overrides` 把 `@tzs/cosmokit`、`@tzs/schemastery` 强制 link 到 vendor，注释写明理由：**第二份 cordis 会造成模块单例分裂，而 Cordis 的身份是对象身份**。`[实测]`

---

## 4. 项目模块清单

### 4.1 可执行应用（4 个）

| 应用 | 入口 | bin / main | 体量 |
|---|---|---|---|
| `@tzs/cli` | `apps/cli/src/bin.ts` | `tzs` → `lib/bin.js` | src 4 文件 906 行 |
| `@tzs/desktop-host` | `apps/desktop-host/src/index.ts` | `tzs-desktop-host` → `lib/index.js` | src 9 文件 8678 行 |
| `@tzs/desktop` | `apps/desktop/electron/main.ts`（Electron 主进程）+ `src/index.ts`（封装） | `lib/index.js` | 2526 行 |
| `@tzs/web-frontend` | `apps/web/src/main.tsx` | Vite SPA，`scripts/build-web.mjs` | 10413 行 |

### 4.2 packages 46 组（288 包）按职责归并 `[实测]`

- **编排内核**：`orchestration/{core,store,api,contracts,sources,worker-runtime}` —— 单写者 SQLite 状态机、effect 队列、outbox、watchdog。
- **Agent 运行时**：`agent/{agent,agent-loop,llm,llm-*,tools,system-prompt,token-meter,tool-executor-*}` + `context/{context-forge,ame-memory,compaction*,skills,agent-instructions}`。
- **会话域**：`session/(21)` + `session-query/(3)` —— 格式 v0→v4 迁移链、持久化、投影、统计、标题。
- **协议与网关**：`api/{gateway,remotes,remote-access,*controller,workspace-files}` + `typert/{generator,loader,registry}`。
- **平台与启动**：`platform/{app-boot,compat,hmr,settings,telemetry,error,atomic-write,…}` + `boot/{plugin-manager,plugin-market}`。
- **执行与工具**：`shell/(10)` `sandbox/(4)` `fs/(8)` `subprocess/(3)` `terminal/(2)` `mcp/(3)` `web/(3)` `lsp/(3)` `browser-use/(1)` `experimental/(3)`。
- **前端**：`client/(72)` + `apps/web` —— slot 化 UI 组合，77 个客户端模块 ID。
- **其余**：`goal/(4)` `jobs/(3)` `schedule/(2)` `workflow/(2)` `team/(2)` `subagent/(5)` `interaction/(5)` `preset/(2)` `skill/(3)` `deliverables/(3)` `document/(1)` `credentials/(3)` `account/(1)` `identity/(1)` `spill/(3)` `storage/(4)` `util/(19)` `guard/(2)` `feedback/(2)` `plan/(1)` `todo/(1)` `test-support/(3)`。

### 4.3 非 packages 的模块形态（易被漏掉）

| 位置 | 契约 | 说明 |
|---|---|---|
| `vendor/` 9 包 | workspace 包 | source-vendored，改了就要同步 `vendor/README.md` 的 V 编号日志 |
| `mods/` 7 个 | `.tzs-plugin/plugin.json` + `hooks/hooks.json`（`{"modules":["./register.ts"]}`）+ `hooks/register.ts` 导出 `register(on: On)` | **不是 workspace 包**，无 package.json，靠根 `types/tzs-plugin-api.d.ts` 拿类型 |
| `native/system/` | 独立 npm 子仓，自带 AGENTS.md 与发布链 | N-API，Windows 无 prebuild |
| `presets/skills/` | **40 份** `SKILL.md` | 4 组：cp(4) egm(8) ms(25 = engineering 18 + productivity 7) thermos(3)；另 `packages/sandbox/sandbox-windows-acl/assets/` 内有 1 份，合计 41 |
| `presets/mcp/` | `catalog.json` schemaVersion 1 | 142 条预设，134 configured + 8 upstreamManaged |
| `profiles/` | Cordis YAML（一级数组） | `cordis.yml` = M0 最小组合根；`llm.yml` 挂 3 个 LLM 插件 |

### 4.4 测试分布（283→288 文件）`[实测]`

```
unit 281 / contract 2 / conformance 2 / e2e 3
packages/api           106   ← 37%
mods                    47
packages/orchestration  44
packages/platform       17
apps                    14
packages/client         13   ← 72 个包只有 13 个测试
packages/typert         11
packages/agent           8
packages/session         3   ← 21 个包只有 3 个测试
其余散落                ~15
```

**结构与体量完全反向**：`packages/client` 占全仓 LOC 的 30%（191,646 行 / 647,440 行），`packages/api` 占 11%，而测试集中在 api/orchestration。`[实测]`

---

## 5. 项目入口及启动流程

### 5.1 CLI（`tzs`）

```
apps/cli/src/bin.ts
  └─ parseLauncherArguments(argv)       --config | --patch(可重复) | --profile | --snapshot(off|record|replay)
     ├─ --profile <name>  → runProfile()   （apps/cli/src/profile-boot.ts:181）
     └─ 默认               → resolveConfigPath() → runConfig()  （:98）
        └─ boot(binName, absoluteConfigPath, patches)   packages/platform/app-boot/src/index.ts:993
           ├─ new Context() + 独立 diagnostics Context（让清理期日志活得比 root dispose 久）
           ├─ ctx.baseUrl / provide('tzsHomePath','tzsPath')
           ├─ ctx.plugin(Loader)
           ├─ prepare?.(ctx)
           ├─ mountRootInclude(ctx, configPath, patches, ...)   ← 读 YAML 挂插件树
           ├─ await ctx.get('loader')?.await()
           ├─ if (ctx.get('loader') === undefined) return ctx  ← 树可能在启动中就被 surface 关了
           └─ auditStartupEntries(ctx, binName)                ← 检查"未激活条目"
        └─ 成功后 app.dispose()（交回 state 目录锁）；失败 exit 1 / 参数错 exit 2
```

实测输出：`tzs: booted D:\...\Tzs\profiles\cordis.yml (2), echo service present`，exit 0。`[实测]`

`--help` 不是合法选项，会打印 usage 并 exit 2：`usage: tzs [--config <path>] [--patch <file>]... [--profile <name>] [--snapshot <mode>]`。`[实测]`

### 5.2 Desktop Host（`tzs-desktop-host`）

```
apps/desktop-host/src/index.ts
  parseHostArguments: --state-dir --memory-dir --spill-dir --plugin-manifests-dir
                      --web-dist --port --version --build --tzs-secret=<v>
  └─ startHost()                       packages/orchestration/api/src/host.ts:182
     ├─ openStateDirectory()           建/迁移 SQLite + 拿 proper-lockfile 单写者锁
     ├─ HealthBoard + WatchdogService + OutboxService + EffectQueue
     ├─ effects.reclaimStale() / outbox.reclaimStale()   ← 回收崩溃进程留下的 running 行
     ├─ Passes（周期 drain）+ Engine
     ├─ configureRuntime()  → 注入 effect handlers
     ├─ Queries(health/state 投影)
     ├─ token = mintToken()             randomBytes(16).toString('hex')，只在内存
     ├─ listen(apiDeps, {port})         硬绑 127.0.0.1，拒绝其它 host
     ├─ if (channel) { 必须带 secret，否则 throw；speaker.starting(); handshake(); announce(origin, token) }
     ├─ passes.start()
     └─ ready = { origin, token, state }
  └─ detachRemoteStreams / attachWebSocketServer(host.server, host.ready.token)
  └─ shutdown：Shell 'shutdown' IPC / SIGTERM / SIGINT → 关 SQLite → 释放目录锁 → 回 shutdown-complete
```

**启动副作用（实测）**：在 `--state-dir` 下创建 `orchestrator.sqlite(+ -shm/-wal)`、`agent-runs.sqlite(+ -shm/-wal)`、`memory/ame.sqlite(+ -shm/-wal)`、`orchestrator.lock.lock`、`sessions/`、`spill/`，并自动生成 `profiles/desktop/{cordis.yml, cordis.patch.yml, package.json, pnpm-workspace.yaml}`。

**stdout/stderr 全空**（无启动日志）。`[实测]`

**独立启动拿不到 HTTP token**：`GET /api/v1/health` 无论带 `Bearer <--tzs-secret 值>` 还是裸请求一律 **401**。原因是 `--tzs-secret` 是 Host↔Shell IPC 的握手密钥，HTTP bearer 是 `mintToken()` 另生成、只经 `speaker.announce()` 交给 Shell 的。源码注释原文：*"announcing last means a Host whose parent is not the Shell never hands a token to anyone."* `[实测]`

### 5.3 Desktop（Electron）

`apps/desktop/electron/main.ts`（18,405 B）拉窗口 → `apps/desktop/src/app.tsx` 组合 `@tzs/panel` → 通过 `ShellIpcBridge` 以 `ELECTRON_RUN_AS_NODE=1` 拉起 `dist-runtime/primary-runtime/index.mjs`，按 `§8.13` 完成 secret 握手。`[实测 + 文档]`

**本机无法打包/运行 Electron**：`node_modules/electron` 不存在。`[实测]`

### 5.4 Web 控制台

`apps/web/src/main.tsx` → `AppShell.tsx`（51 KB）按 slot 装配 77 个客户端模块（清单在 `apps/web/client-packages.json`），由 `@tzs/client-modules` 分批注入（每批 combo URL ≤ 3072 字节）。`[实测 + 记录]`

### 5.5 构建与门禁

```
pnpm build      → tsx scripts/build.ts，gate DAG：
                  host-typert → {host-references, client-references} → bundle(tsdown)
                              → {client-check, host-check}
pnpm typecheck  → 同一 DAG，scope=typecheck（跳过 bundle）
pnpm lint       → tsx scripts/run-oxlint.ts .
pnpm test       → vitest run（unit lane，排除 contract/conformance/e2e）
pnpm test:contract / test:conformance / test:e2e  → 各 lane 独立 config
verify:cordis-api / verify:persistence-format / verify:third-party-notices
check:identity  → node tools/identity/gate.mjs .
```

---

## 6. 本次实测的门禁结果（真实输出）

| 命令 | 结果 | 失败摘要 |
|---|---|---|
| CLI boot（`tsx apps/cli/src/bin.ts --config profiles/cordis.yml`） | ✅ exit 0 | `fiberState=2, echo service present` |
| `pnpm test`（unit lane） | ❌ exit 1 | 229 文件 3996 例，**1 失败**：`gen-third-party-notices.spec.ts`，`runtime @tzs/libreoffice-kit (MPL-2.0) is not a permissive license` |
| `pnpm test:contract` | ✅ exit 0 | 2 文件 15 例 |
| `pnpm test:conformance` | ✅ exit 0 | 2 文件 14 例 |
| `pnpm test:e2e` | ✅ exit 0 | 3 文件 15 例（含 desktop-host 8 例、cli boot 6 例、electron smoke 1 例） |
| `pnpm typecheck` | ❌ exit 1 | `host-program` 门失败，**11 条 TS 错误** |
| `pnpm build` | ❌ exit 1 | `bundle` 成功、`host-check` 失败，同一组 11 条错误 |
| `pnpm lint` | ❌ exit 1 | **4 errors + 198 warnings** |
| `pnpm verify:cordis-api` | ✅ exit 0 | `contract catalog matches` |
| `pnpm verify:persistence-format` | ✅ exit 0 | `format fingerprint matches` |
| `pnpm verify:third-party-notices` | ❌ exit 1 | 同 MPL-2.0 闸门 |
| `pnpm check:identity` | ❌ exit 1 | `GATE FAIL — 11 处命中` |

### 11 条 TS 错误归类 `[实测]`

| 类型 | 位置 | 说明 |
|---|---|---|
| TS2769 `Buffer` 不可赋给 `BodyInit` | `apps/desktop-host/tests/s10-direct-chat-fullstack.spec.ts:638` | Node 类型与 DOM `BodyInit` 不兼容 |
| TS2379 `exactOptionalPropertyTypes` | 同文件 `:870,:871` | `throughSeq: number \| undefined` 传给 `throughSeq?: number` |
| TS6307 文件不在 program 内 | `packages/api/session-controller/tests/continuation.host.spec.ts:11` | 引用了 client 侧 `continuation-fixture.ts` |
| TS2339 属性不存在（×5）+ TS7006（×2） | `remote-access.host.spec.ts:203/204/220/227/228/256`、`session-cold.host.spec.ts:624/633` | 测试对着**过期的 mock 形状**写，`list/search/control/prompt/events` 都不在类型上 |
| **TS2307 找不到 `@tzs/skill`** | `packages/api/session-controller/tests/session-skills.host.spec.ts:8` | 该包已被改名/拆分（现存只有 `@tzs/skill-filesystem`、`@tzs/tool-skill`、`@tzs/tool-workspace-dependencies`）；`import type {}` 被擦除，**运行时绿、类型红** |

### 11 处 identity 门禁命中 `[实测]`

`packages/client/web/src/index.ts:342`（`__DSH_BOOT__`）、`:359`（`globals.__DSH_BOOT__ ??= globals.__TZS_BOOT__`）、`packages/test-support/remote-mock/tests/proxy-types.client.spec.ts:48/106/131`（`@deepseek-ai/fixture/remote`）、根目录 6 个 `_slot-*.mjs`（`@deepseek-ai/dsh-client-ui-slots`）。

另有**门禁扫不到的第二类漏点**：6 个 `DSH_*` 前缀环境变量仍活在生产代码里 —— `DSH_CLIENT_VERSION`(3)、`DSH_CLIENT_COMMIT_HASH`(2)、`DSH_CLIENT_BUILD_PROFILE`、`DSH_CLIENT_TITLE`、`DSH_CLIENT_GIT_DIRTY`。`[实测]`

---

## 7. 尚未确认的资产 / 未知信息

### 7.1 无法确认（缺信息，不是缺努力）

| # | 未知项 | 影响 | 为什么现在确认不了 |
|---|---|---|---|
| 1 | **没有版本历史** | 无法判断哪些代码是"遗弃的实验"、哪些是"故意为之" | 15 个目录全部无 `.git` |
| 2 | **进度真相不全** | 只能靠 `docs/acceptance/tzs-spec-19-slices.txt` 末尾一句「S16 尚在实施」判断 | 该文件是手写验收日志，不是 CI 产出 |
| 3 | **能否在干净机复现构建** | 决定接管后能否验证改动 | 本机 `node_modules` 是"已装过"状态；`xlsx` 走非 registry tarball，离线装不上；Electron 未安装 |
| 4 | **`packages/client` 72 包 191,646 行的实际分层** | 前端是全仓 30%，但目前只有 13 个测试 | 尚未逐包读源码 |
| 5 | **`mods/` 7 个扩展的运行时加载路径** | 它们是 `.tzs-plugin` 清单而非 workspace 包，谁发现、谁注册、何时激活尚未追 | 尚未读 `plugin-host.ts` / `plugin-resolver.ts` |
| 6 | **`§N.N` 章节号与规格文档的稳定映射** | 源码里大量 `§8.13`/`§11.3` 注释，但规格是 `feasibility-study/00-specification.md`（v2）而非仓库正式文档 | 规格未进 `docs/`，可能已与代码脱节 |
| 7 | **`office-kit` 与 `deepseek-account` 为何是 `0.2.2-rc.5` + `publishConfig.public`** | 这两包按"要发布"配置，其余 286 包是 0.0.0 私有 | 无发布记录可查 |
| 8 | **`native/system` 为什么没有 win32 prebuild** | Windows 上走 koffi ACL 沙箱或 `--host-addon-only` | 需要读 `support-matrix.md` 与 C 源码确认边界 |
| 9 | **40 份 SKILL.md 里哪些真的被运行时读到** | `presets/skills/` 与 `packages/skill/skill-filesystem` 的接线未验证 | 需读 `seed-skills.ts` + skill 包 |

### 7.2 已确认存在但不属于本次范围

- `feasibility-study/` 26 篇（约 700 KB）——是研究/规格，不是运行代码，但**是唯一的设计意图来源**。
- `presets/mcp/catalog.json` 142 条预设——数据资产，来自 `plugins-main/third_party`（Cursor 生态，140/142 版权归 Cursor）。
- `types/tzs-plugin-api.d.ts`（898 KB）——生成物，由 `scripts/generate-tzs-plugin-dts.mjs` 从 `types/templates/` 渲染。

---

## 8. 一句话结论

Tzs 是一个 **TypeScript ESM + Node 24 + vendored Cordis 插件内核** 的本地优先双模智能体平台：一半是 DSH 血统的即时对话客户端（72 个前端包 + Typert RPC + Electron 壳），一半是自研的异步工单编排内核（单写者 SQLite + effect/outbox/watchdog 状态机）。**代码基本写完了，测试四条 lane 三条全绿，但它过不了自己的四道静态门禁**——类型检查、构建聚合检查、lint、命名门禁全部失败，卡点集中在**测试文件对不上已改名的包与新类型**，以及一个**为 MPL-2.0 依赖主动 fail 的许可证闸门**。
