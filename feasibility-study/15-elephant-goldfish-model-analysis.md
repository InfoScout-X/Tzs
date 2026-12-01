# 15 · elephant-goldfish-model-main 源码分析

> 研究规范同 01–14：实际读取本地源码，判断附路径依据，区分已实现与规划。本文档独立成篇，不改动原有报告。
> 路径缩写：`EGM/` = `D:\MyProject\Test.Project\personal-agent\elephant-goldfish-model-main\`。
> 与目标产品（Orbit Agent，见 04）的关系：这是**内容/工作流资产仓库**，不是运行时项目；其价值落在 Skills System 与 SubAgent 评审人格，而非基础设施。

## 1. 项目定位与形态

- **身份**：Google 开源的 EGM（Elephant-Goldfish Model）插件，v0.1.1，官网 egm.dev，仓库 github.com/google/elephant-goldfish-model（`EGM/plugin.json`）。口号 "Design with an elephant. Review with a goldfish."
- **理念**：Elephant（主 Agent）持项目上下文起草规格；Goldfish（评审子代理）**不带先前对话**、以全新视角审查草稿与引用材料，暴露未言明的假设与盲区；人做架构取舍并批准规格（`EGM/README.md:16-20`）。
- **形态核实**：技能（Markdown SKILL.md）+ 评审人格（agents/*.md）+ 文档标准（resources/）+ 多平台打包清单 + Python 打包/测试工具链。**无 Agent 运行时源码**——运行时寄生于宿主（Claude Code/Codex/Antigravity/Cursor/Gemini/Copilot/Windsurf/opencode）。
- `plugin.json` 明示 "Not an officially supported Google product"；OpenAI 扩展声明 `requires_local_executor: true`（评审需要本地执行器与隔离子代理，云端支持不完整）。

## 2. 结构与机制（源码核实）

### 2.1 技能与人格清单

- 8 个技能（`EGM/skills/`）：egm-bootstrap（代码库引导）、egm-brainstorm（构思）、egm-draft（起草规格）、egm-drift-report（文档↔代码漂移报告）、egm-lite、egm-resolve、egm-review（评审协议）、egm-review-loop（自选评审人/标准的通用评审循环）。
- 10 个评审人格（`EGM/agents/`）：bootstrap_orchestrator、codebase_details、comprehension、design_critic、implementation_readiness、inventive_catalyst、structural、style、synthesizer、zoom_out。
- 共享资源（`EGM/resources/`）：execution_instructions.md（7.6KB 执行规则）+ 5 份文档标准（feature-spec / heilmeier / implementation-readiness / re-implementation / zoom-out）。

### 2.2 评审协议（`EGM/skills/egm-review/SKILL.md`，已读核心 70 行）

- **五阶段流水线**（Stages 5→6→7→8→9）：Initial Zoom Out → Comprehension → Design Critique → Intermediate Zoom Out → Implementation Readiness；四种预设（interactive/uninterrupted/feature_spec/implementation）可跳段。
- **Goldfish 隔离**：评审子代理零对话历史；人格文件强制"严格只读、无状态心态、无闲聊"（`EGM/agents/design_critic.md:7-13` Core Mandates）；无子代理工具时**停止并声明"同上下文评审不是 Goldfish 评审"**（SKILL.md:21）——隔离是硬约束不是建议。
- **Artifact-First**：报告一律写文件、聊天只给路径；禁用 "brilliant/great/perfect" 等谄媚词（SKILL.md:22）。
- **交互不变量**：每个门控严格一个问题、单选、Option 0 为默认动作、门控是该响应步唯一工具调用（SKILL.md:23）——与 SuperAgent"一次一个具体问题"的最小注意力原则同构。
- **语义切分**：自动发现 `## Detailed Implementation Plan` 边界，划分 FeatureRange/DetailedRange，分别送不同评审阶段（SKILL.md:55-61）。
- **链接安全**：工作目录外链接/URL 需用户批准才纳入上下文；URL 抓存为本地文件再传绝对路径（SKILL.md:37-42）。

### 2.3 多平台适配与打包（已实现）

