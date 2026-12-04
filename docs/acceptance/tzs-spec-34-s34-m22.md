# S34 / M22（黄金样例 V）复验

- 基线: `260ecb1727677df69a3da19b66b19323292c4cbc`（W3B 合入后的 `origin/main`）。环境: Windows x64、Node v24.22.3、pnpm 11.28.5、Vitest 4.1.11。
- 判据: TZS-SPEC-34 §7 M22、工作手册卷六 S34 及卷七 M22 / SYS-29 / SYS-30。旧 S34.1 的 32 MiB 归档总解码值与本次 50 MiB 解码正向验收冲突；本次仅将压缩归档累计解码上限设为 64 MiB，保留明文及 sidecar 原限额、压缩文件和单帧各 8 MiB、单行 2 MiB。
- 复用现有 Zstd 帧扫描、行级缓冲、索引预览和顺序游标，不改变鉴权、内部消息过滤、元数据损坏保护或响应预算。累计解码上限是工作量边界，不是用于分配整份归档的缓冲。

## 样例与实测

| 指标 | 实测值 | 判定 |
| --- | ---: | --- |
| 压缩体积 | 6,795 B | 49 个独立 Zstd 帧；样本为可重复生成、压缩率高的合成文本 |
| 解码体积 | 52,428,800 B（50 MiB） | 49 条；首行 2,097,151 B，不含换行 |
| 索引 | 96.7 ms | <500 ms |
| 索引期间采样峰值 RSS 相对基线 | 16,146,432 B（15.40 MiB） | <40 MiB |
| GC 后保留堆增量 | 540,448 B（约 0.52 MiB） | 低于回归阈值 8 MiB；非 V8 堆快照 |
| 最大序列化响应（完整索引和 7 个正文页） | 461,469 B（450.65 KiB） | ≤512 KiB |
| 正文游标 | 7 页，序号 0–48 各出现一次 | 49 条预览和正文标记逐项核对；首、尾可读；正文按原预算截断 |

计时在新子进程中预加载源代码并执行 GC 后开始，包含首次打开、解压及构建索引；RSS 每 4 ms 及索引结束时采样。文件生成、后续翻页及测试启动不计入索引耗时。保留堆比较两次显式 GC 后的 heapUsed。RSS 与耗时只代表该 Windows 合成样本，并不是所有压缩率、记录数量或主机上的上界。

## 复测命令及退出码

基线 `c60b8a1`（与 `260ecb1` 的分页包无差异）：旧用例执行退出 0（1 通过、按筛选未运行 12），因为其断言 50 MiB 返回 `SESSION_LOG_LIMIT / decoded`，仅 32 MiB 走索引成功分支。复现命令：

```powershell
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run packages/session-query/session-paged-reader/tests/paged-reader.spec.ts -t 'rejects a 50 MiB decoded archive' --pool=threads --maxWorkers=1
```

整改后 Windows 实测退出 0：8 文件、40/40 通过，0 跳过，Vitest 总耗时 8.89 s。重跑命令：

