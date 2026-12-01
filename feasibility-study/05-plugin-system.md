# 05 · 插件体系设计

## 1. 插件分类与粒度（回应"不机械拆分"）

按**生命周期与业务边界**划分六个插件族，而非 30 个能力 30 个包：

| 族 | 插件（包） | 粒度理由 |
|---|---|---|
| runtime-core | cordis vendor 九包（非业务插件，运行时地基） | 上游锁定，独立演进 |
| agent-core | agent（抽象）、agent-loop（默认实现）、llm、llm-retry、token-meter、model-router、system-prompt、tools（registry+executor 同包）、tool-executor-native/ptc | Loop/LLM/Router/Executor 各自可替换是硬需求；Registry 与 Executor 生命周期一致故同包（DSH 现状即合理） |
| session-context | session 全族、compaction 族、context-forge（M1+M2+M3+M5+M7）、ame-memory（S1–S9）、skill、spill | Context 工程五模块共享账本数据与 pre-step 时机，同包内聚；记忆独立包（不同生命周期：后台整理） |
| execution | shell 族、fs、jobs、subagent 族、mcp 族、browser-use、sandbox 族、approval、permission-presets、terminal | 每类执行资源独立生命周期与权限面；bash/pwsh 平台分派保持 DSH 拆分 |
| orchestration | orchestrator-core（Engine+Store+Effects）、worker-runtime、watchdog、assessor、sources-local、sources-github、sources-feishu、outbox-channels | Engine/Store/Effects 同包（单写者事务边界不可拆）；Source 每种独立插件（SA 已验证）；watchdog 独立（可关/可换） |
| platform | host-webserver、client 基座、plugin-manager、settings、logging、telemetry、permission-management、desktop-bridge、connector-remote（可选） | 平台能力与业务解耦 |

**可替换性保证**：agent-loop、llm provider、model-router、tool-executor、compaction、session-persistence、ame-memory、context-forge、watchdog、sources 全部只经 Service 契约被消费；替换 = 换 profile 里的一行 entry（DSH preset 机制已证明，`SA/cordis.patch.yml`）。

## 2. 插件接口（继承 DSH/Cordis 契约，不另造）

```ts
// 函数插件（DSH 主流形态，SA/src/index.ts 即此）
export const name = 'my-plugin'
export const inject = ['tools', 'llm']            // 响应式 coeffect：服务齐备才激活
export const Config: Schema<MyConfig> = ...        // schemastery
export function apply(ctx: Context, config: MyConfig): void | Promise<void> {
  ctx.effect(() => { /* setup */ return () => { /* 可逆清理 */ } })
}
// 类插件：class MyService extends Service { constructor(ctx){ super(ctx,'myService') } }
// 服务扩展：declare module '@deepseek-ai/cordis' { interface Context { myService: MyService } }
```

- 依赖声明：`inject` 数组或 `{name: metadata}` 对象（`DSH/vendor/cordis/src/registry.ts:19-37`）；可选依赖用 `ctx.inject([...], cb)` 或 `ctx.get(name)`。
- 事件契约：`declare module` 增补 `interface Events`，标注 `@mode emit|parallel|serial|bail|waterfall`（DSH 文档生成器强制，`scripts/gen-cordis-catalog.ts`）。
- 包清单：`package.json` 的 `dsh` 字段（manifestVersion 1、bundle.patch、client、engines.dsh）——新产品**保留同一 manifest 方言**以兼容 DSH 插件（见 07）。

## 3. 生命周期

- 状态机：PENDING→LOADING→ACTIVE→UNLOADING→DISPOSED/FAILED（`fiber.ts:177`）；依赖缺失自动回 PENDING（响应式 coeffect）。
- 装载：Loader entry 树 → resolve 模块 → Config 校验（internal/config waterfall，含插值）→ apply → effect 收集。
- 卸载：逆序执行 effect disposer；服务自动注销；子 fiber 级联；UNLOADING 期拒绝新 effect（vendor V6 加固）。
- 替换：同服务名新实现 entry 启用 + 旧 entry disabled → 依赖方经 isolate/intercept 或重启感知；**核心服务替换必须走 isolate 域**避免全局抖动（`context.ts:126-130` 隔离域不回退语义）。
- 热更新：开发态 HMR（vendor/hmr）；生产态 volatile 配置走 `loader/volatile-update` 不重挂载（`vendor/loader/src/index.ts:34`），结构性变更走 `fiber.restart()`（SA 账号变更即此模式）。

