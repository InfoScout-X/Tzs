# 24 · 记忆层（Memory Engineering）技术参考

> 研究规范同 01–19。本文档独立成篇，不改动原有报告；分级沿用 `03-capability-mapping.md` 的 **A 直接复用 / B 适配复用 / C 仅借鉴 / D 不移植**。
> 路径缩写：`ME/` = `D:\MyProject\Test.Project\personal-agent\Memory-Engineering\`；`TZ/` = `D:\MyProject\Test.Project\personal-agent\Tzs\`。
> 与目标产品（Tzs）的关系：**两种记忆范式的正面对照**。letta-code 的「有状态文件系统 + 模型自编辑」（增量）与 mem0 的「无状态 API + 批量重建」（批处理）代表两条互斥路线；Tzs 的 `ame-memory` + `session-projection` 形状属于前者，本报告给出「抄 letta 的三分结构、只取 mem0 的存储契约与融合公式」的完整依据。

## 1. 项目背景与技术参考目标

Tzs 的记忆面现状（实测）：

- `packages/context/ame-memory`（7 文件 88482B）：`consolidate.ts`（`EpisodeCandidateExtractor`/`createConsolidateEffectHandler`/`ConsolidatePayloadSchema`）、`inject.ts`（`selectForContext`/`formatContextSnippet`/`defaultTokenEstimator`）、`operations.ts`（36713B，`MEMORY_TYPES`/`MEMORY_STATUSES`/`MEMORY_OP_TYPES`/`EPISODE_OUTCOMES`/`MAX_EXCERPT_LENGTH`/`EvidenceRefSchema`）、`search.ts`（`MemorySearchEngine`/`buildFtsTrigramQuery`/`buildLikePattern`/`searchMemoryWithDiagnostics`）、`store.ts`（`AME_SCHEMA_VERSION`/`MemoryDatabaseVersionError`/`AmeMemoryStore`）、`tools.ts`（`MEMORY_TOOL_NAMES`/`createMemoryTools`）。
- `packages/session/*`（25 包）：`session-projection`（2 文件 46638B）、`session-format` 链（v0→v4，共 307778B 迁移代码）、`session-persistence-{jsonl,sqlite}`（209382 / 105468B）。
- `packages/spill/*`（3 包）：`spill`、`spill-local`（30975B）、`spill-policy`（15973B）。

三个待决策点：

1. **记忆的写入权归谁**。mem0 的现行实现（`ADDITIVE_EXTRACTION_PROMPT`）让 LLM 只输出 ADD，去重靠 md5 + 实体相似度；letta 让模型直接 `Write`/`Edit`/`ApplyPatch` 写记忆文件。Tzs 的 `AME_OP_TYPES` 是第三种：**操作受控写入**（`MEMORY_OP_TYPES` 定义操作种类，`MemoryDatabaseVersionError` 守护 schema）。三者对「模型能否直接改记忆」的回答完全不同。
2. **记忆注入到哪个位置**。letta 的 `prependReminderPartsToContent` 把 reminder **拼到 user content 之前**而非 system role——这是对「system prompt 会被缓存」的规避。Tzs 的 `ame-memory/src/inject.ts` 走 `ctx.systemPrompt.context()`（`CONTEXT_ORDERS` 的 `WORKING_DIRECTORY: 100` 一族），属于 system 侧。
3. **检索融合公式**。mem0 的 BM25 sigmoid 归一 + 实体加成是可直接落码的数学；Tzs 的 `MemorySearchEngine` 用 FTS5 trigram + LIKE 双路，没有 BM25 归一。

**目标**：给出三条决策的证据与裁决；**非目标**：不引入 Python；不把 Tzs 的记忆改成 git MemFS（Tzs 用 `storage-json`/`storage-sqlite`）；不搬 mem0 的 vector store 生态。

## 2. 开源项目选型清单

| repo | GitHub | 版本（实测） | 许可证 | 技术栈 | 选它的理由 |
|---|---|---|---|---|---|
| mem0 | `github.com/mem0ai/mem0` | `pyproject.toml` → `name = "mem0ai"`, `version = "2.2.1"`；`requires-python = ">=3.10,<4.0"`（`mem0/AGENTS.md` 另要求 `mem0/` 内代码兼容 3.9，**两者矛盾，事实并列**） | Apache-2.0（`LICENSE` 首行 `Apache License` / `Version 2.0, January 2004`） | pydantic>=2.7.3、qdrant-client>=1.12.0、openai>=1.90.0、httpx>=0.28.0、posthog>=7.14.0、sqlalchemy>=2.0.31、protobuf>=5.29.6,<7.0.0；build-backend `hatchling`；`mem0-ts/` 用 tsup 双 CJS+ESM、jest、Node 20/22 | 唯一给出完整「抽取 → 去重 → 融合检索」批处理链的实现，且 `VectorStoreBase` 的方法集定义了存储层的通用契约 |
| letta-code | `github.com/letta-ai/letta-code` | `package.json` → `"name": "@letta-ai/letta-code"`, `"version": "0.34.72"`, `"type": "module"`, `"packageManager": "bun@1.3.14"`, `bin: { letta: "letta.js" }`；发布产物需 Node `^22.23.4, ^24.22.1, or ^26.12.1` | Apache-2.0（`LICENSE` 首行 `Apache License` / `Version 2.0, January 2004`） | Bun + TS strict + Biome 2.2.5（**无 Prettier**）+ `@letta-ai/letta-client` + `@earendil-works/pi-ai` + Ink | **同语言**（TS），且其「记忆块 + reminder + 工具三分」与 Tzs 的 `ame-memory` + `session-projection` 形状同构，是优先参照 |

**选型说明**：两者的范式互斥，不是"挑一个更好的"——而是"哪部分该抄谁"。mem0 的可搬部分是**存储契约与数学**（与范式无关），letta 的可搬部分是**结构**（与语言无关且同构）。

## 3. 技术架构分析

### 3.1 mem0：四层 + 一层编排，但抽取协议已被简化

`mem0/` 下四层：

- **抽象层** `mem0/memory/base.py`（`:6-53`）：`class MemoryBase(ABC)` 只有 **5 个 abstractmethod** —— `get`(:6)、`get_all`(:19)、`update`(:29)、`delete`(:43)、`history`(:53)。**基类不含 `add`/`search`**，这两个是 `Memory` 的独占能力。
- **实现层**：`Memory`(`main.py:487`) 与 `AsyncMemory`(`main.py:2195`)，各自持有 `embedding_model`/`llm`/`vector_store`/`db`/`reranker`/`entity_store`。
- **抽取层**：`mem0/configs/prompts.py` 的 prompt 常量 + builder。
- **存储层**：`vector_stores/` **27 个实现**共用 `VectorStoreBase`；`memory/storage.py` 的 `SQLiteManager` 提供 history + messages 两表。

**任务书假设需要修正**：本版本**没有** `mem0/memory/graph_memory.py`、**没有** `migration.py`、**没有** `mem0/graphs/`。图能力已被「实体库」取代（Phase 7 + `entity_store`）。

**最重要的架构事实**：README 常见的 ADD/UPDATE/DELETE/NOOP 四操作协议在运行时**已是死代码**。`DEFAULT_UPDATE_MEMORY_PROMPT`(`configs/prompts.py:176`) 确实写了「four operations」，`get_update_memory_messages`(:406) 配套，但 grep 全仓后这两个符号**只出现在 prompts.py 自身与 `tests/configs/test_prompts.py`**（后者断言 `result.startswith(prompts.DEFAULT_UPDATE_MEMORY_PROMPT)`）——运行时零调用。现行 `ADDITIVE_EXTRACTION_PROMPT`(:468) 开篇逐字 **`Your sole operation is ADD:`**。

裁决被降解为三道机械闸：LLM 只输出 add 列表 → md5 哈希去重（Phase 4/5）→ 实体相似度 ≥0.95 合并（Phase 7）。**update/delete 变成独立 API 调用**（`main.py:1829` / `1883`），不再由抽取阶段决定。

### 3.2 letta-code：三腿架构 + git 落盘的 MemFS

- **记忆块**：`MEMORY_BLOCK_LABELS = ["persona", "human"] as const`(`src/agent/memory.ts:5`)，内容来自 `.mdx` 资产（frontmatter + 正文），`getDefaultMemoryBlocks()`(:75) 模块级缓存。`READ_ONLY_BLOCK_LABELS = ["memory_filesystem"]`。
- **MemFS**：记忆以 **git 仓库**形式落 `.letta/agents/<id>/memory/`。两种格式 `LocalMemoryFormat = "memfs-v1" | "memfs-v2"`(`memory-format.ts:4`)，判据 `existsSync(join(memoryDir,"MEMORY.md"))`。v2 下根级 `.md` 为 core memory（直接进 system prompt），其余全部 deferred。
- **自编辑**：模型用 `Write`/`Edit`/`ApplyPatch` 写记忆文件，用 `Memory(path)` 读 deferred 部分。`isOwnMemoryWrite(...)` 专门为「写自己的记忆」放行。
- **分层约束**（`AGENTS.md` 强制、`scripts/check-layer-boundaries.js` 拦）：`cli/ → websocket/ → agent/ → tools/ → backend/ → providers/ → permissions/ → telemetry/ cron/ channels/ → utils/`，禁止上行 import。

### 3.3 三条路线的裁决

| 维度 | mem0 | letta | **Tzs（现状）** |
|---|---|---|---|
| 写入权 | LLM 只提议 ADD，机械闸决定 | 模型直接写文件 | **受控操作**（`MEMORY_OP_TYPES`） |
| 一致性来源 | md5 + 实体相似度 | git commit 快照（只读 HEAD） | `AME_SCHEMA_VERSION` + `MemoryDatabaseVersionError` |
| 注入位置 | 检索结果拼进 prompt | **prepend 到 user content** | `systemPrompt.context()`（system 侧） |
| 检索 | 向量 + BM25 sigmoid + 实体加成 | 文件树遍历 + deferred 标记 | FTS5 trigram + LIKE 双路 |
| 可审计性 | history 表（`actor_id`/`role`/`is_deleted`） | git log | **`AME_OP_TYPES` + `EvidenceRefSchema`** |

**裁决**：Tzs 的「受控操作 + 显式 evidence 引用」在可审计性上强于两者（mem0 的 history 只记变更前后文本，letta 的 git log 只记文件 diff，都不记「这次写入依据哪条 episode」）。这条优势必须保留。**该抄 letta 的是结构**（块/提醒/工具三分），**该抄 mem0 的是契约与公式**（`VectorStoreBase` 的三态返回值、BM25 sigmoid 归一）。

## 4. 核心源码分析与定位

### 4.1 mem0

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `ME/mem0-main/mem0/memory/base.py:6-53` | `MemoryBase.get/get_all/update/delete/history` | 5 个 abstractmethod，**无 add/search** |
| `ME/mem0-main/mem0/memory/main.py:487-488` | `class Memory(MemoryBase)` / `__init__` | 装配 embedder/llm/vector_store/db/entity_store |
| 同文件 `:731` | `from_config` | `MemoryConfig` → 实例，工厂延迟加载 |
| 同文件 `:760-773` | `add(messages, *, user_id, agent_id, run_id, metadata, timestamp, expiration_date, infer=True, memory_type, prompt)` | `:817` `timestamp` 非空即抛 `get_temporal_feature_error_message("sync","add","timestamp")` |
| 同文件 `:881-1220` | `_add_to_vector_store` | `:918` `# === V3 PHASED BATCH PIPELINE ===` 八阶段 |
| 同文件 `:1393-1405` | `search(query, *, top_k=20, filters, threshold=0.1, rerank, explain, reference_date, show_expired)` | `:1472` 无 user_id/agent_id/run_id 抛 `filters must contain at least one of: user_id, agent_id, run_id. Example: filters={'user_id': 'u1'}` |
| 同文件 `:1642` | `_search_vector_store` | 9 步融合：BM25 过取 → 实体加成 → `score_and_rank` |
| 同文件 `:1829-1881` | `update(memory_id, text, metadata, expiration_date, data)` | `:1868` 三项全空抛 `At least one of text, metadata, or expiration_date must be provided.` |
| 同文件 `:2052-2114` | `_update_memory` | 重算 `hash`/`text_lemmatized`/`updated_at`；`:2092` `updated is False` 抛 id 不存在；`text_changed` 时先 `_remove_memory_from_entity_store` 再 `_link_entities_for_memory`(2110-2112) |
| `ME/mem0-main/mem0/memory/storage.py:102-119` | `_create_history_table` DDL | `id TEXT PRIMARY KEY, memory_id TEXT, old_memory TEXT, new_memory TEXT, event TEXT, created_at DATETIME, updated_at DATETIME, is_deleted INTEGER, actor_id TEXT, role TEXT` |
| `ME/mem0-main/mem0/vector_stores/base.py:4-94` | `VectorStoreBase` | 11 个抽象方法 + `keyword_search`(:72，默认 `return None`) + `search_batch`(:89) |
| `ME/mem0-main/mem0/vector_stores/qdrant.py:432/454/471` | `search` / `search_batch` / `keyword_search` | Qdrant 侧 BM25 用 `SparseVector`（`_encode_bm25` 128） |
| `ME/mem0-main/mem0/configs/base.py:29` | `MemoryConfig` | vector_store/llm/embedder/history_db_path/reranker/version=`"v1.1"`/custom_instructions |
| `ME/mem0-main/mem0/configs/vector_stores/qdrant.py:6-37` | `QdrantConfig` + `check_host_port_or_path` | `Either 'host' and 'port' or 'url' and 'api_key' or 'path' must be provided.`；另有 `validate_extra_fields` 拒未知键 |
| `ME/mem0-main/mem0/configs/prompts.py:468` / `:918-944` | `ADDITIVE_EXTRACTION_PROMPT` + `# OUTPUT FORMAT` | `{"memory":[{"id":"0","text":"…","attributed_to":"user","linked_memory_ids":["uuid"]}]}` |
| `ME/mem0-main/mem0-ts/src/oss/src/memory/index.ts:720` | `async add(messages, config)` | Phase 0-7 与 Python 同构 |
| `ME/mem0-main/mem0-ts/src/oss/src/vector_stores/base.ts` | `interface VectorStore` | `update(...): Promise<boolean \| void>`，注释逐字 `"true: record changed; false: id does not exist; void: the store cannot tell."` |
| `ME/mem0-main/server/main.py:367/452/506` | REST | `POST /memories` / `POST /search` / `GET /memories/{id}/history`；`server/routers/` 无 memories router |

**TS↔Python 方法行号对照**：`add`(720)↔760、`get`(1292)↔1222、`search`(1332)↔1393、`update`(1653)↔1829、`delete`(1701)↔1883、`deleteAll`(1720)↔1904、`history`(1785)↔1960、`getAll`(1844)↔1269、`reset`(1792)↔2146。payload 键差异：Python `text_lemmatized`/`created_at` vs TS `textLemmatized`/`createdAt`。

**八阶段运行链**：
1. Phase 0（920-923）：`session_scope = _build_session_scope(filters)`；`self.db.get_last_messages(session_scope, limit=10)`；`parse_messages(messages)`。
2. Phase 1（925-940）：`embed(parsed_messages,"search")` → `vector_store.search(..., top_k=10, filters)` → UUID 重映射为顺序整数（注释逐字 `# Map UUIDs to integers (anti-hallucination)`）。
3. Phase 2（942-991）：单次 `llm.generate_response(..., response_format={"type":"json_object"})`，agent 域追加 `AGENT_CONTEXT_SUFFIX`；异常 `raise LLMError(f"LLM extraction failed: {e}")`(971)。
4. Phase 3（993-1005）：`embed_batch(mem_texts,"add")`，失败逐条回落。
5. Phase 4/5（1007-1045）：`mem_hash = hashlib.md5(text.encode()).hexdigest()`(1022)，命中 `existing_hashes`/`seen_hashes` 即跳过。
6. Phase 6（1047-1098）：`vector_store.insert(...)`，全失败 `raise VectorStoreError(f"Failed to insert any of the {len(records)} extracted memories into the vector store")`(1074)；随后 `db.batch_add_history(...)`。
7. Phase 7（1100-1204）：实体抽取 → `entity_store.search_batch(top_k=1)`，`semantic_match = matches[0] if matches and matches[0].score >= 0.95 else None`(1166)。
8. Phase 8（1206-1220）：`db.save_messages(...)` + `capture_event("mem0.add", ...)`。

### 4.2 letta-code

| 路径:行 | 符号 | 机制 |
|---|---|---|
| `ME/letta-code-main/src/agent/memory.ts:5` | `MEMORY_BLOCK_LABELS` | `["persona", "human"] as const` |
| 同文件 `:36-79` | `loadMemoryBlocksFromMdx` / `getDefaultMemoryBlocks` | 读 `MEMORY_PROMPTS[...]`，产出 `{label, value: body, description?, read_only?}` |
| `ME/letta-code-main/src/agent/memory-format.ts:6-23` | `detectMemoryFormat` / `isCoreMemoryPath` / `isProjectedMemoryPath` | v2 core = 无 `/` 的 `.md`；v1 = `system/` 前缀 |
| `ME/letta-code-main/src/agent/memory-filesystem.ts:252` | `renderMemoryFilesystemTree` | 预算 `maxLines`/`maxChars`/`maxChildrenPerDir`，截断提示 `` `[Tree truncated: showing ${…} of ${…} entries. ${…} omitted.]` `` |
| `ME/letta-code-main/src/backend/local/system-prompt-compilation.ts:13` / `:377` | `CORE_MEMORY_VARIABLE = "{CORE_MEMORY}"` / `injectCoreMemory` | 无占位则尾部追加，再 `replaceAll` |
| 同文件 `:151` | `renderRootMemoryProjection` | 根 core 文件 → `<persona>`/`<human>` 标签；`MEMORY.md` → `<memory>` + `<deferred-memory>`，每子目录 `<directory path="…" index="…/MEMORY.md" />` |
| 同文件 `:81` | `collectCommittedMemoryFiles` | **只读 git HEAD**：`git ls-tree -r --name-only HEAD` + `git show HEAD:<path>` |
| 同文件 `:388` / `:429` | `compileAvailableSkillsBlock` / `compileLocalSystemPrompt` | `<available_skills>` 追加到 system prompt 尾 |
| `ME/letta-code-main/src/tools/impl/memory.ts:314` | `memory(args)` | 逐层校验路径，输出 `<memory_content>`/`<memory_files>`/`<deferred-memory>` |
| `ME/letta-code-main/src/tools/define-tool.ts:14-21` | `ToolAssets` / `defineTool` | `{schema, description, modelForm, impl}` 四件套 |
| `ME/letta-code-main/src/agent/skills.ts:186` / `:374` | `discoverSkills` / `formatSkillsAsSystemReminder` | 四级发现（bundled→global→agent→project，后写覆盖）+ `<system-reminder>` 列表 |
| `ME/letta-code-main/src/tools/impl/skill.ts:310` / `:347` | `wrapSkillContent` / `queueSkillContent` | 正文包进 `<skill-content name="…">` 后入队 |
| `ME/letta-code-main/src/reminders/engine.ts:546` / `:572` | `buildSharedReminderParts` / `prependReminderPartsToContent` | 遍历 catalog，provider 返回非空即收；**prepend 到 user content** |
| `ME/letta-code-main/src/queue/queue-runtime.ts:105` | `class QueueRuntime` | `QueueItem` 联合 `message \| task_notification \| cron_prompt \| mod_continue`(:48) |
| `ME/letta-code-main/src/backend/local/compaction.ts:216` / `:615` | `runLocalPressureCompaction` / `planLocalSlidingWindowCompaction` | 上下文压力触发压缩 |
| `ME/letta-code-main/src/permissions/checker.ts:90` | `checkPermission(toolName, toolArgs, permissions, workingDirectory, modeState?, agentId?, modTools?)` | v1/v2 引擎分派（`isPermissionsV2Enabled()`） |
| `ME/letta-code-main/src/mods/types.ts:196-611` | `ModTurnStartEvent` … `ModPermissionRegistration` | turn/tool/llm/compact 六对事件 + capability |

**一条用户消息的链**：
1. **入队**：`QueueRuntime.enqueue`(127)，`QueueItem.kind` 区分四态；`tryDequeue(blockedReason)`(189) 受阻塞态约束。
2. **拼 reminder**：`buildSharedReminderParts(context)` 先 `context.state.turnCount += 1;`(552)，再按 `SHARED_REMINDER_CATALOG` 顺序过滤 `reminder.modes.includes(context.mode)`，逐个 `await provider(context)`，`if (!text) continue;`。随后 `prependReminderPartsToContent(content, parts)` 把 reminder 拼在 **user content 之前**。
3. **拼 system prompt**：`compileLocalSystemPrompt` → `collectCommittedMemoryFiles`（只读 git HEAD）→ `renderRootMemoryProjection`(v2) / `renderMemfsProjection`(v1) → `injectCoreMemory` 替换 `{CORE_MEMORY}` → `appendAvailableSkillsBlock`。
4. **工具调用**：`defineTool` 把 `schema` + `description` 转成 `functionToolForm` 给模型；`impl` 本地执行。
5. **记忆回写**：`Write`/`Edit`/`ApplyPatch` 写 MemFS，`claimMemoryOperation` 拿 `.letta/.../letta-memory-operation.lock`（`LEASE_OPTIONS = { reapOnlyDeadOwner: true, retryMs: 100 }`），失败抛 `"Failed to acquire memory checkout"`。权限侧由 `isOwnMemoryWrite` 放行写自己记忆。
6. **压缩**：超压时 `runLocalPressureCompaction`，默认 `LOCAL_DEFAULT_COMPACTION_MODE = "sliding_window"`、`LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE = 0.3`；`assertLocalCompactionProgress` 强制 `messages_count_after < before || context_tokens_after < before`。

### 4.3 可复现常量

**mem0**：`search` 默认 `top_k=20`、`threshold=0.1`；过取 `internal_limit = max(limit * 4, 60)`(1655)；`get_bm25_params` 按词数返回 `(midpoint, steepness)`：≤3→`(5.0, 0.7)`、≤6→`(7.0, 0.6)`、≤9→`(9.0, 0.5)`、≤15→`(10.0, 0.5)`、else→`(12.0, 0.5)`；归一 `normalize_bm25 = 1.0 / (1.0 + math.exp(-steepness * (raw_score - midpoint)))`；`ENTITY_BOOST_WEIGHT = 0.5`；`DELETE_ALL_BATCH_SIZE = 1000`(main.py:136)；`PAST_MESSAGE_TRUNCATION_LIMIT = 300`(prompts.py:965)；`combined = min(raw_combined / max_possible, 1.0)`，阈值只 gate semantic。

**letta**：`ALL_WORD_LIMIT = 500`、`SLIDING_WORD_LIMIT = 300`、`SUMMARY_TRUNCATION_SUFFIX = "... [summary truncated to fit]"`、`TRANSCRIPT_FALLBACK_MAX_CHARS = 120000`；`Memory` 工具 `MAX_FILE_BYTES = 10 * 1024 * 1024`、二进制判据 `readPrefix(fullPath, 8_000).includes(0)`；`LIMITS`（`src/tools/impl/truncation.ts:4`）`READ_MAX_LINES: 2_000`、`READ_OUTPUT_CHARS: 30_000`、`MEMORY_MAX_ENTRIES: 10`；git 子进程 `timeout: 5_000`、`maxBuffer: 64 * 1024 * 1024`。

## 5. 自研功能映射

| Tzs 能力 | 源码位置 | 与 mem0 / letta 的对照 |
|---|---|---|
| 记忆类型与状态 | `ame-memory/src/operations.ts`(36713B) — `MEMORY_TYPES`/`MEMORY_STATUSES`/`MEMORY_OP_TYPES`/`EPISODE_OUTCOMES`/`MAX_EXCERPT_LENGTH`/`EvidenceRefSchema` | **`EvidenceRefSchema` 是独有物**：每次写入带「依据哪条 episode」的引用，两参照都没有 |
| 存储 | `ame-memory/src/store.ts` — `AME_SCHEMA_VERSION`/`MemoryDatabaseVersionError`/`AmeMemoryStore` | 比 mem0 的 `SQLiteManager` 多了 schema 版本错误类；比 letta 的 git 快照更结构化 |
| 检索 | `ame-memory/src/search.ts` — `MemorySearchEngine`/`buildFtsTrigramQuery`/`buildLikePattern`/`searchMemoryWithDiagnostics` | 走 FTS5 trigram + LIKE 双路，**无 BM25 归一**；mem0 有 sigmoid 归一 + 实体加成 |
| 注入 | `ame-memory/src/inject.ts` — `selectForContext`/`formatContextSnippet`/`defaultTokenEstimator` | 走 `ctx.systemPrompt.context()`（system 侧）；letta 走 user content prepend |
| 固结 | `ame-memory/src/consolidate.ts` — `EpisodeCandidateExtractor`/`createConsolidateEffectHandler`/`ConsolidatePayloadSchema` | 对应 mem0 的 Phase 2（LLM 抽取），但 Tzs 只产候选不直接写（`createConsolidateEffectHandler` 走 Effect 队列） |
| 工具面 | `ame-memory/src/tools.ts` — `MEMORY_TOOL_NAMES`/`createMemoryTools` | 对应 letta 的 `Memory` 工具；Tzs 是复数工具集而非单一工具 |
| 会话投影 | `session/session-projection`(46638B) — `ProjectionDefinition`/`ProjectionHandle`/`ProjectionSnapshot`/`ProjectionCheckpoint`/`SessionProjectionRegistry` | **两参照都没有**；这是 Tzs 把「事件 → 派生视图」做成可插拔契约的实现 |
| 持久化 | `session-persistence-{jsonl,sqlite}`（209382 / 105468B）+ `session-format` v0→v4 迁移链（307778B） | 两参照都无版本迁移链 |
| 溢出 | `spill`/`spill-local`(30975B)/`spill-policy`(15973B) — `Config`/`apply` | 对应 letta `renderMemoryFilesystemTree` 的三重预算，但 Tzs 是独立包 |
| 提醒 | **无** | letta 的 `SHARED_REMINDER_CATALOG` + `prependReminderPartsToContent` 是 Tzs 缺失的一整层 |

## 6. 源码复用与二次开发方案

### 6.1 letta-code（Apache-2.0，TS→TS 零阻抗）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| `defineTool` 四件套 | `src/tools/define-tool.ts`（全文 14-21 行区域，文件约 400 行） | 高 | **A** | 直接移植进 `TZ/packages/agent/tools`；`{schema, description, modelForm, impl}` 与 Tzs 的 `ToolDefinition` 契约可并存（前者是声明形状，后者是运行时对象） |
| reminder 拼接策略 | `src/reminders/engine.ts:572` `prependReminderPartsToContent` | 高 | **A** | 移植「拼到 user content 而非 system role」这条决策；Tzs 的 `ame-memory/src/inject.ts` 当前走 system 侧，需新增 user 侧注入通道 |
| catalog 覆盖自检 | `src/reminders/engine.ts` 的 `assertSharedReminderCoverage()`（模块底部立即执行） | 高 | **A** | **必须抄**：catalog ↔ provider 不一致就启动即崩，胜过运行时静默漏发 |
| 技能发现四级 | `src/agent/skills.ts:186` `discoverSkills` | 高 | **A** | bundled→global→agent→project，后写覆盖；Tzs 的 `packages/context/skills`(66240B) 已有类似但需对齐优先级 |
| 技能 reminder 模板 | `src/agent/skills.ts:374` `formatSkillsAsSystemReminder` | 高 | **A** | `<system-reminder>` 列表格式直接抄 |
| 队列四态 | `src/queue/queue-runtime.ts:48` `QueueItem` | 高 | **A** | `message`/`task_notification`/`cron_prompt`/`mod_continue` 直接落成 Tzs 的 `TriggerInput` 判别联合 |
| 树渲染预算 | `src/agent/memory-filesystem.ts:252` | 高 | **B** | 三重预算（`maxLines`/`maxChars`/`maxChildrenPerDir`）+ 显式截断提示，移植进 `TZ/packages/spill/spill-policy` |
| 核心记忆注入 | `src/backend/local/system-prompt-compilation.ts:377` `injectCoreMemory` | 中 | **B** | `{CORE_MEMORY}` 占位 + 无占位则尾部追加 + `replaceAll` 三步逻辑；Tzs 已有 `PromptSection`，需改成 section 形式而非字符串替换 |
| 记忆块定义 | `src/agent/memory.ts:5` `MEMORY_BLOCK_LABELS` | 中 | **B** | `["persona","human"]` 两值是 letta 的产品决策；Tzs 需自定义块集（`AME_MEMORY_TYPES`）后借用格式 |
| MemFS git 快照 | `src/backend/local/system-prompt-compilation.ts:81` | 低 | **C** | `git ls-tree`/`git show` 只读 HEAD 的一致性快照思路值得借；Tzs 用 `storage-json`/`storage-sqlite` 时须换 store 查询与本地版本号 |
| 权限引擎 | `src/permissions/checker.ts:90` + `src/permissions/read-only-shell.ts`(41372B) | — | **D** | 体量与 shell 静态分析绑定，搬入即背债 |
| mod 事件体系 | `src/mods/types.ts:196-611` | 低 | **C** | 六对事件 + capability 的思路可借给 Tzs 的插件钩子，但不搬实现 |

### 6.2 mem0（Apache-2.0，Python→TS 需重写）

| 项 | 源码位置 | 复用量 | 分级 | 方案 |
|---|---|---|---|---|
| `VectorStoreBase` 契约 | `vector_stores/base.py:4-94` + `mem0-ts/src/oss/src/vector_stores/base.ts` | 高 | **A** | **TS 版已有**（`update(...): Promise<boolean \| void>` 三态）；直接抄 TS 版即可，无需从 Python 转 |
| history 表 DDL | `memory/storage.py:102-119` | 高 | **A** | 十列 DDL 直接落成 Tzs 的 SQLite schema；`actor_id`/`role`/`is_deleted` 三列是关键（记录谁改的、以什么身份、是否删除） |
| BM25 sigmoid 归一 | `_search_vector_store` 的评分段 | 高 | **A** | 三行数学 + 分档表直接移植进 `ame-memory/src/search.ts` |
| 实体加成 | `ENTITY_BOOST_WEIGHT = 0.5` | 高 | **A** | 常量 + 加法项 |
| 过取策略 | `internal_limit = max(limit * 4, 60)` | 高 | **A** | 与 Tzs 的 `MemorySearchEngine` 融合 |
| 特征门校验 | `configs/vector_stores/qdrant.py:6-37` `check_host_port_or_path` + `validate_extra_fields` | 高 | **A** | 「多个互斥必填组合择一」+「拒未知键」两条校验模式可抄进 Tzs 的配置校验 |
| 八阶段批处理 | `main.py:881-1220` | 低 | **C** | Phase 1 只取 `top_k=10` 且靠 LLM 一次判重，单轮对话成本过高；Tzs 有 `session-projection`，可把 Phase 0/8 交投影层只留 1-6 |
| 四操作协议 | `configs/prompts.py:176` + `:406` | — | **D** | **已是死代码**；且让 LLM 删记忆在生产里不可审计 |
| 27 个 vector store 实现 | `vector_stores/*` | — | **D** | Tzs 用 `storage-sqlite` + FTS5，无向量库需求 |
| FastAPI server | `server/` | — | **D** | Tzs 有 `@tzs/orchestration/api` |

**A/B 对照结论**：mem0 是「无状态 API + 每次全量重建」的批处理范式，letta 是「有状态文件系统 + 模型自编辑」的增量范式。Tzs 已有 `ame-memory` 与 `session-projection`，形状更接近后者 → **抄 letta 的块/提醒/工具三分，mem0 只取存储契约与检索融合公式**。

## 7. 系统集成与架构设计

### 7.1 接口契约

1. **新增 reminder 层**（`TZ/packages/context/ame-memory/src/reminders.ts`）：
   ```ts
   export interface ReminderProvider {
     readonly id: string
     readonly modes: readonly ReminderMode[]
     (context: ReminderContext): Promise<string | undefined>
   }
   export const REMINDER_CATALOG: readonly ReminderProvider[]
   export function assertReminderCoverage(): void   // 模块加载时立即执行
   export function prependReminders(content: string, parts: readonly string[]): string
   ```

2. **BM25 归一接入**（`ame-memory/src/search.ts`）：
   ```ts
   export interface Bm25Normalization {
     readonly midpoint: number
     readonly steepness: number
   }
   export function bm25ParamsForTermCount(termCount: number): Bm25Normalization
   export function normalizeBm25(rawScore: number, params: Bm25Normalization): number
   ```

3. **`VectorStore` 三态语义**（若 Tzs 未来引入向量层）：
   ```ts
   interface VectorStore {
     update(id: string, patch: Patch): Promise<boolean | void>  // true=变更 false=不存在 void=无法判断
   }
   ```

### 7.2 依赖方向

```
ame-memory ──▶ session (SessionEventMap, 只读)
           ──▶ context-forge (候选供给)
           ──▶ system-prompt (PromptSection 注册)
           ──▶ spill-policy (截断预算)
ame-memory/tools ──▶ tools (ToolDefinition)
session-projection ──▶ session (事件源)
```

禁止：`ame-memory` import `session-persistence-*`（记忆不该直接读持久层，应走 projection）。

### 7.3 数据结构

```ts
// 新增（reminders.ts）
type ReminderMode = 'interactive' | 'background' | 'scheduled' | 'subagent'
interface ReminderContext {
  readonly mode: ReminderMode
  readonly turnCount: number
  readonly sessionId: string
  readonly memoryEntries: readonly MemoryEntry[]
}

// 复用（mem0 history DDL）——Tzs SQLite schema
const MEMORY_HISTORY_DDL = `
  CREATE TABLE IF NOT EXISTS memory_history (
    id TEXT PRIMARY KEY, memory_id TEXT NOT NULL, old_memory TEXT, new_memory TEXT,
    event TEXT NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL,
    is_deleted INTEGER NOT NULL DEFAULT 0, actor_id TEXT, role TEXT
  )`
```

### 7.4 调用流程

```
每轮开始：
  buildSharedReminders(context)          // turnCount += 1 先行
    → 遍历 REMINDER_CATALOG，按 mode 过滤
    → 逐个 await provider(context)，空白则跳过
  prependReminders(userContent, parts)   // 拼到 user content 之前

记忆写入：
  EpisodeCandidateExtractor(episode) → Candidate[]
    → createConsolidateEffectHandler → EFFECT 队列（不直接写）
    → 写成功 → 记 EvidenceRefSchema（依据哪条 episode）

检索：
  MemorySearchEngine.search(query)
    → FTS5 trigram（中文 ≥3 字）或 LIKE（否则）
    → [新增] bm25ParamsForTermCount → normalizeBm25
    → [新增] 实体加成（ENTITY_BOOST_WEIGHT = 0.5）
    → 过取 internal_limit = max(limit*4, 60) 后截断到 limit
```

**关键决策**：`turnCount += 1` 必须在遍历 catalog **之前**。letta 的 `buildSharedReminderParts` 第一行就是 `context.state.turnCount += 1;`(552)——这不是随手写的顺序，而是保证所有 provider 看到同一轮的计数。Tzs 若把这个自增放到 provider 内部，会出现「第一个 provider 看到 N，第二个看到 N+1」的隐蔽 bug。

## 8. 实施路线与依赖顺序

| 序 | 切片 | 依赖 | 可独立验收 |
|---|---|---|---|
| 1 | `bm25ParamsForTermCount` + `normalizeBm25` + `ENTITY_BOOST_WEIGHT` | 无 | 单测：五档分档值 + sigmoid 单调性 + 边界（0 词、1 词、超大分数） |
| 2 | `memory_history` DDL + 迁移 | 无（并行） | 单测：建表 + 十列齐全 + `is_deleted` 默认 0 |
| 3 | `reminders.ts` + `assertReminderCoverage` | 无（并行） | 单测：catalog 与 provider 不一致时模块加载即抛 |
| 4 | 接入 `MemorySearchEngine` 融合 | 1 | 集成测试：同一查询在接入前后的排序差异可解释 |
| 5 | `prependReminders` 接入 agent-loop | 3 | 集成测试：reminder 出现在 user content 之前，system prompt 不变 |

## 9. 测试验证与质量要求

**外部参照**：

- mem0：pytest + pytest-mock + pytest-asyncio；`[tool.pytest.ini_options] pythonpath=["."]`；ruff `line-length=120`、lint select `["E4","E7","E9","F"]`、isort `profile=black`。`tests/` 分 `configs`/`embeddings`/`llms`/`memory`/`rerankers`/`utils`/`vector_stores`；`tests/memory/` 12 个文件（`test_main.py` 59948B、`test_notices.py` 60210B、`test_storage.py`、`test_session_scope.py`、`test_safe_deepcopy_config.py` 等）。**mock 策略**（`tests/memory/test_main.py:15-32` 的 `_setup_mocks(mocker)`）同时 patch 四个工厂，不碰真后端：
  ```python
  mocker.patch("mem0.utils.factory.EmbedderFactory.create", ...)
  mocker.patch("mem0.utils.factory.VectorStoreFactory.create", side_effect=[...])
  mocker.patch("mem0.utils.factory.LlmFactory.create", ...)
  mocker.patch("mem0.memory.storage.SQLiteManager", ...)
  ```
  fixture 里另有 `memory.db.get_last_messages = MagicMock(return_value=[])` 把 Phase 0 打桩为空。CI 34 个工作流（`ci.yml`、`ci-gate.yml`、`ts-sdk-ci.yml`、`pr-gate.yml`、`vouch-check-pr.yml`）。
- letta：`src/` 下 **467 个 `*.test.ts`**，与源码同目录（非集中 `tests/`）。`bun run check` 12 项：cycles（madge 基线 0）、boundaries、exported-functions、filename-casing、source-file-size（新文件 ≤1000 行，超限者 pin 在 `scripts/source-file-size-baseline.json` **只可缩**）、module-ownership、test-mock-isolation、test-coverage、skill-frontmatter、bundled-skill-scripts、biome、typescript（`tsc --noEmit`，`noUnusedLocals`/`noUnusedParameters` 全开）。**mock 隔离**是独特约束：Bun 的 `mock.module()` 写 worker 全局模块注册表会泄漏到同 worker 其他测试，因此凡用它的文件必须登记 `scripts/isolated-unit-tests.json`，由 `scripts/run-unit-tests.cjs` 起独立进程跑。CI `.github/workflows/ci.yml`：`classify`（`chore: bump version to*` 且仅改 package.json 则跳重活）→ `check` → `update-chain-smoke` → `unit`（matrix × shard）→ `integration` → 各 provider 原生 job；共 17 工作流。

**Tzs 侧要求**：

1. `assertReminderCoverage` 必须有「故意漏一个 provider」的负面测试——这条守卫的全部价值在于它会崩。
2. BM25 归一的五档分档要用表驱动 + 逐档断言 `midpoint`/`steepness`；`normalizeBm25` 要测单调性与 `[0,1]` 值域。
3. `memory_history` 的 `is_deleted` 语义要有「软删后 `history` 仍可见」的测试。
4. Tzs 的 `AME_OP_TYPES` 与 `EvidenceRefSchema` 的联合约束要有测试：任何写入操作必须带 evidence 引用。
5. **`packages/feedback/*` 与 `packages/telemetry/otel` 的零测试覆盖是既有欠账**（见报告 23），记忆层不重复这个错误——新增代码必须同批带测试。

## 10. 源码版本与后续维护机制

| 项 | 事实 | 维护动作 |
|---|---|---|
| mem0 版本 | `mem0ai` **2.2.1**（`pyproject.toml`） | 搬运的三个数学函数与 DDL 在文件头标注版本；升级时先 diff `_search_vector_store` 与 `storage.py` |
| mem0 成熟度矛盾 | `pyproject.toml` `requires-python = ">=3.10,<4.0"` vs `mem0/AGENTS.md` 要求 `mem0/` 内兼容 3.9 | **不要据此判断 Python 兼容性**；以 pyproject 为准 |
| mem0 图谱能力 | 本版本**无** `graph_memory.py`/`migration.py`/`mem0/graphs/` | 任何按「mem0 有图记忆」设计的方案都会扑空 |
| mem0 抽取协议 | `DEFAULT_UPDATE_MEMORY_PROMPT` 是死代码 | 不要照搬四操作 prompt |
| letta 版本 | `@letta-ai/letta-code` **0.34.72** | 搬运的 `defineTool`/`formatSkillsAsSystemReminder`/`prependReminderPartsToContent` 在文件头标注版本 |
| letta 运行时 | 发布产物需 Node `^22.23.4, ^24.22.1, or ^26.12.1` | Tzs 的 Node 24 基线在范围内；`bun run dev` 跑 TS 源码，Tzs 用 tsx/vitest |
| letta 文件体积纪律 | `source-file-size-baseline.json` 只可缩 | **这条值得 Tzs 借**：新增文件 ≤1000 行，超限者需登记且只能缩小 |
| 两仓 commit | 均解包副本，**无 `.git`** | 以 package.json / pyproject.toml 版本为唯一锚点 |

**升级触发条件**：① mem0 恢复图记忆（会改变第 5 节的映射）；② letta 的 `memfs-v3` 出现（当前判据是 `existsSync(MEMORY.md)`，v3 会破坏该探测）；③ Tzs 引入向量检索（届时 `VectorStore` 三态契约才有落点）。

---

**本次交付的边界**：未读 mem0 的 `_create_procedural_memory`(2007)/`delete_all`(1904)/`chat`(2191) 方法体、`mem0-ts` Phase 7b 的 0.95 阈值细节、letta 的 `local-store.ts` 内部。两仓均无 `.git`，无法与上游 tag 交叉核对；所有 `path:line` 为解包副本实测。Tzs 侧仅读导出面与包体量，未运行 `ame-memory` 的任何测试。**风险**：任务书假设的 mem0 图记忆实现与本版本不符；mem0 的四操作协议是死代码，任何「照搬四操作设计」的方案都会把废弃路径重新引入。