```powershell
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run packages/session-query/session-paged-reader/tests packages/bundle/session-map/tests packages/client/ui-conversation/tests packages/client/ui-primitives/tests/conversation-cache.spec.ts apps/web/tests/wave2-views.spec.tsx apps/web/tests/wave2-api.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

覆盖默认内部消息过滤、无效游标、压缩/帧/单行超限、超过归档累计解码上限、明文上限、坏校验和及损坏元数据拒绝且不覆写。包含双 LRU 的容量/字节淘汰、大消息和流式内容绕过测试。新增 jsdom 使用模拟 Host、滚动位置及 IntersectionObserver，装入 1,000 条预览、10 个索引页，验证首/中/末三处访问和离屏后移除正文 DOM、保留占位高度。地图图模型覆盖嵌套分支和只读投影；jsdom 覆盖选择、切换比较分支及续接请求参数。


### Host HTTP 与构建复核

真实 Host/CLI 子进程 E2E：退出 0，1 文件、3/3 通过、0 跳过，Vitest 总耗时 7.94 s。K/V 用例验证 SQLite 历史 `/index` ≤512 KiB、`/pages` ≤128 KiB、游标有进展且不漏不重、坏 sidecar 返回 E32/422 并原样保留。

```powershell
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1
```

- `pnpm install --offline --frozen-lockfile --ignore-scripts` 退出 0。
- `pnpm run build --scope artifacts --serial` 正常环境和 `NODE_OPTIONS=--jitless` 两次均退出 1；Host 引用工程通过，Client 引用工程的 Node 子进程原生退出 3221225477。中间直接尝试 tsdown 因缺少尚未生成的客户端入口退出 1。
- 保留同一工作树成功编译的 Host 引用产物，用仓库的 `benchmark-emit`（客户端仅生成）补齐客户端产物，再运行 tsdown，退出 0；未复用其他工作树的构建产物。Host/CLI E2E 使用这次生成的入口。
- `node --max-old-space-size=4096 node_modules/typescript/bin/tsc -p tsconfig.host.json` 与同命令的 `tsconfig.client.json` 聚合项目检查均退出 0。不把仅生成替代路径或聚合检查等同于完整的客户端引用工程检查。
- `pnpm run lint`、`node tools/identity/gate.mjs .`、`pnpm run check:reuse`、`git diff --check` 退出 0。

```powershell
node --import tsx --input-type=module -e 'import{spawnSync}from''node:child_process'';import{referencedProjectsCompilerArgs}from''./scripts/compile-referenced-projects.ts'';const r=spawnSync(process.execPath,referencedProjectsCompilerArgs(process.cwd(),''client'',''benchmark-emit''),{stdio:''inherit''});if(r.error)console.error(r.error);process.exitCode=r.status??1'; if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}; node --max-old-space-size=4096 node_modules/tsdown/dist/run.mjs
```

## 未验证范围

1. 未在真实 Chromium/Electron 验证 1,000 条全程连续滚动的帧率、浏览器堆或所有行逐条离屏；jsdom 三处抽测不能替代真机滚动。
2. 未验证真实模型运行中多次在会话和地图间切换对 provider KV-Cache 的影响。只读地图模型及模拟 Host 的 UI 行为不可替代实际 KV 指标。
3. 50 MiB 测量直接通过分页包的归档读入口。现有 Host 通过 SQLite 快照和明文桥接，未把 `.jsonl.zst` 直接接入 HTTP，也不据此宣称 Host 的 50 MiB 明文/SQLite 请求已放行。
4. 未做 V8 堆快照或长期留存压力验证；已通过强制 GC 后保留堆增量及预览回归。
5. 未复测其他系统上的耗时与内存，不把本次 Windows 数据推定为跨平台结果。

## 后续整改：真实 Host SQLite / Electron

Host 已改成从持久化快照直接分页，不生成临时 JSONL。新的 Host 用例用 SQLite 持久化服务写入 1,000 条长会话消息，再启动真实 Host。样本头部一条接近 2 MiB（正文 2 MiB 减 4 KiB），49 条约 1 MiB，其余约 1 KiB。索引和正文两套游标逐项检查 1,000 个序号、首尾正文、每页预算，以及匿名请求拒绝。先前报告里的“50 MiB 只验证读取器”是第一次验收的历史状态，不再适用于本次 Host 补测。

- 带分支的装载样本：约 52.12 MiB（UTF-8 JSON 事件有效载荷，不含 SQLite 页及索引开销，SQLite 配置无压缩）。实测最大索引 32,757 B、正文 92,632 B；10 页左右索引 HTTP 遍历一次 306.4 ms。此时间包含逐页网络回环和 JSON 解析，不是此前独立归档索引耗时。
- Windows 分层回归（在原命令基础上加 `packages/orchestration/api/tests/v03-routes.spec.ts`）：退出 0，51/51，0 跳过。归档复测索引 104.7 ms、采样 RSS 增量 17,534,976 B、最大响应 461,469 B。
- `pnpm run build:desktop-electron` 退出 0，构建实际 Main/Preload、Web SPA 及打包用 Host 入口；不等同于真实交互验收。

```powershell
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