- 每宿主一套清单：`.claude-plugin/`（plugin.json + marketplace.json + agents 副本）、`.codex-plugin/`、`.cursor-plugin/`（含 rules/egm.mdc）、`.gemini/`、`com.github.copilot/`、`.windsurf/`、`.plugin/`、`adapters/opencode/`。
- 路径解析按宿主分支：`${CLAUDE_PLUGIN_ROOT}` vs `~/.gemini/config/plugins/egm/…`（SKILL.md:15,21）——技能内容内嵌宿主差异处理。
- **打包脚本** `EGM/scripts/pack_plugin.py`（已读头 40 行）：SHARED/HOST/SKILLS/REQUIRED_SHARED 四组 glob 清单，构建各宿主运行时目录与可复现 ZIP，剔除开发文件；`prepare_release.py` 配套。
- **测试体系**（`EGM/tests/`，pytest 9 + pyyaml，`pyproject.toml`）：test_claude/test_codex/test_cursor/test_copilot_adapter/test_opencode_adapter 等**真实宿主 trace 测试**、test_frontmatter（技能元数据）、test_link_integrity、test_packaging、test_harnesses；技能目录内另有 test_scenarios.yaml + TEST.md（egm-review）。**对"提示词资产"做工程化回归测试，是该仓库最值得学的实践。**

## 3. 能力映射与复用分级

| 能力 | 源码位置 | 实现方式 | 复用程度 | 分级 | 方案 |
|---|---|---|---|---|---|
| Goldfish 评审协议（五阶段+隔离） | `skills/egm-review/SKILL.md`、`resources/execution_instructions.md` | 提示词流程 | 高 | **B** | 改写为 Orbit 技能：子代理走 DSH subagent-spawn/fork，隔离语义由"新 Session 无历史"天然满足 |
| 10 个评审人格 | `agents/*.md` | 只读/无状态人格提示词 | 高 | **B** | 作为 assessor/评审子代理的人格库；路径变量改 DSH 技能根 |
| 文档标准 5 份 | `resources/*-standard.md` | 评审 rubric | 高 | **A** | 内容直接入库（保留 Apache-2.0 声明） |
| drift-report（文档↔代码漂移） | `skills/egm-drift-report/` | 提示词流程 | 高 | **B** | 移植为 Orbit 技能，与 CF M5 快照校验互补（一个查文档漂移、一个查压缩快照） |
| bootstrap（代码库引导） | `skills/egm-bootstrap/` + worker-return.schema.json | 编排子代理产出代码库文档 | 中 | **B** | 与 AME Episode/记忆初始化流程对接 |
| 多宿主打包/trace 测试 | `scripts/pack_plugin.py`、`tests/` | Python 工具链 | 中 | **C** | 借鉴"清单驱动可复现打包 + 提示词资产回归测试"模式；Orbit 用 TS 重写（不引入 Python 依赖） |
| 宿主路径分支模式 | SKILL.md 内 `${CLAUDE_PLUGIN_ROOT}` 等 | 内容内嵌适配 | 低 | **C** | Orbit 单一宿主，不需要；统一技能根解析即可 |

**与目标架构的冲突检查**：EGM 无运行时、无持久化、无自有 Agent Loop，与 Cordis 架构**零冲突**；唯一适配点是子代理生成方式（宿主工具名 → DSH subagent 服务）与技能根路径。其"隔离评审"理念与 SA MasterAssessor 的有界上下文评审（02 §2.3）互相印证，可直接增强 Orbit 的 assessor 插件人格库。

## 4. 许可证审查

- **Apache-2.0**（`EGM/LICENSE` 全文头部 + plugin.json `license` + 各文件 SPDX 头，如 pack_plugin.py:2）。
- 义务：保留 LICENSE/NOTICE、声明修改、专利授权条款；技能/人格文件自带 `license: Apache-2.0` frontmatter，搬运时保留。
- 商业使用：允许。"Not an officially supported Google product" 是免责声明，不影响复用权利。
- 核心依赖：仅开发期 Python（ruff/pytest/pyyaml，均宽松许可），**不进入产品运行时**。

## 5. 风险与待确认

1. 技能内容深度绑定宿主工具名与路径变量（已识别，B 级适配工作量集中在 frontmatter 与路径改写）。
2. 评审质量依赖模型能力与子代理隔离真实性——Orbit 侧必须保证评审 Session 确实无主对话历史（DSH fork/spawn 语义需按此验收）。
3. `tests/` 的宿主 trace 测试依赖各 CLI 实装，Orbit 不继承其测试运行环境，只继承测试思想。
4. 未逐行读完 8 个技能全文（egm-review 已读核心流程）；其余技能的细节差异在移植时逐个核对——**标记为移植期工作，不影响本文分级结论**。