## 4. 目录结构（新仓库）

```
tzs/
├─ vendor/                      # A 级复用：cordis 九包（保留上游 LICENSE + 修改日志）
├─ packages/
│  ├─ agent/                    # agent, agent-loop, llm, llm-retry, token-meter, model-router,
│  │                            # system-prompt, tools, tool-executor-native, tool-executor-ptc
│  ├─ session/                  # session-format(v4), persistence-jsonl|sqlite, projection, query, …
│  ├─ context/                  # compaction 族, context-forge, ame-memory, skill, spill
│  ├─ execution/                # shell 族, fs, jobs, subagent 族, mcp 族, sandbox 族, approval, browser-use
│  ├─ orchestration/            # orchestrator-core, worker-runtime, watchdog, assessor,
│  │                            # sources-local|github|feishu, outbox-channels
│  ├─ platform/                 # host-webserver, plugin-manager, settings, logging, telemetry,
│  │                            # permission-management, connector-remote(可选)
│  └─ client/                   # web 基座 + ui-slots + 编排面板 + 插件管理 UI
├─ mods/                        # CC 插件层移植体（标识已改写，见 15）
│  ├─ tzs-policy-seat/          # ← sec-default（273 文件）：托管策略 seating
│  ├─ tzs-outbound-guard/       # ← privacy（12 文件）：出站 DLP
│  ├─ tzs-compliance/           # ← hipaa-default（10 文件）：组织级策略槽
│  ├─ tzs-diff-view/            # ← diff（846 文件）：差异视图
│  ├─ tzs-telemetry/            # ← telemetry（271 文件）：遥测（默认关闭）
│  ├─ tzs-agents-md/            # ← agents-md（75 文件）：项目约定注入
│  └─ tzs-easel/                # ← easel（1786 文件）：画布/可视化
├─ apps/
│  ├─ desktop/                  # Electron 壳（electron-builder）
│  ├─ desktop-host/             # Host 子进程入口
│  └─ cli/                      # 无头模式（调试/服务器）
├─ profiles/                    # 默认 profile + bundle patch（cordis.yml 方言）
├─ scripts/                     # verify-* 契约校验（继承 DSH 模式，裁剪）+ check-tzs-identity
└─ docs/
```

## 5. 插件权限与隔离

- **服务隔离**：`isolate` 让每个 Session preset 拥有独立 shell/compaction 域（`SA/cordis.patch.yml:44-47` 已示范）；插件默认只见注入服务。
- **能力权限**（新增，DSH 无完整插件级权限）：manifest 增加 `permissions` 声明（fs 范围/net 域名/subprocess/敏感服务），plugin-manager 安装时审批，Host 以 guard/intercept 强制（详见 10）。V1 先做"声明 + 安装审批 + 工具 guard"，不做进程级插件沙箱（成本见 12 R12）。
- **UI 隔离**：插件 UI 走 client slot 契约；禁止 iframe 嵌 Host HTML、禁止 require UI primitives（继承 CF 禁止清单，`CF/…V2.0.md` §1.3）。
- **版本管理**：`engines.dsh`（兼容基线）+ semver peerDeps（SA 模式）；plugin-manager 的 versions/build-approval 机制继承；**兼容预检失败拒绝激活而非带病运行**（`app-boot/src/plugin-compatibility.ts`）。

## 6. 配置管理

- 三层：profile（cordis.yml + bundle patch 分层）→ entry config（schemastery 校验 + volatile 热提交）→ 业务设置（SA Settings/Versions 修订快照，origin: panel|tool|sync）。
- 插件配置表单：DSH settings 服务自动生成（SA 用 `settings.configure({auto:false})` 关闭自绘面板的冲突，`SA/src/index.ts:13`）——新产品保留该开关契约。
- 敏感配置：credentials 包 + OS keychain（DSH credentials 族），不落明文 patch。