整改后的边界见 [S34 手册补充](../runbooks/S34-SESSION-HISTORY.md)。M22 完整签收还需要明确记录 Electron 交互、真实模型缓存指标及 PR 双平台 CI；不从模拟提供者数据推断真实 KV 命中。

### Windows Electron 最终复测（同一份 SQLite 会话）

| 项目 | 实测 |
| --- | --- |
| SQLite 事件有效载荷 | 54,651,052 B（52.12 MiB；Host 配置不压缩） |
| 真实 Host HTTP | 1,000 条索引及正文完整，首尾可读；索引遍历 325.7 ms；最大索引 32,757 B，最大正文 92,632 B |
| 真实 Electron 浏览窗口 | 视口 685 px，1,002 行（含起始真实轮次的两条消息）；按顺序到达全部 1,000 条种子消息；998 行离屏后正文 DOM 卸载且保留高度 |
| 正文请求 | 合批前一次记录 1,023 个片段资源并在切地图时遇到 HTTP 429；合批后 223 个正文资源，地图可切回 |
| 地图与分支 | 从历史切回地图、选择并比较分支、从选定节点 fork；真实 RPC 返回独立子会话 ID，客户端选中该 ID |
| 模型调用 | 起始轮次确实请求了回环模型；滚动、地图切换与 fork 的调用增量是 0。未测真实 provider 在后续推理中的 KV 命中或重建量 |

真机复测修正了三个缺陷：把地图弹窗从悬停动作栏移到页面根节点；地图续接使用现有会话客户端服务登记子会话，再导航；把相邻可见正文请求合并，每批至多 20 条、需要时沿 Host 字节预算游标继续。取消仍按可见行/会话生命周期发生，未调整服务器限流阈值。

复测命令（Windows、Electron 安装位置可替换）：

```powershell
pnpm run build:desktop-electron
$env:TZS_M22_ELECTRON = 'D:\PATH\electron\electron.exe'
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

构建退出 0，真实 HTTP 和 Electron 联合回归退出 0，4/4，0 跳过，Vitest 总耗时 66.24 s。最终分层回归退出 0，52/52，0 跳过，11.72 s；20 条以内的合批及字节预算续页纳入回归。该轮文件归档基准：6,795 B 压缩 / 52,428,800 B 解码，索引 128.0 ms，采样 RSS 增量 19,369,984 B（18.47 MiB），最大响应 461,469 B。Host 聚合、Client 聚合、lint、identity、reuse 和补丁格式均通过本地检查。

真实 Electron 是 Windows 桌面构建，不是 jsdom；操作由本机调试接口驱动，未做手动滚轮帧率或浏览器长时堆测量。标准双平台 CI 跑 Host 回归；实际桌面窗口步骤是本地 opt-in。Ubuntu/Windows 最新提交结果由 PR #29 检查记录为准。真实模型 `cache_read_input_tokens` / `cache_creation_input_tokens` 或等价 KV 指标尚缺，M22 不作整项签收。

### 真实本地 KV A/B 复测

Windows / Electron 与 Host 真机用例使用同一份 1,000 条、54,651,052 字节的 SQLite 夹具。采用 Ollama 0.40.9、SmolLM2-135M-Instruct Q4_K_M（本地名 `tzs-m22-smollm2:q4km`，GGUF SHA-256 `2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d`）。两个独立合成前缀长度一致，开头使用不同标记隔离缓存。先预热各组，然后 B 组在同一推理服务运行千行滚动、地图切换、分支续接；A 组空等同样的 44.338 秒。两组均使用短后缀发起真实续测推理。Host 初始轮次也通过回环适配器调用同一 Ollama；未向模型发送 SQLite 夹具、真实对话或工作区内容。

| 组别 | 冷预热输入 / 命中 | 续测输入 | 续测缓存命中 | 续测重新计算 |
| --- | ---: | ---: | ---: | ---: |
| A，等时空闲 | 1,735 / 0 | 1,736 | 1,730 | 6 |
| B，滚动、切图、续接 | 1,735 / 0 | 1,736 | 1,730 | 6 |

缓存命中取 [Ollama 原生 `prompt_eval_cached_count`](https://github.com/ollama/ollama/blob/main/docs/api/usage.mdx)；重新计算取输入减命中，不把它称为缓存写入指标。B 组操作期间 Host 新增模型调用 0，续测没有额外重算。实际滚过 1,000 条，999 个离屏正文卸载；222 个正文资源请求；地图切换及 fork 成功。Host 最大索引 32,757 B、最大正文 92,632 B。联合回归退出 0，4/4、0 跳过，总用时 116.28 s。Host 类型、lint 和补丁格式检查退出 0。

```powershell
$env:TZS_M22_ELECTRON = 'D:\PATH\electron\electron.exe'
$env:TZS_M22_LOCAL_MODEL = 'tzs-m22-smollm2:q4km'
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

