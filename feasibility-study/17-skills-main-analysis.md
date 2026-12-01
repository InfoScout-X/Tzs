# 17 · skills-main（mattpocock/skills）源码分析

> 研究规范同 01–14。本文档独立成篇，不改动原有报告。
> 路径缩写：`MS/` = `D:\MyProject\Test.Project\personal-agent\skills-main\`。
> 与目标产品（Orbit Agent）的关系：**默认技能库的内容来源**。纯技能资产仓库，无运行时；价值落在 Skills System（05）的内容层与技能编写规范。

## 1. 项目定位与形态

- **身份**：Matt Pocock 的 "Skills For Real Engineers"，v1.3.2，MIT（`MS/package.json`、`MS/LICENSE`：Copyright (c) 2026 Matt Pocock）。仓库 github.com/mattpocock/skills，经 skills.sh 分发。
- **理念**（`MS/README.md:15-19`）：反对 GSD/BMAD/Spec-Kit 式"接管流程"的重框架——它们夺走控制权且流程 bug 难排查；本仓库技能**小、易改、可组合、模型无关**，鼓励 fork 改成自己的。
- **形态核实**：`package.json` 为 private 包，devDeps 仅 changesets + yaml；scripts 只有版本同步与 frontmatter 校验——**无任何运行时/构建产物**。分发两轨：插件（自动更新）与 skills.sh（可编辑副本，手工更新），README 明示二选一否则技能装两遍。
- 多宿主：Claude Code / Codex / GitHub Copilot 安装命令（README），`.claude-plugin/` 清单目录存在。

## 2. 结构与机制（源码核实）

### 2.1 技能清单（目录计数核实）

| 桶 | 数量 | 内容 |
|---|---|---|
| engineering | 20 | ask-matt、code-review、codebase-design、diagnosing-bugs、domain-modeling、grill-with-docs、implement、implement-spec、improve-codebase-architecture、pr、prototype、research、retro、setup-matt-pocock-skills、tdd、to-spec、to-tickets、triage、wayfinder、wizard |
| productivity | 7 | grill-me、grilling、handoff、teach、to-questionnaire、wait-what、writing-for-agents |
| in-progress | 8 | 孵化中（不稳定） |
| misc | 4 | **冻结不维护**（SCOPE.md:17，所有 issue 关闭） |
| deprecated | 0 | 空 |

## 2.2 技能编写范式（以 `MS/skills/engineering/tdd/SKILL.md` 为样本，已读全文核心）

- **frontmatter 极简**：name + description（触发条件写进 description："Use when the user wants… mentions 'red-green-refactor'…"）——技能发现靠描述匹配，不靠配置。
- **参考型技能 vs 会话型技能**：tdd 自述是"reference that makes the loop produce tests worth keeping"；codebase-design 被显式定义为"shared source of vocabulary… a reference to consult, not a session to run"（tdd SKILL.md:26）——**技能间以"查阅"而非"调用会话"组合**，这是与重框架的本质区别。
- **领域语言纪律**：探索代码库先读 GLOSSARY.md（若存在），测试名/接口词汇对齐项目领域语言，尊重所在区域 ADR（SKILL.md:10）——与 Orbit 的 Context 工程（CF M3 排序候选含文档）和 AME 记忆词汇治理天然衔接。
- **可验证的工程规则**：seam（公共边界）先与用户确认再写测试；反模式三条（实现耦合/同义反复/水平切片）各带"识别特征"；垂直切片 tracer bullet；red-before-green；重构归 code-review 技能不归 TDD 循环（SKILL.md:18-38）。**技能内容是可执行的判断规则，不是泛泛建议。**
- 配套文件：tests.md/mocking.md 按需引用（渐进披露，控制上下文占用）。

### 2.3 治理机制（`MS/SCOPE.md` 全文核心 + `.out-of-scope/`）

- 收录门槛双条件：**真实会话中观察到的失败**（假设性改进不收）+ 符合哲学（不收配置项/宿主分支/个人工作流 tweak——那些属于用户自己的 CLAUDE.md/AGENTS.md 或 fork）。
- `.out-of-scope/` 8 份拒绝记录（frozen-misc-skills、harness-name-collisions、native-question-tool、question-limits、subagent-recursion 等）——**每个被拒概念留档**，防止重复提案。
- 新技能提案关闭："能用现有技能组合出的行为，不新增技能"（SCOPE.md:18）。
- 工程化校验：`scripts/check-frontmatter.mjs`（技能元数据 lint）+ `sync-plugin-version.mjs`（changesets 版本同步到插件清单）。

## 3. 能力映射与复用分级

| 能力 | 源码位置 | 实现方式 | 复用程度 | 分级 | 方案 |
|---|---|---|---|---|---|
| 工程技能内容（16 个通用） | `skills/engineering/`（除 ask-matt/setup 外） | SKILL.md + 按需引用文件 | 高 | **A/B** | 内容入库为 Orbit 默认技能库；frontmatter/工具名适配 DSH skill 发现契约（B 部分） |
| 生产力技能 | `skills/productivity/`（handoff/writing-for-agents/grilling 等） | 同上 | 高 | **A/B** | handoff 与 SA 交接契约互补；writing-for-agents 作为技能编写规范 |
| 技能组合范式（reference vs session） | tdd/codebase-design 互引 | 内容内声明 | 高 | **C→规范** | 写入 Orbit 技能开发规范（05 配套），防止技能膨胀 |
| 治理机制（SCOPE/.out-of-scope） | `SCOPE.md`、`.out-of-scope/` | 文档制度 | 高 | **C→制度** | Orbit 技能库收录/拒绝流程直接借鉴 |
| frontmatter lint/版本同步 | `scripts/*.mjs` | Node 脚本 | 中 | **B** | 并入 Orbit 技能 CI（与 DSH verify-* 模式合流） |
| GLOSSARY/领域语言实践 | `GLOSSARY.md` + 技能内引用 | 文档约定 | 中 | **C** | 与 CF/AME 的词汇治理对接（09） |
| ask-matt / setup-matt-pocock-skills | `skills/engineering/` 对应目录 | 个人品牌/安装流 | 低 | **D** | 个人引流与特定安装流程，不入库 |
| in-progress / misc 桶 | 对应目录 | 孵化/冻结内容 | 低 | **D** | 不稳定/不维护，不引入（misc 已冻结） |

**与目标架构的冲突检查**：无运行时、无持久化、无事件机制，与 Cordis **零架构冲突**。适配点仅两处：a) 技能内提到的宿主工具名（如"call the Skill tool"）需映射为 DSH tool-skill 语义；b) 技能发现/加载走 DSH skill 包契约（`DSH/packages/skill/`），frontmatter 方言需按 DSH 发现器核对（**待确认项**，见 §5）。

## 4. 许可证审查

- **MIT**（`MS/LICENSE` + package.json license 字段，Copyright (c) 2026 Matt Pocock）。
- 义务：保留版权与许可声明；技能内容搬运/修改/再分发均允许，商业使用允许。
- 依赖：changesets/yaml 仅开发期（MIT 系），不进入产品。
- 注意：README 的 newsletter/aihero.dev 链接是作者引流，不构成使用限制；skills.sh 分发渠道的条款与仓库 MIT 许可独立（引入以本地仓库内容为准即可）。

## 5. 风险与待确认

1. **DSH 技能格式方言差异**：本仓库是 Claude 系 SKILL.md frontmatter（name/description）；DSH skill 发现器的元数据要求需逐字段核对（`DSH/packages/skill/` 源码）——适配工作量小但必须实测，标记待确认。
2. 技能内宿主工具名/子代理语义（如 subagent-recursion 已被上游明确拒绝）——移植时按 Orbit 的 subagent 契约改写，不照搬宿主行为假设。
3. in-progress 桶内容随时变动——若引入需锁版本（仓库有 changesets 版本纪律，v1.3.2 可作基线）。
4. 技能质量依赖模型遵循度——与 EGM 相同，建议继承 Orbit 侧"技能行为回归测试"（15 §2.3 的测试思想）做抽样验收。
5. 未逐篇读完 39 个技能全文（tdd 已读核心、清单与治理已全核实）；逐篇核对属移植期工作，不影响分级结论。

## 6. 对 Orbit 的落地建议（汇总）

- 以 v1.3.2 为基线，选 engineering 16 个通用技能 + productivity 7 个，作为 **Orbit 默认技能库种子**（MIT 声明保留）。
- 把"reference vs session 组合范式 + SCOPE 双门槛 + 拒绝留档"写入 Orbit 技能库治理规范。
- 与 EGM（15）分工：mattpocock 技能管**日常工程执行**（tdd/code-review/pr/triage），EGM 管**设计评审与漂移检查**，thermos 人格（16）管**严苛深审**——三者互补不重叠，统一经 DSH skill/subagent 契约装载。