模型需提前在本地 Ollama 注册。验的是 UI 操作前后真实模型进程内、等长合成前缀的 KV 复用，不是把 52 MiB 历史传入 4K 模型，也不推论其他模型、远端提供方或超过缓存 TTL 的命中行为。本节补齐前文所列真实 KV 缺项；最终签收以包含本证据的 PR 提交双平台 CI 通过为准。

### Windows CI 性能门槛修复

提交 `9b47f70` 的 [Windows 并行测试](https://github.com/InfoScout-X/Tzs/actions/runs/47080915353/job/144164296527) 中，归档索引为 553.8 ms，未通过 <500 ms。该提交在本机单独复测同样本为 127.2 ms、RSS 18,001,920 B。两次运行机器、负载均不同，不能单凭这个差异断定具体争用来源。

整改：Zstd 输出缓冲从 64 KiB 增至 256 KiB，减少线程池和 JS 交接；不变更输入、窗口、帧、累计解码、单行和任何响应上限。在 CI 里将分页读取器测试放到顺序独立组，避免和其他 Vitest 项目同一轮争用；保留 <500 ms、<40 MiB 和响应预算的硬断言，不重试取最优结果。

```powershell
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run packages/session-query/session-paged-reader/tests/paged-reader.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

Windows 本机复测退出 0，15/15、0 跳过。同一个 50 MiB 样本：索引 99.8 ms，采样峰值 RSS 增量 19,488,768 B（18.59 MiB），最大响应 461,469 B；49 条、7 页；损坏、超限和分页回归保持通过。M22 签收须以含本修复的同一 PR head 双平台通过为准。

## 复核轮次：合入 #38 后对最新 main 的独立重跑

PR #38（S22 发行阻塞）先合入 main，`a2314a9`。本分支随后合并 `origin/main`，无冲突，`pnpm-lock.yaml` 零差异，`pnpm install --offline --frozen-lockfile --ignore-scripts` 退出 0。以下数字均为本次在该合入点上重跑所得，不沿用前述轮次的记录。

| 项目 | 本次实测 | 判定 |
| --- | ---: | --- |
| 归档样本 | 6,795 B 压缩 / 52,428,800 B 解码，49 帧 | 与既有样本一致 |
| 索引耗时（独立进程采样） | 88.7 ms（单独跑）/ 102.0 ms（分层回归同轮） | <500 ms |
| 采样峰值 RSS 增量 | 19,447,808 B（18.55 MiB）/ 22,114,304 B（21.09 MiB） | <40 MiB |
| 保留堆增量 | 431,136 B / 429,336 B | <8 MiB |
| 最大序列化响应 | 461,469 B（450.65 KiB） | ≤512 KiB |
| 正文游标 | 7 页，49 条序号逐项核对 | 不漏不重 |
| Host SQLite 事件有效载荷 | 54,651,052 B，1,000 条 | ≥50 MiB |
| Host 最大索引 / 最大正文 | 32,757 B / 92,632 B | ≤512 KiB / ≤128 KiB |
| Host 索引遍历（10 页 HTTP 回环） | 320.9 ms / 360.8 ms | 参考值，非门槛 |
| Electron 视口 / 行数 | 685 px / 1,002 行 | — |
| Electron 滚动 | 到达 1,000 条，999 行离屏正文卸载并保留高度，223 个正文资源 | 达成 |
| 地图与分支 | 切回地图、设对比分支、从节点 fork，真实 RPC 返回独立子会话并选中 | 达成 |
| 模型调用增量 | 滚动、切图、fork 期间 0 | 0 |

复跑命令与退出码（Windows x64，Node v24.22.3，pnpm 11.28.5，Vitest 4.1.11）：

```powershell
pnpm run build --scope artifacts --serial            # 退出 0，4 项 gate，141.5 s
pnpm run build:desktop-electron                      # 退出 0
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run packages/session-query/session-paged-reader/tests/paged-reader.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept   # 退出 0，15/15
```

```powershell
# 分层回归：9 文件、52/52、0 跳过，退出 0
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run packages/session-query/session-paged-reader/tests packages/bundle/session-map/tests packages/client/ui-conversation/tests packages/client/ui-primitives/tests/conversation-cache.spec.ts apps/web/tests/wave2-views.spec.tsx apps/web/tests/wave2-api.spec.ts packages/orchestration/api/tests/v03-routes.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept

# Host HTTP E2E（无 Electron）：4/4、0 跳过，退出 0，23.59 s
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

真实 Electron 与本地模型联合用例（同一份 1,000 条 SQLite 夹具，Electron 44.7.0，Ollama 0.40.9，`tzs-m22-smollm2:q4km`）退出 0，4/4、0 跳过，总用时 111.03 s：

```powershell
$env:TZS_M22_ELECTRON = 'D:\PATH\electron\electron.exe'
$env:TZS_M22_LOCAL_MODEL = 'tzs-m22-smollm2:q4km'
node --max-old-space-size=2048 node_modules/vitest/vitest.mjs run --config vitest.e2e.config.ts apps/desktop-host/tests/v03-host-api.e2e.spec.ts --pool=threads --maxWorkers=1 --disableConsoleIntercept
```

本次 KV A/B 实测：A 组冷预热输入 1,734 / 命中 0，续测输入 1,735、命中 1,729、重新计算 6；B 组（千行滚动、切图、fork 期间）冷预热 1,734 / 0，续测 1,735 / 1,729 / 6。两组逐项相等，`calls = 0`。与上一轮记录（1,735 冷预热、1,736 续测）相差 1 个输入 token：合成前缀按每次运行生成 UUID 隔离，tokenizer 对该标记的切分长度会随字符内容变化，因此绝对值按轮次变化，判定依据是 A、B 两组在同一次运行内完全一致且命中量相同。结论仍限定在 Ollama 0.40.9 与 SmolLM2-135M-Instruct Q4_K_M，不推论其他模型、远端提供方或缓存过期后的行为。

本机其余门禁：`tsc -p tsconfig.host.json` 退出 0；`pnpm run lint` 0 warning / 0 error、6,191 文件；`node tools/identity/gate.mjs .` 0 命中；`pnpm run check:reuse` 0 新文件；`git diff --check` 退出 0。

`ELECTRON_RUN_AS_NODE=1` 若存在于宿主环境，Electron 会以纯 Node 启动并在 `main.cjs` 处报 `Cannot find module 'electron'`。该变量必须在运行联合用例前清除；它不是被测代码缺陷。

未验证范围沿用前文第 1、2、4、5 条：真机滚动未测帧率与浏览器长时堆；KV 未测其他模型与远端提供方；未做 V8 堆快照与长期留存压力；未在 macOS/Linux 桌面复测耗时与内存。
