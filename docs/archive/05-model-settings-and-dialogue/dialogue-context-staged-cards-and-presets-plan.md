# 对话上下文底座、统一规范多阶段角色卡与系统级预设开发计划

2026-12-07 · 本文档为 **DL-235（修订）、DL-236（修订）、DL-238（修订）、DL-239、DL-240** 的唯一权威工程开发计划。已完成的 `DL-238`（台本展现）与 `DL-237`（四态着装）实施及复核记录归档于 [attire-and-dialogue-format-record.md](./attire-and-dialogue-format-record.md)；原单卡 YAML 三槽旧方案已作废删除。

前三阶段的独立验收覆盖千叶诗织、温言、三套推荐预设、世界书及现场和手机的真实 Vertex 对话。[验收范围见第 11 节](#11-rp-组合与桌面独立验收)。

2026-12-09 确认的两项增量工作及文风对照集中在[第 12 节](#12-阶段补判与角色主动行动开发方案)。

---

## 1. 总体目标与三阶段路线

围绕「**极致对话 RP 质量 + 零浪费前缀缓存 + 通用多阶段整卡替换 + 系统级预设能力转正**」四大核心，按依赖关系分为三个顺序落地的独立阶段：

| 阶段 | 核心覆盖决策 | 核心交付物 | 依赖关系与风险隔离 |
| --- | --- | --- | --- |
| **第一阶段：上下文与缓存底座重构** | `DL-239` + `DL-238`（修订）+ `DL-240` 底座项 | 修复 11 项实锤硬缺陷；落地 3 块 4 断点前缀缓存；缓存安全工具合并（23 → 12）；视角/节奏/守则/渠道作用域/宏/CoT 清洗转正；`【当前在身着装】` 优先级声明 | 100% 正交于阶段卡形态，先清零缓存击穿、召回丢失、预算倒挂、账本误覆盖与工具噪音，为阶段二提供干净稳定的评测底座 |
| **第二阶段：统一规范多阶段角色卡** | `DL-235`（修订）+ `DL-236`（修订） | `NowadaysStageCardSet` 规范 IR；四格式导入器（JSON 阶段包 / 结构化 MD 单·批量 / 酒馆 V2·V3 JSON·PNG / 自由 MD 无损兜底 + 可选预览式 AI 整理）；无损浅层 XML 编译器（Block 0 卡核 + Block 1 现场演出层）；通用 `transitions[]` 与 1.B 独立复核器；业务库 V45 开场白与桌面 UI | 直接插装到第一阶段预留的 Block 0 / Block 1 / Layer 4 槽位，零二次返工 |
| **第三阶段：预设深度调优与解码控制** | `DL-240` 进阶项 | 可选采样参数预设（逐协议透传与思考模式避让）；原生推理深度档位（`reasoningEffort`）；受控 Layer 4 临场尾锚槽 + 酒馆导入器升级（`@D0~@D4`、`{{// ...}}`、采样参数、CoT 识别）；5 条独立守则子开关 UI + 接通 `applyTemplateDefaults` + 3 套内置推荐档位 | 依托前两阶段稳态上下文与协议层，独立完成解码级质量调优 |

---

## 2. 第一阶段详细设计：主对话上下文与缓存底座重构（`DL-239` / `DL-238` / `DL-240` 底座）

### 2.1 11 项已证实硬缺陷闭环修复清单

每一项均在真实源码核验确认，第一阶段必须逐条闭环并配回归单测：

| 编号 | 缺陷源码位置 | 精确修复设计 |
| :-: | --- | --- |
| **B-01** | [agent-graph.ts](../../../apps/backend/src/application/conversation/agent-graph.ts#L353-L371) + [protocol-serializers.ts](../../../apps/backend/src/model/protocol-serializers.ts#L22-L33)、[#L352-L358](../../../apps/backend/src/model/protocol-serializers.ts#L352-L358) + [google-gemini.ts](../../../apps/backend/src/model/google-gemini.ts#L561-L572) | **修复 Anthropic Layer 3 整段缓存击穿**：**严禁把证据拍扁为 `turnContext` 文本**（会破坏 `webPrefetch` / `fitWebPrefix` / `recordAcceptedWebReadings` / `memoryReads` 统计）；改为给 `findAgentEvidence()` 返回的临时检索消息打标 `source.ephemeralEvidence = true`，并同步修改 `findTurnContextInsertIndex`（`protocol-serializers.ts:22`）与 `findGeminiTurnContextInsertIndex`（`google-gemini.ts:561`）在遇到首条 `ephemeralEvidence === true` 消息处即停，使 `turnContext` 插在 `H_{N-1}` 与 `ephemeralEvidence` 之间，BP4 严格钉在最后一条已提交历史 `H_{N-1}`。 |
| **B-02** | [conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L459-L501)、[#L670-L678](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L670-L678) + [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L776-L791) | **修复工具续轮第 1 轮清空 `activeRecall`**：将 `previousStep` 初值由 `null` 改为 `""`；仅当 `step.length > 0 && step !== previousStep` 时才触发补充召回并更新 `activeRecall`（当工具调用无 `topic`/`query` 时保留首轮 `activeRecall` 不覆盖）；`memory_recalls` 已具备 `INSERT OR IGNORE` 幂等，`onModelAccepted` 中对同执行跨轮次的 `worldbookSelection` 按 `(executionId, revision, bookId, entryId, status)` 去重记账（保持 `worldbooks.test.ts` 行数契约）。 |
| **B-03** | [window-context-cycle.ts](../../../apps/backend/src/application/conversation/window-context-cycle.ts#L7)、[#L260-L276](../../../apps/backend/src/application/conversation/window-context-cycle.ts#L260-L276)、[#L347-L357](../../../apps/backend/src/application/conversation/window-context-cycle.ts#L347-L357) | **解除 `forceEarlyCompaction` 三重死锁**：当 `forceEarlyCompaction === true` 且 `messages.length <= baseMessages` 时，只要 `messages.length > 6`，将本次目标保留条数动态降为 `targetKeep = Math.max(6, Math.floor(messages.length / 2))`；同时在 `alignKeepStartIndex` 向前回溯时将 `lowerBound` 设为 `Math.max(1, index - targetKeep)`，彻底避免回退到 `keepIndex = 0` 导致 `compaction = null` 静默失效。 |
| **B-04** | [agent-context.ts](../../../apps/backend/src/application/conversation/agent-context.ts#L159-L206)、[#L274-L368](../../../apps/backend/src/application/conversation/agent-context.ts#L274-L368) | **修复预算准入顺序倒挂与估算性能**：将 `optionalGroups` 显式拆分为 `committedHistoryGroups` 与 `ephemeralEvidenceGroups`（防止 B-01 的临时证据抢占保底名额），先倒序锁定最近 `min(4, committedHistoryGroups.length)` 组已提交近史（保底 `H_{N-1}` 及近 2 轮完整问答），随后再按 `worldbook` → `optional`（召回标题与条目打包原子准入）→ `relevant` 检索证据 → 其余较早历史倒序装入；`tokens` 模式下改为**两级估算**（`tokenCountCache` 预计算 `systemBlocks[0..2]` + `tools` 静态成本 + 组级局部 Map 增量相加，仅临近预算上限 256 token 边界与最终 `final` 时走完整序列化复核）；同步修复分层模式丢弃 `requiredFooter` 的缺陷。 |
| **B-05** | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L867-L969) + [dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts#L174-L193) | **修复 `[[nd:scene]]` 示例全量覆盖误删 `goals`/`notes`**：示例中的 `goals` 改为 `upsertGoals`、`notes` 改为 `appendNotes`；规则仅教授增量键（`upsertPresent`/`removePresentNames`、`upsertGoals`/`removeGoalTitles`、`appendNotes`/`removeNotes`、`roleAttire`，底层解析仍向后兼容全量键）；示例移除已由 `computeChangeFlags` 自动计算的 `changeFlags`；`RESERVED_CUSTOM_SCENE_KEYS` 补齐 `"roleAttire"`、`"progression"`、`"stageProposal"`。 |
| **B-06** | [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts#L1074-L1078) | **消除场景账本破第四面墙标签**：`PRESENT_KIND_LABEL.role` 从 `"AI 角色"` 改为 `"角色"`。 |
| **B-07** | [protocol-serializers.ts](../../../apps/backend/src/model/protocol-serializers.ts#L106-L144)、[#L182](../../../apps/backend/src/model/protocol-serializers.ts#L182)、[#L323-L438](../../../apps/backend/src/model/protocol-serializers.ts#L323-L438) | **修复 `toAnthropicMessages` 首尾与相邻同角色隐患**：① 若 `items[0]?.role === "assistant"`，头部补入 `APPLICATION_TRIGGER_INPUT` 用户项；② 若 `items.at(-1)?.role === "assistant"`（如无 `turnContext` 的故事续写/自主续轮），尾部补入 `APPLICATION_TRIGGER_INPUT`（防 Claude 4.6 拒绝 assistant prefill 报 400）；③ 相邻 `assistant+assistant` **仅在**前项无 `tool_use` 且后项无 `thinking`/`redacted_thinking` 时合并，否则中间插 `APPLICATION_TRIGGER_INPUT` 用户项；跨 BP4 合并 `user+user` 时确保 `cache_control` 留在 `H_{N-1}` 末块而非漂移到新末尾；④ `openai-responses` 在 `messages.length === 0`（含非空 `turnContext`）时补入 `APPLICATION_TRIGGER_INPUT` 用户项；⑤ `anthropic-messages` 旧字符模式缺省 `max_tokens` 不硬截死 `1024`。 |
| **B-08** | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L438)、[#L700-L703](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L700-L703) + [agent-context.ts](../../../apps/backend/src/application/conversation/agent-context.ts#L122-L158) | **修复 UTC 时间与本地日期矛盾及跨午夜缓存击穿**：执行起始处冻结本地时间快照（`localDate`、`localDateTimeLabel`，格式 `2026-12-07 周一 20:34`）；Layer 4 改用本地可读时间，`clockMode === "story"` 时省略现实时间；`dialogueClock.today` 复用冻结 `localDate`；Layer 3 日期边界标从**首条带 `sentAt` 的已提交历史消息即标注日期切换点（含当天）**，避免零点翻日时首条历史突变击穿整段 Layer 3 缓存，且边界游标跳过 `ephemeralEvidence`。 |
| **B-09** | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L423-L429) | **修复 `phoneReply` 串入场景预设**：`DialoguePresetItem`（`kind === "prompt"`）新增可选 `channelScope?: "scene" \| "all" \| "phone"`（缺省 `"scene"`）；`phoneReply` 仅加载 `channelScope === "phone" \|\| channelScope === "all"` 的条目，默认彻底隔离面对面舞台/长文预设。 |
| **B-10** | [role-card-dialogue.ts](../../../apps/backend/src/application/role/role-card-dialogue.ts#L29-L46)、[#L164-L187](../../../apps/backend/src/application/role/role-card-dialogue.ts#L164-L187) | **封堵 `definition_payload_json` 泄漏且保 `readCard` 兼容**：`roleCardPayloadForDialogue` 无条件剔除 `stageCardSet` 与 `character_book`（严防未来阶段剧透）；在 `!preserveExamples && !readCard` 常规对话下剔除 `greetings`、`alternate_greetings`、`group_only_greetings`、`system_prompt`、`post_history_instructions`、`creator_notes`、`extensions`（保留 `readCard === true` 展示原卡单测兼容）；`deduplicatePayloadFields` 仅作用于 `corePayloadJson`，去重顶层与 `data.*` 重复字符串字段并剔除 `spec`/`spec_version`/`character_version`。 |
| **B-11** | [agent-graph.ts](../../../apps/backend/src/application/conversation/agent-graph.ts#L485-L559)、[#L605](../../../apps/backend/src/application/conversation/agent-graph.ts#L605)、[#L1807](../../../apps/backend/src/application/conversation/agent-graph.ts#L1807) + 新增 `domain/inline-think-tags.ts` | **流式思考标签原生清洗防草稿污染与 `'literal'` 降级**：新增 `InlineThinkTagParser`（开关默认开启，剥离 `<think>`/`<thinking>`/`<thought>`，断流 `flush()` 丢弃未闭合思考缓冲不外泄）；**必须排在流水线最前**：`InlineThinkTagParser → InlineSceneTagParser → InlineCaptureTagParser → InlinePerformanceTagParser`（防止 `<thinking>` 内起草或引用未闭合 `[[nd:scene]]` 污染账本或吞掉正文），在视觉回退重试循环内重置实例，并同步接入 `cleanContinuationTexts`（`agent-graph.ts:1807`）防多轮续轮重放思考标签。 |

### 2.2 3 块 4 断点前缀缓存布局（严守 Anthropic 4 断点上限）

修改 [agent-context.ts](../../../apps/backend/src/application/conversation/agent-context.ts#L34-L105)、[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L345-L705) 与 [protocol-serializers.ts](../../../apps/backend/src/model/protocol-serializers.ts#L146-L185)：

1. **撤除 `tools[last]` 独立缓存断点**：[protocol-serializers.ts#L165-L167](../../../apps/backend/src/model/protocol-serializers.ts#L165-L167) 不再单独挂 `cache_control`，让 `tools` 与 `systemBlocks[0]` 合并共享 **BP1**（既确保总断点数 `<= 4`，也防止工具精简后单块低于 Anthropic 最小缓存阈值）。
2. **`AgentSystemPrompt` 扩展为 3 个稳定系统块 + 1 个动态层**：
   - **`stablePrefix` → `systemBlocks[0]`（`coreStable`，BP1）**：角色身份头 + 角色卡渠道中立核（第二阶段为 `<role_card>` 核心 4 块；旧卡走清洗后的 `coreText`）+ 精简去重后的核心事实/防替用户发言/工具原则 + Skills 列表（**移除** 351 字重复的 `可用工具：...` 清单，**仅在绑定 MCP 时**注入 MCP 规则）。
   - **`sessionStable` → `systemBlocks[1]`（BP2，按渠道×模式×预设版本分流）**：
     - 面对面 `scene`：角色卡现场演出层（第二阶段 `<scene_style>` + `<scene_examples>`）+ 静态预设 `promptItems`（`channelScope !== "phone"`）+ 视角/内心/节奏统一后的客观白描与模式指令 + 启用的防穿帮守则（正向措辞）+ 静态 `[[nd:scene]]` 增量规范与示例（含合并后的 `roleAttire` 规则）+ 静态 `[[nd:outfit/sprite/voice]]` 合并语法与引擎适配语音指引 + `tag_capture` 静态说明；
     - 手机 `phone`：纯口语短消息规范 + `channelScope` 匹配的手机预设 + 简短口吻称呼边界（零 `*...*` 舞台示例与场景规范）；
     - 自主 `autonomy` / 互聊 `exchange`：自主活动或角色互聊静态行为准则。
   - **`cycleStable` → `systemBlocks[2]`（BP3，无滚动摘要时省略不占位）**：仅承载 `rollingSummary`（每 20 条消息与 Layer 3 `history_left_sequence` 同步刷新，绝不连带击穿 Block 1 静态预设与格式规则）。
   - **`Layer 3`（BP4）**：纯已提交公开历史消息（不含动态 `evidence`）。
   - **`turnRequired` + `worldbook` + `optional` → `Layer 4`（`turnContext`，无 BP）**：仅保留每轮真动态内容：
     - 非空角色状态（`state` 过滤 `outfitId`/`outfitReviewedOn` 后为空 `{}` 时**整行省略**）；
     - 本地可读时间（`clockMode === "story"` 时省略现实时间）；
     - 最新一份场景账本快照（`formatSceneStateForPrompt`）；
     - `【当前在身着装】`（附 1 句优先级声明：*「当前在身着装与场景环境以本栏实时信息为准，优先于角色卡中的通用衣物/环境泛指写法」*）+ `【原套装部件备查】` + `hairAndBodyDelta`；
     - 当前服饰可用差分表（名称在当前服饰内唯一时仅列名称如 `微笑、害羞、困惑`，仅重名时附 `（id=...）`）；
     - 仅在 `pendingMessages.length > 1` 时注入多消息合并提示；条件项（`selfCorrection`、`storyContinue`、`continuation`、`taskBrief`、`autonomy` 意图与反思、`segmentHalt`、第二阶段可达 `transitions[]`）；
     - `worldbook`、`autoRecall`（0 命中时**省略 35 字占位句**）与移动至此的 `findAgentEvidence` 证据块；
     - **~50 token 极短尾锚提醒**：例如 `scene` 模式下 `输出提醒：保持客观白描（“台词”/*动作*/，心理留 subtext）；[如启演出：台词前按需标 [[nd:sprite=...;voice=...]]；][如启账本：末行附 [[nd:scene]]{仅变化字段}[[/nd:scene]]。]`，防止 60 轮长对话后遵循率漂移。

### 2.3 缓存安全工具面精简（23 → 12，零中段缓存抖动）

修改 [agent-tools.ts](../../../apps/backend/src/application/conversation/agent-tools.ts)、[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)、[agent-context.ts](../../../apps/backend/src/application/conversation/agent-context.ts)、[agent-graph.ts](../../../apps/backend/src/application/conversation/agent-graph.ts) 与 [feed-actions.ts](../../../apps/backend/src/storage/conversation/feed-actions.ts)：

1. **红线原则**：绝不在同一窗口运行中按轮动态增删 `tools`（`tools` 位于 Anthropic / OpenAI / Gemini KV 前缀最顶端，动态改写会击穿 100% 缓存）。
2. **4 组碎片化工具静态合并（23 → 12，预计工具 Schema Token 降约 60%，从 ~4,300 降至 ~1,500–1,700）**：

| 合并后工具名 | 合并前旧工具 | `action` 枚举与关键参数 | 关联源码同步点（复核补全全量调用点） |
| --- | --- | --- | --- |
| **`memory_query`** | `memory_search`、`memory_event`、`memory_evidence`、`memory_summary`、`memory_summary_evidence`、`memory_diary`（6 合 1） | `action: "search" \| "event" \| "evidence" \| "summary" \| "summary_evidence" \| "diary"`；**结果体统一显式内嵌 `action`**（避免 `search` 与 `summary_evidence` 因均含 `items[]` 混淆） | `isMemoryDetailCall(call)`（替换 `memoryDetailTools`，按 `action !== "search"` 判断）、`recallStepTopic`（跳过 `memory_query`）、`memory-read-projection.ts:9-10` 与 `agent-context.ts:397-415`（严格按 `name === "memory_search" \|\| (name === "memory_query" && action === "search")` 分流）、`agent-tools.ts:120`（角色互聊分支改为 `memory_query` 并限 `search`/`event`/`evidence`）、`autonomy-reflection.ts:847`（原 `diary_read` 改 `memory_query(action="diary")`）、`conversation-prompt-builder.ts:671` |
| **`memory_write`** | `memory_correct_event`、`memory_correct_summary`、`diary_write`（3 合 1） | `action: "correct_event" \| "correct_summary" \| "diary"`；**结果体统一内嵌 `action`** | `autonomy-reflection.ts:847`（原 `diary_write` 改 `memory_write(action="diary")`）、`feed-actions.ts:41-47,317-336,756-797`（SQL 白名单保留旧名并增 `"memory_write"`，按 `adapted.action` 分流 `"diary"` vs `"memory"` 动态类别） |
| **`task_control`** | `task_progress`、`task_pause`、`task_continue`、`task_finish`（4 合 1） | `action: "progress" \| "pause" \| "continue" \| "finish"` + `note?`/`reason?`/`status?`/`endReason?` | **`conversation-store.ts:1448-1456`（`savedTaskFinish` SQL 同步兼容 `task_finish` 与 `task_control` 且 `adaptedResult.kind='finish'`）**、`agent-graph.ts:966-990,2059-2101`（`taskActionFromArgs` 兼容新旧名）、`recallStepTopic`（`action === "progress"` 读 `note`）、`conversation-prompt-builder.ts:577,592,846-847` |
| **`attachment_inspect`** | `attachment_search`、`attachment_read`（2 合 1） | `action: "search" \| "read"` + 原参数 | `conversation-prompt-builder.ts:381-383`、`feed-actions.ts`（只读静默） |

   - **历史回执与测试迁移**：数据库已落盘的旧 `tool_calls` 名称原样可读；`feed-actions.ts`、`conversation-store.ts`、`agent-graph.ts`、`agent-context.ts` 与 `memory-read-projection.ts` 同时兼容新旧工具名；同步迁移仓库内约 43 份后端测试/验收用例及 1 份桌面集成测试（[feed-integration.test.ts](../../../apps/desktop/tests/integration/feed-integration.test.ts#L145-L155)），并保留旧工具回执兼容专项单测。
3. **角色静态配置级冷门控（受 `DL-148` 停机保护，活跃期 100% 不变）**：
   - 将冷门控判断置于 `agent-tools.ts` 解析完 `adminSeat`、`resources` 与 `extensions` 之后：仅当 `!adminSeat && !hasMcpBinding` 时冷态省略 `web_reading`（511 字，且同步守卫 `agent-context.ts:596` 历史提示）；
   - **`deliver_file` 保持随 `input.attachments` 常驻**（仅 341 字 / ~140 tokens，可继续服务用户工作区手工放入文件、扩展生成文件及 `conversation-attachments.test.ts:694` 用例，零冲突）；
   - 正常直聊非管理员角色无 MCP/Skill 时固定为 11 个核心工具（绑定 MCP 时 +1 为 12 个；有 Skill 时仍按需挂 `skill_read`/`skill_run`；自主窗口 `allowAutonomyShare` 时 +1 为 `autonomy_share`）。
4. **消除 `state_update` 与内联换装双通道冲突**：
   - 精简 `state_update` 工具描述，移除「提供 `outfitId` 时校验衣柜并写入穿搭日期」的引导文案（后端执行分支仍保留对 `outfitId` 的兼容校验供自主活动使用），明确直接对话换装走 `[[nd:outfit=...]]`、局部穿脱走 `[[nd:scene]].roleAttire`。

### 2.4 第一阶段同步转正的系统级预设能力（`DL-240` 底座项）

修改 [dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts)、[role-dialogue-preset-store.ts](../../../apps/backend/src/storage/role/role-dialogue-preset-store.ts) 与 [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)：

1. **新增结构化预设控制字段（均带向后兼容默认值，旧 V40 JSON 零迁移无缝解析）**：
   - `narrationPov`: `"auto" | "first_person" | "third_person"`（默认 `"auto"`：外部可见客观白描，人称跟随角色卡设定与示例）；
   - `interiority`: `"subtext_only" | "allow_inline"`（默认 `"subtext_only"`：不公开展开内心独白，潜台词记入 `present[].subtext`）；
   - `replyPacing`: `"auto" | "concise" | "balanced" | "rich"`（默认 `"auto"`：有角色卡 `<scene_style>` 时跟卡，否则聊天简练、故事展开）；
   - `stripThinkingTags`: `boolean`（默认 `true`，驱动 `InlineThinkTagParser`）；
   - `guardrailRules`: 可选 5 项子开关对象 `{ spatialContinuity, antiOmniscience, antiRepetition, emotionalDrive, attireAndStageBoundary }`（缺省全为 `true`，受总开关 `guardrailsEnabled` 统管；当 `guardrailsEnabled === false` 时彻底静默，**删除**旧版非场景模式下强行注入的硬编码防复读句 [#L469-L473](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L469-L473)）；
   - 重写第 3 条防复读/去说教守则为正向表达（不出现「AI」「客服腔」等负面激活词）：*「3. 鲜活表达与口吻保持：每轮选用新的细节与措辞承接当下语境，不重复近几轮已用过的感官描写、招牌动作或话尾；保持角色自身的性格棱角与真实反应，直接回应眼前情境，不做说教或圆场总结。」*
   - 新增第 5 条守则：*「5. 着装暴露与阶段边界连续性：严格延续当前在身着装、掀开位移或裸露状态，未经明确穿回整理不得自行恢复整齐衣着；严格贴合当前阶段定位与权限边界回应。」*
2. **统一宏与注释解析器（新增 `domain/prompt-macros.ts`）**：
   - 统一解析 `{{char}}`（当前 `role.displayName`）、`{{user}}`（用户可选称呼，缺省 `"你"`；示例说话人标签区映射为 `"用户"`）、剥离 `{{// ...}}` 注释、支持 `{{date}}`/`{{time}}`/`{{weekday}}`（基于冻结本地时钟），替代 [dialogue-preset.ts#L1050-L1054](../../../apps/backend/src/domain/dialogue-preset.ts#L1050-L1054) 硬编码 `"用户"` 的旧实现。
3. **语音情绪指引去冲突与隐商品名**：
   - [segment-annotation-service.ts#L484-L490](../../../apps/backend/src/application/conversation/segment-annotation-service.ts#L484-L490) 与 [conversation-prompt-builder.ts#L646-L656](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L646-L656) 统一为单段清晰语法：IndexTTS 给出 2～6 字情绪示例（如 `[[nd:sprite=微笑;voice=俏皮]]`），默认自然语言引擎给出 4～16 字语气神态示例（如 `[[nd:sprite=微笑;voice=轻快含笑打趣]]`），并去掉提示词中暴露的 `CosyVoice3`/`IndexTTS` 引擎商品名；同时提醒勿在 `voice=` 中使用半角分号 `;`。

---

## 3. 第二阶段详细设计：统一规范多阶段角色卡、四格式导入、浅层 XML 编译与通用 1.B 复核（`DL-235` + `DL-236`）

### 3.1 统一规范数据模型（`domain/stage-card.ts`）

存储在 `roles.definition_payload_json.stageCardSet`（严格在 `roleCardPayloadForDialogue` 中屏蔽，绝不泄漏到 `corePayloadJson`）：

```ts
export interface StageTransitionRule {
  toStageId: string;
  /** 进入该阶段必须已经发生的明确剧情/世界/关系事实 */
  trigger: string;
  /** 易混淆但不得触发切换的排除情形（可选） */
  exclude?: string;
}

export interface StageExampleItem {
  title?: string;
  category?: string;
  user: string;
  assistant: string;
}

export interface StageCardItem {
  stageId: string;            // 如 "stage_1" / "ch1_siege"
  order: number;              // 显示与默认线性顺序
  title: string;              // 如 "阶段一：相识期" / "战局二：围城期"
  pov?: "auto" | "first_person" | "third_person";
  /** 渠道中立核（进 Block 0 coreStable） */
  profile: string;            // 身份 / 世界与战局定位 / 当前阶段基调
  appearance?: string;        // 纯体貌与感官锚点（冒险/场景卡可空）
  behavior?: string;          // IF-THEN 决策树、状态机、场景推进与收束规则
  boundary?: string;          // 阶段权限边界、主动抓手、防 OOC 护栏
  extraSections?: Array<{ title: string; content: string }>; // 未识别章节无损兜底
  /** 现场演出层（仅 scene 渠道进 Block 1 sessionStable） */
  style?: string;             // 旁白轨、台词轨、称呼规则
  phoneVoiceHint?: string;    // 可选：手机渠道提取的纯口吻/称呼短提示（不含动作）
  examples: StageExampleItem[];
  /** 标准流转表（进 Layer 4 可达简目 + 1.B 复核器，绝不重复塞入 Block 0） */
  transitions: StageTransitionRule[];
  terminalNote?: string;      // 终局阶段说明（仅展示，不生成出边）
  authorNotes?: string;       // 作者自标注的不进上下文注释（系统绝不自动删正文挪入此处）
}

export interface StageCardGreeting {
  id: string;
  title: string;
  content: string;
  stageId?: string;           // 选该开场白时的初始激活阶段（缺省取 defaultStageId）
}

export interface NowadaysStageCardSet {
  spec: "nowadays.stage-card-bundle/v1";
  name: string;
  englishName?: string;
  bio?: string;
  defaultStageId: string;
  defaultPov?: "auto" | "first_person" | "third_person";
  stages: StageCardItem[];    // 1..20 个阶段，总正文上限 400_000 字符
  greetings: StageCardGreeting[];
}
```

- **不删改原意铁律**：上述任意槽位均 100% 保留作者语义内容；绝不做任何内容过滤、柔和化、正则改写或敏感词删减。

### 3.2 四格式导入适配器（`application/role/role-card-importer.ts`）

统一预览接口 `POST /v1/role-cards/parse`（支持 `multipart/form-data` 上传多文件 `.md`/`.txt`/`.json`/`.png` 或 24 MiB JSON 请求体，只读无副作用，返回规范化 `stageCardSet` 预览、流转图、开场白列表、世界书预览、PNG 卡面预览与告警明细）：

1. **Nowadays 标准 JSON 阶段包（一等规范格式）**：
   - 识别 `spec: "nowadays.stage-card-bundle/v1"`，严格 Zod 校验：`defaultStageId` 与全部 `transitions[].toStageId` 必须指向存在的 `stageId`、禁止自环与重名 `stageId`、可选自带 `worldbooks`（经 `parseImportedWorldbook` 校验）与 `greetings`；
   - 对每个阶段的 `appearance` 执行非阻断式服饰词提醒（`warnings`，仅提示不改字、不拦截）。
2. **结构化 Markdown 阶段文件（一等规范格式，支持单文件 / 多选批量导入）**：
   - **排序**：按 `frontmatter.order` → H1 中文/阿拉伯阶段序号（显式映射 `一..二十`，规避 Unicode `三 < 二` 排序错位）→ 文件名序号 → `Intl.Collator(undefined, { numeric: true })`；
   - **单文件多阶段兼容**：若单个 `.md` 在代码围栏外包含多个 `# ... 阶段N` H1 块，自动拆分为多个阶段；
   - **稳健解析（已对照 9 份真实样本验证）**：
     - 剥离 BOM 与统一外层大纲缩进壳；忽略代码围栏内标题；
     - 标准化 H2 标题（去序号与括号后缀）后按**语义关键词群**路由：`profile`（参数/锚点/身份/设定）+ 从中识别 `外貌参数`/`感官调用规则` 归 `appearance`、`behavior`（决策树/IF-THEN/节奏/收束/自适应/模块/战斗/规则）、`style`+`boundary`（输出格式/双轨约束 + 拆出 `门控`/`权限`/`抓手`/`护栏` 子块）、`examples`（对话示例，保留 `###` 分类标题，按公共最小缩进剥离 `- **[标题]**` 与 `<START>` 壳并容忍 4 空格笔误）、`greetings`（`## 开场白`）；
     - **任何未识别 H2 原样落入 `extraSections[]`，保证零内容丢失**；
     - 自动提取 `【阶段升级触发器】`/`【阶段转换】` 作为默认线性流转 `stage[i] -> stage[i+1]` 的 `trigger`（完整保留 `①...②...` 并列条件）；若命中终局表述（`已达最高阶段` / `已达最终常驻阶段`）或处于末阶段且无显式目标，记为 `terminalNote` 不生成出边；
     - 若文件带 YAML frontmatter（`stageId`/`order`/`title`/`pov`/`transitions`），以 frontmatter 确定性字段为最高优先。
3. **酒馆 V2 / V3 `.json` & `.png` 兼容**：
   - PNG 校验 8 字节魔数与 Chunk 长度边界，优先 `ccv3` 次选 `chara`；`zTXt` 与压缩 `iTXt` 使用 Node 24 原生 `zlib.inflateSync(buf, { maxOutputLength: 16 * 1024 * 1024 })` 防解压炸弹（上传上限 32 MiB，与 `appearance-service.ts` 一致）；
   - V2 根级与 `data.*` 字段去重；映射为单阶段 `stageCardSet`（`description`/`personality`/`scenario` → `profile`，`mes_example` → `examples`）；`[first_mes, ...alternate_greetings]` → `greetings[]`；
   - `character_book` 经 [worldbook.ts#L379](../../../apps/backend/src/domain/worldbook.ts#L379) `parseImportedWorldbook()` 生成预览并支持勾选直落 `role_worldbooks`（从 `definition_payload_json` 剥离，避免 `worldbook-store.ts` 降级读旧回退）；`.png` 支持勾选经 `AppearanceService` 存为初始默认服饰主页立绘。
4. **普通自由 `.md` / `.txt` 无损兜底 + 可选预览式 AI 整理**：
   - 默认纯代码无损兜底：不强猜非标章节，整篇正文原样落入单阶段 `profile`（仅在存在显式 `## 对话示例` / `## 开场白` 标题时提取）；
   - 提供可选「**AI 辅助结构化整理**」接口（`POST /v1/role-cards/assist-normalize`）：请求体显式要求 `{ rawText, fileName?, resourceId, modelName, roleId? }`（前端新建角色时默认选首个已启用对话模型服务，编辑已有角色时默认选当前角色对话模型），以 `roleId ?? "__role_card_import__"` 复用 `ResourceService.claimModelCall` 并在请求断开或 `app.close()` 时中止；严格提示模型「只做槽位归类与流转条件抽取，严禁删减、柔和化或改写作者原文」，返回前后对比预览供用户人工核对修改后再确认保存。

### 3.3 无损浅层 XML 编译器（`application/role/role-card-compiler.ts`）

1. **纯机械无损去壳**：
   - 仅去除 Markdown 排版符号（`#` 标题号、`**` 粗体符号、列表前导 `- ` 与冗余缩进、小标题斜体星号 `*五官与眼神*` 以消除与正文 `*动作*` 符号碰撞），经 `domain/prompt-macros.ts` 完成全卡 `{{char}}`/`{{user}}` 替换；**保留全部作者文字、敏感/亲密描写、规则条款与制卡说明，一字不删**。
   - 若作者原文偶然包含与系统包装标签同名的闭标签（如 `</role_card>`），做安全转义。
2. **渠道分流输出**：
   - **Block 0 卡核（`coreXml`，全渠道共享命中 BP1）**：
     ```xml
     <role_card name="千叶诗织" stage="阶段一：相识期">
     <persona>...</persona>
     <appearance>...</appearance>
     <behavior>...</behavior>
     <stage_bounds>...</stage_bounds>
     <extra title="...">...</extra>
     </role_card>
     ```
   - **Block 1 现场演出层（`sceneXml`，仅 `scene` 渠道进入 BP2）**：
     ```xml
     <scene_style>...</scene_style>
     <scene_examples note="以下仅示范当前阶段的口吻与动作台词节奏，不是已发生的真实经历">
     <example title="喧闹抽离 · 看破不说破" category="日常对话">
     用户：...
     千叶诗织：...
     </example>
     </scene_examples>
     ```
     - 每次现场回复都按 `activeStage.examples` 的原顺序写入全部示例。`category` 保留作者分类，同一阶段内的日常和亲密等示例同时可见。
     - **防回声铁律**：`<example>` 内部绝不用 XML 标签包裹台词，保持纯 `用户：...` / `${roleName}：...` 文本行，并在 Block 1 附一句「正文直接输出台词与动作，不要用 XML 标签包裹回复」，避免触发 `replyFormat.ts:9` `'literal'` 降级。
   - **手机渠道轻量片段**：仅注入可选 `phoneVoiceHint`（或称呼/口吻短边界），绝不注入 `<scene_examples>`。
3. **兼容传统旧角色、自主活动与 `adminSeat`（`夏澄`）**：
   - 无 `stageCardSet` 的既有角色继续走 `splitRoleCardForDialogue()` 原路径，零破坏；
   - **安全阶段解析与热回退（`resolveActiveStage(stageCardSet, progression)`）**：若窗口 `progression.currentStageId` 缺省或指向已被删除/改名的旧 `stageId`，运行期安全回退至 `stageCardSet.defaultStageId`（绝不抛错）；重导入或编辑阶段卡时同步把窗口内已失效的 `currentStageId` 复位至新 `defaultStageId`；
   - **自主活动与角色互聊同步激活阶段**：当 `autonomy !== null`（此时执行器在 `nowadays-autonomy` 窗口、`sceneStateRecord === null`），从该角色的默认主直接对话窗口（`storage.business.getDefaultWindow(roleId)`）读取 `progression.currentStageId` 并传入 `buildSystemPrompt`，保证自主反思、写日记与角色互聊使用当前真实阶段卡核（Block 0）而非退回 Stage 1；
   - `adminSeat`（`isBuiltin === true`）保持现有平台管理者架构不变，服务端拒绝向内置管理员写入 `stageCardSet` 或调用 `POST /v1/roles/:roleId/import-card`。

### 3.4 通用多阶段运行时与 1.B 独立复核（`StageProgressionVerifier`）

1. **状态持久化与 9 处显式枚举同步（[scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) + [scene-ledger-store.ts](../../../apps/backend/src/storage/conversation/scene-ledger-store.ts) + [scene-state.ts](../../../apps/desktop/renderer/src/conversation/scene-state.ts)）**：
   - `WindowSceneState` 增加可选字段：
     ```ts
     progression?: {
       currentStageId: string;
       stageLocked?: boolean;
       lastTransitionMessageId?: string | null;
     };
     ```
   - **9 处必须同步接入**：① `windowSceneStateSchema`；② `mergeSceneLedgerPatch`（无条件继承 `previous.progression`，严禁由模型 patch 直接覆写）；③ `rollbackToLatestActiveMessage`（有前序快照则自动回退至该轮 `progression.currentStageId`，无前序快照回退角色 `defaultStageId`，同时保留用户 `stageLocked`）；④ `resetWindowState`（将 `progression.currentStageId` 复位至 `defaultStageId` 并按 `preserveUserLocked` 保留 `stageLocked`）；⑤ `extractChangedSectionKeys` / `nonEmptySectionKeys`（记作 `"builtin:progression"`）并在 `conversation-execution-runner.ts:928` 为多阶段角色将 `"builtin:progression"` 加入 `enabledSectionKeys`（防止每轮被误标为 `staleKeys`）；⑥ `isSceneLedgerEmpty` **明确忽略 `progression`**（保证空账本视觉判据准确）；⑦ `filterSceneStateForSceneImage`（排除 `progression`，避免视觉污染）；⑧ 前端 `scene-state.ts`（`cloneWindowSceneState` 与 `normalizeWindowSceneStateForSave`）完整保留 `progression`；⑨ 后端 `SceneLedgerStore.saveWindowState`（经 `PUT .../scene-state` 手动编辑保存时默认继承 `prevState.progression`，仅允许经 `PUT .../stage`、`resetWindowState`、`rollbackToLatestActiveMessage` 与 `applyStageProgression` 写阶段）。
   - **脱离 `chat` 模式视觉场景开关限制（3 处门禁同步放宽）**：只要角色配置了多阶段 `stageCardSet`（`stages.length > 1`），即使处于 `dialogueMode === "chat"` 且 7 组视觉场景分组全关：
     1. `conversation-execution-runner.ts:727`：条件放宽为 `hasAnyWritableSceneOutput || hasMultiStageCard`，确保挂载 `InlineSceneTagParser` 不泄漏 `[[nd:scene]]{"stageProposal":...}[[/nd:scene]]`；
     2. `conversation-execution-runner.ts:910`：早退条件增加 `&& !hasMultiStageCard`，确保每轮写入 `message_scene_snapshots` 支撑 `DL-204` 回退与复核快照同写；
     3. `conversation-prompt-builder.ts:456-535`：当 `!writableSceneOutput && hasReachableStageTransitions` 时，独立输出极简阶段专用 `[[nd:scene]]{"stageProposal":{"to":"...","evidence":"..."}}[[/nd:scene]]` 语法（注明无触发省略整个标签、不得输出视觉字段）。
2. **Layer 4 可达流转与主模型提名**：
   - 当面对面 `sceneReply`（`phoneReply` 首版不触发阶段提名，留待下一次现场对话统一收敛）未锁定且当前阶段存在 `transitions.length > 0` 时，Layer 4 注入简目（绝不泄露下游正文）：
     ```text
     【当前阶段与可达转换（仅作判定参考，正文不得提及阶段名或编号）】
     当前阶段：{stage.stageId}（{stage.title}）
     可达转换：
     - 目标 {t.toStageId}（{toTitle}）：触发条件={t.trigger}[；排除={t.exclude}]
     仅当已发生明确满足触发条件的剧情事实时，在 [[nd:scene]] 中附带 stageProposal；否则省略。
     ```
   - `sceneLedgerPatchSchema` 新增可选单对象 `stageProposal: { to: string, evidence: string, confidence?: "high" | "medium" }`；在 `mergeSceneLedgerPatch` 中不落库，提取后经确定性前置门控（检查未锁定、目标在 `currentStage.transitions` 中且 `to !== currentStageId`）再交后台复核。
3. **通用 `StageProgressionVerifier`（适配关系 / 冒险 / 战争 / 场景）**：
   - 新增 `apps/backend/src/application/conversation/stage-progression-verifier.ts`，统一走 `ResourceService.claimModelCall` + `hasExternalWork(roleId)` 排空 + `startModelCall({ executionId: null, taskId: null, purpose: "user_chat", callKind: "other" })`（归入 `DL-183` `dialogue` 统计，`maxOutputTokens = 512`），并将 [conversation-store.ts#L3040](../../../apps/backend/src/storage/conversation/conversation-store.ts#L3040) 的 `failOrphanedModelCalls` 放宽至 `purpose IN ('autonomous', 'user_chat')` 防止崩溃残留孤儿调用。
   - **通用复核材料组装**：
     1. 冻结的当前阶段核心信息 + 候选流转 `{ from, to, trigger, exclude }` + `stageProposal.evidence` + 启用预设中的相关约束摘要；
     2. 同窗截至提名消息的**近 6 个完整对话轮**（新增按 `execution_id` / `processed_by_execution_id` 限界归组读取，排除软删与未互动开场白），若提名引用早先事件则从近 30 轮按关键词补取相关原文；
     3. **全维度账本状态与变化**：完整 `formatSceneStateForPrompt()` 快照（涵盖 `timeAndScene`、`present`、`characterProfiles`、`goals`、`relationshipAndTone`、`notes`、`custom`）+ 近 2～3 轮场景 diff（`changeFlags`、目标完成、地点/战局变化、自定义字段变化、关系与潜台词转折）。
   - **通用三要素判据**：① `factOccurred`（触发事实确已发生，非假设/玩笑/计划）；② `scopeAligned`（客观账本事实或人物知情/心理与条件一致）；③ `notExcluded`（未命中 `exclude`）。返回 `{ approved: boolean, reason: string }`。
   - **六点生命周期排空与防竞态保险**：
     1. **8s 有界等待**：在 `conversation-execution-runner.ts:298` 读取 `sceneStateRecord` 前，将窗口在途 `promise` 与 `AbortSignal.any([running.controller.signal, AbortSignal.timeout(8_000)])` 竞速等待，连发打断/停机/退出立即中止等待；
     2. **末轮删改/重置/手切取消**：在 `conversation-service.ts:1459`（`cleanupBeforeTurnMutation`）、`resetWindowSceneState` 与 `PUT .../stage` 立即调用 `cancelStageVerification(roleId, windowId)`；
     3. **停机与删除前置中止（防 15s `ROLE_BUSY`）**：在 `bootstrap/app.ts:558`（`stopExchanges`）、`bootstrap/app.ts:644`（**紧邻 `cancelQueuedAnnotations`、位于 `waitForRoleInflightIdle` 之前！**）、`conversation.disposeRole`（`:1263`）与 `conversation.close`（`:1606`）中止并排空在途复核；
     4. **空闲态联动**：`conversation-scheduler.ts`（`isRunning`/`isIdle`/`isQuiescent`）纳入在途复核，复核 `finally` 释放 `claimModelCall` 后调用 `scheduler.notifyExternalIdle(roleId)`；
     5. **专用快照同写不丢 `previousAttire`**：新增 `SceneLedgerStore.applyStageProgression(...)`，在同事务校验 `(lastMessageId, progression, stageLocked)`（仅当阶段被手改或锁定时丢弃，无关 `notes` 编辑不误弃；窗口已前进则基于新轮重判）后，通过 `json_set(snapshot_json, '$.progression', json(?))` 更新 `message_scene_snapshots`（**严禁经 `decodeState` 重写整条 JSON 导致 `DL-237` 的 `previousAttire` 丢失**）；
     6. **异步 SSE 实时刷新**：借 `anchorMessageId` 对应的 `execution_id` 写入 `scene_state_updated` 事件，并修复桌面端 [session-events.ts#L254-L257](../../../apps/desktop/renderer/src/conversation/session-events.ts#L254-L257) 的 `case 'scene_state_updated'` 补调 `ctx.emit({ reason: 'ready' })`，确保异步阶段跃迁即时刷新 React 与 `SceneStateModal`。

### 3.5 开场白落窗、数据库 V45、迁移包与桌面端 UI

1. **业务库升至 `V45`（5 处全齐，缺一不可）**：
   - ① [schema-business-base.ts](../../../apps/backend/src/storage/core/schema-business-base.ts#L25)：`BUSINESS_SCHEMA_VERSION = 45`；
   - ② [schema-business-migrations-v2.ts](../../../apps/backend/src/storage/core/schema-business-migrations-v2.ts#L749)：新增 `BUSINESS_V45_SQL` 并拼入新建库 SQL 链；
   - ③ `schema-business-migrations-v2.ts` 迁移表新增 `44: (db) => addColumnIfMissing(db, "messages", "is_opening", "INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1))")`；
   - ④ [schema-business-verify.ts](../../../apps/backend/src/storage/core/schema-business-verify.ts#L23-L29)：`BUSINESS_COLUMNS.messages` 增补 `"is_opening"`；
   - ⑤ [role-transfer-data.ts](../../../apps/backend/src/application/transfer/role-transfer-data.ts#L14)、[#L85](../../../apps/backend/src/application/transfer/role-transfer-data.ts#L85)：`PROJECTION.messages` 追加 `is_opening`，`TRANSFER_COLUMN_DEFAULTS.messages` 登记 `is_opening: 0`（旧 V44 迁移包导入兼容且无开场白角色时间线指纹 100% 不变）。
2. **开场白种子执行、切换与非互动隔离（修正外键与反思串扰坑）**：
   - 写入开场白时，同事务创建已完成种子执行（`trigger_type = 'recovery'`，不重建 `executions` 表，经源码核验对 `conversation-recovery.ts`、`latest-turn-capability.ts`、`feed-actions.ts` 与 `conversation-store.ts` 零副作用），写入 `messages`（`is_opening = 1`）、`message_segments` 与 `message_scene_snapshots`（含开场白 `stageId`）；
   - **开场白永不写入 `evidence_records`**（卡片预设背景已自然体现在后续对话里，避免未互动或切换开场白污染记忆证据）；
   - **过滤未互动开场白**：[autonomy-reflection.ts#L275](../../../apps/backend/src/application/conversation/autonomy-reflection.ts#L275) 过滤 `AND m.is_opening = 0`（防止导入角色未聊天就误触发晚间日记回顾），[#L793](../../../apps/backend/src/application/conversation/autonomy-reflection.ts#L793) 与 [role-exchanges.ts#L110](../../../apps/backend/src/application/conversation/role-exchanges.ts#L110) 过滤未互动或软删的开场白；
   - **切换开场白（避开 `scene_image_tasks` 外键报错）**：`PUT /v1/roles/:roleId/windows/:windowId/opening-greeting` 先严格锁定校验——窗口内若存在任意 `sender = 'user'` 消息（含墓碑）、任意 `is_opening = 0` 助手消息（含墓碑）、任意 `story_continue_intents` 或 `running`/`paused` 执行，均返回 `409 OPENING_LOCKED_AFTER_USER_MESSAGE`；否则先 `sceneImages.cancelForMessage` 取消旧开场白关联过场图、**软删除旧开场消息（`deleted_at = now`）并插入一条新开场消息（新 `message_id`、`sequence + 1`、`is_opening = 1`、新种子执行、新 `message_segments` 与 `message_scene_snapshots`）**，发送既有白名单 SSE（旧 `turn_mutated(delete)` + 新 `message_completed` + `scene_state_updated`）并直接由 HTTP 返回最新消息与阶段状态——彻底规避 `scene_image_tasks` 指向 `message_segments` 的 `SQLITE_CONSTRAINT_FOREIGNKEY` 崩溃，且支持删掉开场白后重新挑选恢复。
3. **HTTP 接口、请求体上限与停机守卫**：
   - `POST /v1/role-cards/parse`（无状态解析预览，multipart / 24 MiB JSON）；
   - `POST /v1/role-cards/assist-normalize`（可选预览式 AI 整理，见 §3.2）；
   - `POST /v1/roles/import-card` 与 `POST /v1/roles/:roleId/import-card`：均同时支持 `multipart/form-data`（JSON `payload` + 可选 32 MiB 原始 PNG `portrait` 文件，避免 Base64 膨胀超 24 MiB 限额）与 `application/json`；新建前先校验 PNG（`inspectImage`）与世界书防止半初始化孤儿角色；**`POST /v1/roles/:roleId/import-card` 必须登记入 [config-writes.ts](../../../apps/backend/src/http/config-writes.ts) 的 `ROLE_CONFIG_WRITES` 满足 `DL-148` 停机保护并拒绝内置 `adminSeat`**；
   - **提高既有定义接口体量上限**：[routes.ts#L406-L414](../../../apps/backend/src/http/routes.ts#L406-L414) 的 `PATCH /v1/roles/:roleId/definition`（与 `POST /v1/roles`）将 `readJsonBody` 上限从 1 MiB 提升至 `24 * 1024 * 1024`（防 400k 字符 UTF-8 `stageCardSet` 编辑保存时报 `413 PAYLOAD_TOO_LARGE`），并在 `RoleService.updateDefinition` 中校验 `stageCardSetSchema` 与拒绝内置管理员写入；
   - `PUT /v1/roles/:roleId/windows/:windowId/stage`（热写手动切换/锁定窗口阶段，校验非 `WINDOW_GENERATING`，返回 `WindowSceneStateView`）。
4. **桌面端 UI 接入（严守 [frontend-design-system.md](../../specs/frontend-design-system.md)）**：
   - [RoleStatusSection.tsx](../../../apps/desktop/renderer/src/components/config/RoleStatusSection.tsx)：在新建角色入口旁增加「导入角色卡」（与「导入角色包」清晰区隔，支持单/多选 `.json`/`.md`/`.png`/`.txt` 与预览纸笺）；
   - [RoleEditor.tsx](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx)：补齐 `dirtyProfile` 对 `draft.payload` 的变更检测，重导入动作统一包裹 `write.runWrite` 走停机保存恢复；当非内置角色含 `stageCardSet` 时提供阶段清单、阶段正文/触发器/排除项编辑与导出 JSON 阶段包，并同步维护可读 `definition_text` 摘要供关系页 [Relations.tsx](../../../apps/desktop/renderer/src/pages/Relations.tsx#L103) 展示；
   - [SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx)：扩展 `WindowSceneStateView` 附带 `stageCard: { defaultStageId, stages: [{ stageId, order, title }] }`，**独立于 `visibleCardCount` 始终渲染阶段进度卡**（保证 `chat` 模式关闭全部 7 个视觉分组时仍可查看、用统一 `<Select>` 手切与锁定阶段）；
   - 对话页：首聊前在开场白下方提供轻量开场白切换条（发首条用户消息或点击故事推进后自动收起）。

---

## 4. 第三阶段详细设计：系统级预设深度调优与解码控制（`DL-240` 进阶）

### 4.1 可选采样参数预设与原生推理深度档位

扩展 [model.ts](../../../apps/backend/src/domain/model.ts#L125-L145) `ModelRequest` 与 [dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts) `RoleDialoguePresetConfig` / `ImportedDialoguePreset`：

```ts
export interface ModelSamplingParams {
  temperature?: number;        // 0..2
  topP?: number;               // 0..1
  frequencyPenalty?: number;   // -2..2
  presencePenalty?: number;    // -2..2
  reasoningEffort?: "default" | "off" | "low" | "medium" | "high";
}
```

**逐协议与服务商安全透传矩阵（新增 `model/sampling-compat.ts` 集中实现，严防 HTTP 400）**：

| 参数 | `openai-chat`（覆盖 `MODEL_PROVIDERS`） | `openai-responses` | `anthropic-messages` | `google-gemini`（Vertex v1 + AI Studio） |
| --- | --- | --- | --- | --- |
| `temperature` | 透传；对 `o1/o3/o4/gpt-5/deepseek-reasoner` 及思考启用态自动跳过；`zai` 钳位 `(0, 1]`、`mimo` 钳位 `[0, 1.5]` | 透传；推理启用且模型禁采样时跳过 | 透传；**启用 `thinking` 时跳过** | 可调采样型号写入 `generationConfig.temperature`。3.8 Flash 等固定采样型号省略 |
| `topP` | 透传；**推理禁采样模型同步跳过 `top_p`** | 透传；**推理禁采样模型同步跳过 `top_p`** | **启用 `thinking` 时跳过**；未启 thinking 且同时设了 `temperature` 时**始终省略 `top_p`**（防 Claude 4.x 报 400） | 可调采样型号写入 `generationConfig.topP`。固定采样型号省略 |
| `frequencyPenalty` / `presencePenalty` | 透传；**`zai` 静默忽略** | **静默忽略**（Responses API 不支持，传即 400） | **静默忽略**（Anthropic 不支持） | **静默忽略**（Vertex v1 严格 protobuf 易 400） |
| `reasoningEffort` | OpenAI / DeepSeek / MiMo / 智谱 / OpenRouter 按服务商与型号映射受支持的档位，未知能力沿用服务默认 | 按型号写入 `reasoning.effort`。GPT-5 Pro 显式推理使用 `high`，xAI 仅特定型号支持 | 手动思考至少给输出留 1,024 tokens。只有总输出额度达到 2,048 才能分配有效的手动思考预算。自适应型号按能力发送 `adaptive` | 2.5 使用 `thinkingBudget`，Pro 不发送零。已确认的 3/4 系型号使用 `thinkingLevel`。3.8 Flash 支持 `LOW`、`MEDIUM`、`HIGH`，只有明确支持的型号才映射 `MINIMAL` |

- **作用域与默认值零破坏**：`sampling` 仅由 `AgentGraphDeps` 透传给主对话（`user_chat`/`story_continue`），不作用于复核器/记忆/摘要/标注调用；未配置或全留空时出站请求体与现行代码 100% 字节级一致；`role-dialogue-preset-store.ts:411-430` 与 `http/schemas.ts` 同步持久化并透传所有新增字段（Zod 均带 `.optional()`/`.default(...)` 保持 V40 与迁移包 100% 兼容）。

### 4.2 受控 Layer 4 临场尾锚槽位与酒馆预设导入升级

1. **受控尾锚槽（`recencyReminder`）**：
   - `DialoguePresetItem.kind` 新增 `"recency"`（在 `dialogue-preset.ts:494` `sceneItemCount` 中排除 `"recency"`，在 `dialogue-preset.ts:347` 与 `role-dialogue-preset-store.ts:322` 中强制 `showInDialogue: false`）；
   - **三处 400 字硬约束**：模板校验（启用项合并）、角色 `itemOverrides` 保存校验、以及组装期兜底截断均严格限制合并后 `<= 400` 字，注入在 Layer 4 末尾紧邻系统 50 字尾锚提醒。
2. **酒馆（SillyTavern）预设导入器升级（[dialogue-preset.ts#L881-L1048](../../../apps/backend/src/domain/dialogue-preset.ts#L881-L1048)）**：
   - `tavernPreset` Zod Schema 显式增补 `injection_depth` 与顶层 `temperature`、`top_p`、`frequency_penalty`、`presence_penalty`（防止 Zod 默认剥离）；
   - 先用统一宏解析器剥离 `{{// ...}}` 注释并放行安全宏 `{{time}}`/`{{date}}`/`{{weekday}}`，不再因此整条误跳过；
   - `injection_position === 1` 且 `injection_depth <= 4` 的短 `system` 条目（≤ 400 字）自动映射为 `kind: "recency"` 尾锚候选（超长者在跳过/降级明细说明原因）；
   - 识别酒馆 JSON 顶层采样参数写入模板可选 `defaultSampling`；
   - 检测条目正文含 `<think>`/`<thinking>` 指令时，在导入结果给出明确提示并建议保持内置 `stripThinkingTags: true`；
   - 仍明确跳过 `marker: true` 与 `role: "assistant"` 破限预填（在 `skippedDetails` 清晰说明）。

### 4.3 桌面端预设面板转正闭环（[DialoguePresetPanel.tsx](../../../apps/desktop/renderer/src/components/config/role/DialoguePresetPanel.tsx)）

1. 接通既有 `applyTemplateDefaults` 与模板编辑中的 `defaultDialogueMode` / `defaultGuardrailsEnabled` / `defaultBuiltinGroups` / `defaultSampling`；
2. 展开 5 条可组合防穿帮子开关、视角（`auto`/`first_person`/`third_person`）、内心策略（`subtext_only`/`allow_inline`）、篇幅节奏（`auto`/`concise`/`balanced`/`rich`）、思考标签清洗、采样参数与推理深度档位控件，并允许为每条预设设置渠道作用域（`scene`/`all`/`phone`）；
3. 内置 3 套开箱推荐组合（**日常陪伴** / **沉浸故事** / **冒险与跑团**），一键应用或复制为自定义模板微调。

---

## 5. 分阶段验收标准与回归门禁

每一阶段完成编码后，实施方先做离线自验（`realServiceCalls = 0`），由独立于实施者的复核方检查代码与实际入口，再用已配置的真实模型抽检。本轮由 Sol 开发，主进程执行复核与验收。

### 5.1 第一阶段验收标准（上下文与缓存底座）
1. **缓存与协议契约单测**：
   - 验证 `anthropic-messages` 序列化产物 `cache_control` 块总数严格 `<= 4`（`tools` 无独立断点、`systemBlocks` 最多 3 块、Layer 3 尾 1 块）；
   - 存在历史工具调用及 >60 条消息时，连续两轮不同用户问话下 `findAgentEvidence()` 落在 `turnInsertAt` 之后，Layer 3 末尾 BP4 字节级 100% 稳定；
   - 验证 `toAnthropicMessages` 首条为 `assistant` 时自动前置 `user` 触发消息、相邻同角色安全合并；验证 `openai-responses` 冷自主唤醒含有效 `user` 项；
   - 验证 `rollingSummary` 刷新时 Block 0 与 Block 1（含 `promptPresetItems`）字节级不变。
2. **召回、压缩与预算回归测试**：
   - 工具续轮调用 `wardrobe_list` / `state_update` / `memory_query` / `history_lookup` 后，首轮 `activeRecall` 保持不被清空，且 `recordDeliveries` 不重复记账；
   - 30 条长消息触发 `forceEarlyCompaction` 时成功生成合法压缩计划（不再被 `<= 60` 死锁）；
   - 严苛预算下优先保住 `H_{N-1}`，不被 4,000 字世界书或旧关键词证据挤出；
   - 本地时钟冻结测试（东八区 00:30 不出现 UTC 前一天日期矛盾；`story` 时钟不注入现实 UTC 时间）。
3. **工具合并与 RP 卫生回归测试**：
   - 非管理员无 MCP/Skill 角色工具数降至 11 个，有 MCP 为 12 个（+Skill 工具），工具序列化体积较基线（9,262 字）下降 `>= 50%`；
   - `memory_query` / `memory_write` / `task_control` / `attachment_inspect` 全动作离线集成通过，且历史旧工具名回执在 `feed-actions` 与 `agent-context` 兼容无报错；
   - `[[nd:scene]]` 模拟新增 1 条目标与 1 条便签时沿用增量键，不覆盖旧条目；场景账本不再出现 `"AI 角色"`；
   - 模型输出 `<thinking>内部推理</thinking>\n*她抬头看你*“晚安。”` 时，思考块被流式剥离、`replyFormat` 返回 `null`、气泡/侧线/TTS 全部正常；
   - `phoneReply` 不注入 `channelScope = "scene"` 的预设条目；`guardrailsEnabled = false` 时非场景模式零防复读注入。

### 5.2 第二阶段验收标准（统一规范多阶段角色卡）
1. **真实样本全覆盖与不删改原意测试**：
   - 使用 9 份真实阶段卡（`千叶诗织/stage1~4.md`、`温言/stage1~5.md`）跑导入与编译测试：准确识别阶段顺序、全部正文/部位词/敏感段落/示例 **0 字删改**、保留未识别章节入 `extraSections[]`、正确识别终局阶段无出边、`温言/stage4` 并列条件与 `stage5:167` 缩进笔误均无报错；
   - 验证浅层 XML 编译后 `千叶诗织/stage1` 与 `stage4` 消除小标题斜体星号冲突、净省 `>= 10%` 字符，`<scene_examples>` 内无 XML 包裹台词；
   - 验证 `phoneReply` 与 `autonomy` 仅携带 Block 0 卡核（0 条 `*...*` 示例），面对面 `scene` 完整携带 Block 0 + Block 1 且连轮命中缓存；
   - 验证酒馆 V2/V3 JSON 与带 `ccv3`/`chara` + `zTXt` 的 PNG 导入（含解压炸弹拦截、V2 去重、`character_book` 直落 `role_worldbooks`、卡面立绘勾选开关），验证普通自由 `.md` 无损兜底与 `POST /v1/roles/:roleId/import-card` 的 `DL-148` 停机守卫。
2. **通用多阶段零剧透、1.B 复核与 V45 兼容测试**：
   - 构造「人物关系 4 阶段卡」与「冒险战争分支卡（僵持 → 反攻 / 陷落）」两套用例：阶段一时断言 Layer 1/2/3/4（含 `corePayloadJson`）**零未来阶段正文泄漏**；
   - 验证 `chat` 模式下未开视觉场景分组时阶段推进与快照回滚仍正常运作；
   - 验证 1.B 复核器按客观账本事实（如攻城目标达成/地点变更）与关系/心理事实分别通过、按 `exclude` 驳回误提，验证 8s 有界等待、迟到重判、末轮删除取消及快照同写回退；
   - 验证开场白落窗（`trigger_type = 'recovery'` + `is_opening = 1`）：首聊前可切换与软删除（不报 `409`、不入动态主动分享、不入 `evidence_records`）、Anthropic 首轮不报 400、发首条用户消息后锁定返回 `409 OPENING_LOCKED_AFTER_USER_MESSAGE`；
   - 验证 V44 → V45 迁移通过 `schema-business-verify.ts` 严格校验，旧 V44 迁移包导入兼容且无开场白角色时间线指纹不变；
   - 桌面渲染器 `check` + 单测 + 构建 + Electron E2E（覆盖角色卡导入预览、阶段编辑脏状态保存、情景面板手切/锁定阶段、首聊前切换开场白）。

### 5.3 第三阶段验收标准（预设深度调优与解码控制）
1. **四协议采样与推理深度序列化单测**：
   - 覆盖 `openai-chat`、`openai-responses`、`anthropic-messages`、`google-gemini`：验证未配置时字节级不变、配置采样与 `reasoningEffort` 时准确映射、Anthropic 思考模式自动避让 `temperature` 冲突、非支持字段静默过滤零 400。
2. **尾锚槽与酒馆导入升级测试**：
   - 验证 `recency` 合并超 400 字拦截、`@D0~@D4` 映射入尾锚、`{{// ...}}` 注释剥离与 `{{date}}`/`{{time}}` 放行、顶层采样参数导入、CoT 识别提示。
3. **桌面预设 UI 与全仓门禁**：
   - 验证模板切换 `applyTemplateDefaults`、5 条子开关与 3 套推荐档位；全仓通过 `npm run typecheck`、后端测试、渲染器 `check`/单测/构建、桌面壳单测、定向 Electron E2E 及 `node scripts/check-docs.mjs`、`node scripts/check-repo-hygiene.mjs`。

---

## 6. 文档与实际代码深度复核记录（2026-12-07）

由 2 个独立只读复核子代理（`Phase 1 & 3 Plan-to-Code Auditor` 与 `Phase 2 & Contract Plan-to-Code Auditor`）对照全仓真实源码与测试套件逐行核验，共识别 **18 项 P0 阻断契约冲突与 18 项 P1 遗漏调用点/边界**，**全部已合入上文 §2～§4 正文闭环**（编码前零悬而未决阻断项）：

### 6.1 第一、三阶段深度复核补正摘要（8 P0 + 7 P1）

| 级别与项 | 实锤源码冲突点 | 正文已落地的闭环修正 |
| --- | --- | --- |
| **P0-1** | `conversation-store.ts:1448-1456`（`savedTaskFinish`）SQL 硬编码 `toolName='task_finish'` | **§2.3**：同步兼容 `task_control` + `adaptedResult.kind='finish'` |
| **P0-2** | `memory-read-projection.ts:9-10` 与 `agent-context.ts:397-415` 无法区分同含 `items[]` 的 `search` 与 `summary_evidence` | **§2.3**：`memory_query`/`memory_write` 结果体显式内嵌 `action`，两处严格按 `action === "search"` 分流 |
| **P0-3** | 将 `findAgentEvidence` 拍扁进 `turnContext` 会破坏 `webPrefetch`/`memoryReads`；且 `ephemeralEvidence` 会与 B-04 保护 `H_{N-1}` 冲突 | **§2.1 B-01 / B-04**：废除拍扁选项，采用 `source.ephemeralEvidence = true` + 同步双协议 `findTurnContextInsertIndex` + `optionalGroups` 拆分 `committedHistoryGroups` 与 `ephemeralEvidenceGroups` |
| **P0-4** | `InlineThinkTagParser` 排在 `InlineSceneTagParser` 之后会被 `<thinking>` 内起草的 `[[nd:scene]]` 污染账本或吞正文，且漏改 `cleanContinuationTexts` | **§2.1 B-11**：改为**首位执行** `InlineThinkTagParser → InlineSceneTagParser → InlineCaptureTagParser → InlinePerformanceTagParser` 并接入 `agent-graph.ts:1807` |
| **P0-5** | `toAnthropicMessages` 跨 `thinking`/`tool_use` 合并相邻 `assistant` 会 400，且缺尾部 `assistant` prefill 守卫 | **§2.1 B-07**：限定仅纯文本安全合并（否则插触发 `user` 项）、补尾部 `APPLICATION_TRIGGER_INPUT` 守卫与 BP4 锚定保护 |
| **P0-6～P0-8** | Anthropic `budget_tokens < max_tokens` 与 Claude 4.x `temperature`/`top_p` 互斥、Gemini 2.5 Pro 禁 `0` / 3.x 用 `thinkingLevel`、Responses API 禁惩罚项、`o1/o3/o4/gpt-5` 禁 `top_p` 及 `xai`/`zai`/`deepseek`/`mimo`/`openrouter` 差异 | **§4.1**：增设 `model/sampling-compat.ts` 全量协议×服务商安全透传与钳位矩阵 |
| **P1-1～P1-7** | `deliver_file` 冷门控与 `conversation-attachments.test.ts:694`/扩展冲突；7 处漏改旧工具名调用点（含 `autonomy-reflection.ts:847`、`agent-tools.ts:120`、`feed-actions.ts`）与 43 份后端 + 1 份桌面集成测试；`measure()` 两级 `tokenCountCache`；`alignKeepStartIndex` `lowerBound=1`；零点稳定日期边界；`readCard` 单测兼容；`kind="recency"` 排除 `sceneItemCount`/`showInDialogue` 与 `tavernPreset` Zod 增补 | 全部合入 **§2.1 / §2.3 / §4.2** |

### 6.2 第二阶段深度复核补正摘要（10 P0 + 11 P1）

| 级别与项 | 实锤源码冲突点 | 正文已落地的闭环修正 |
| --- | --- | --- |
| **P0-1** | `scene_image_tasks` 外键指向 `message_segments(segment_id)`，原位替换开场白句段会报 `SQLITE_CONSTRAINT_FOREIGNKEY` | **§3.5.2**：切换开场白改为「取消旧过场图 + 软删旧开场 + 插入新开场消息与新句段」 |
| **P0-2～P0-4** | `chat` 模式关闭全部视觉场景分组时，`conversation-execution-runner.ts:727`、`910` 与 `conversation-prompt-builder.ts:456-535` 会跳过 `InlineSceneTagParser`、`commitTurnSceneState` 与 `[[nd:scene]]` 语法 | **§3.4.1**：3 处门禁全部针对多阶段角色（`hasMultiStageCard`）独立放行并配极简阶段提名语法 |
| **P0-5** | `autonomy !== null` 时 `sceneStateRecord === null`，自主反思/日记/互聊会退回 Stage 1 | **§3.3.3**：自主执行从默认主直接窗口读取 `progression.currentStageId` |
| **P0-6** | 前端 `scene-state.ts` 与后端 `saveWindowState` 手动编辑情景保存时会清空 `progression` | **§3.4.1**：前后端双保险保留 `progression`，仅专用阶段入口可改写 |
| **P0-7** | `session-events.ts:254-257` 收到 `scene_state_updated` 未调 `ctx.emit(...)`，异步复核通过后 UI 不刷新 | **§3.4.3**：补调 `ctx.emit({ reason: 'ready' })` |
| **P0-8** | 复核同写 `message_scene_snapshots` 若经 `decodeState` 重写整条 JSON 会丢 `DL-237` 的 `previousAttire` | **§3.4.3**：新增 `SceneLedgerStore.applyStageProgression` 用 `json_set` 原地更新 `$.progression` |
| **P0-9** | `PATCH /v1/roles/:roleId/definition` 默认 1 MiB 限额会拒绝 400k 字符 `stageCardSet` 保存（413） | **§3.5.3**：提升上限至 24 MiB 并校验 `stageCardSetSchema` |
| **P0-10** | 重导入或删改阶段后窗口 `progression.currentStageId` 悬空无回退 | **§3.3.3**：新增 `resolveActiveStage` 安全回退与重导入复位逻辑 |
| **P1-1～P1-11** | 开场白切换锁补齐故事续写/非开场助手消息；`autonomy-reflection.ts` 与 `role-exchanges.ts` 过滤未互动开场白；`failOrphanedModelCalls` 放宽至 `user_chat`；`StageProgressionVerifier` 停机/删除在 `waitForRoleInflightIdle` 前中止防 15s `ROLE_BUSY`；`enabledSectionKeys` 加入 `"builtin:progression"`；`SceneStateModal` 独立于 `visibleCardCount` 展示阶段卡；`import-card` 支持 `multipart` 传 32 MiB PNG；`assist-normalize` 显式模型契约；V45 补 `BUSINESS_V45_SQL` 建库链 | 全部合入 **§3.2 / §3.4 / §3.5** |

- **同步复核零副作用确认**：`trigger_type = 'recovery'` 已完成种子执行在 `conversation-recovery.ts`、`latest-turn-capability.ts`、`feed-actions.ts`、`conversation-store.ts` 与 `role-transfer` 时间线指纹上均已实锤零副作用。

---

## 7. 第一阶段实施与离线自验记录（2026-12-08）

- **状态**：§2（`DL-239` + `DL-238` 修订 + `DL-240` 底座项）已完成全部源码改动与既有测试契约迁移，通过实施方全量离线自验（`realServiceCalls = 0`），**待独立复核通过后再启动第二阶段（§3）**。
- **核心改动模块**：
  - 领域与公共工具：`domain/inline-think-tags.ts`、`domain/prompt-macros.ts`、`domain/dialogue-preset.ts`、`domain/scene-ledger.ts`、`domain/model.ts`、`http/schemas.ts`、`storage/role/role-dialogue-preset-store.ts`、`storage/memory/evidence.ts`、`application/role/role-card-dialogue.ts`；
  - 对话提示词、上下文与缓存：`application/conversation/conversation-prompt-builder.ts`、`application/conversation/agent-context.ts`、`application/conversation/window-context-cycle.ts`、`application/conversation/conversation-history.ts`、`application/conversation/conversation-execution-runner.ts`、`application/conversation/agent-graph.ts`、`application/conversation/segment-annotation-service.ts`、`model/protocol-serializers.ts`、`model/google-gemini.ts`；
  - 工具合并与历史投影：`application/conversation/agent-tools.ts`、`application/conversation/autonomy-reflection.ts`、`application/memory/memory-read-projection.ts`、`storage/conversation/conversation-store.ts`、`storage/conversation/feed-actions.ts`；
  - 桌面端守则基线同步：`apps/desktop/renderer/src/components/config/role/dialogue-preset-helpers.ts`。
- **实测结果（Node v24.22.2，2026-12-08）**：
  - 后端 `npm run typecheck`：0 错误；
  - 后端 `npm test`：**993/993** 通过（129 个测试文件，含新增 `tests/unit/dialogue-phase1-refactor.test.ts` **7/7**）；
  - 后端 `accept-offline.mjs`：**20/21** 通过（`typecheck`、`delivery-tests` 5/5、`tests` 993/993、`process-smoke` 与 p2～p5 全 16 组验收矩阵全部通过，`realServiceCalls = 0`；`review-typecheck` 失败项为既有 `dd6c27bd` `src/model/outbound-fetch.ts` 在 `--types node` 下的 `RequestInit["dispatcher"]` 报错，非本轮引入）；
  - 桌面渲染器 `npm run check`（tokens 校验通过，`46` 个 CSS 文件 `0` 违规，`tsc --noEmit` 0 错误）、`npm test`（**358/358**）与 `npm run build` 通过；
  - 桌面壳 `tests/unit/*.test.cjs` **40/40** 与 `tests/integration/feed-integration.test.ts` **4/4** 通过。
- **未执行范围**：未调用真实云端模型（无真机 prompt cache 命中率实测）、未跑 Electron UI E2E（第一阶段未新增阶段卡 UI 流程，UI E2E 纳入第二/三阶段与后续门禁）。

---

## 8. 第一阶段独立复核发现与待修复清单（2026-12-08）

- **复核结论**：**有条件未通过（暂不进入第二阶段）**。第一阶段主干架构与既有回归基本稳健，但独立复核实锤发现 **1 项 P0 阻断缺陷、6 项 P1 问题、4 项 P2 轻度偏差** 及 **5 项 §5.1 回归测试覆盖缺口**，须收口补修并复验通过后再启动 §3。
- **独立复核实跑基线（Node `v24.22.2`，`realServiceCalls = 0`）**：后端 `npm run typecheck`（0 错误）、14 组核心单测/集成测试 **105/105**、桌面渲染器 `npm run check`（46 CSS / 0 违规）+ `dialogue-preset-helpers.test.ts` **3/3**、桌面 `feed-integration.test.ts` **4/4**、`node scripts/check-docs.mjs`（0 错误 0 警告）与 `node scripts/check-repo-hygiene.mjs`（0 错误，2 项既有大文件警告）均通过；真实云端模型缓存命中与 Electron UI E2E 未执行。

### 8.1 待修复问题清单

| 编号 | 级别 | 关联项 | 源码位置 | 实锤问题描述 | 修复要求 | 状态 |
| :-: | :-: | --- | --- | --- | --- | :-: |
| **P1R-01** | **P0** | B-01 / 缓存 | [protocol-serializers.ts](../../../apps/backend/src/model/protocol-serializers.ts#L49-L64)、[conversation-history.ts](../../../apps/backend/src/application/conversation/conversation-history.ts#L314-L326) | `serializeModelRequest()` 在计算 `findTurnContextInsertIndex()` 与调用 `buildGeminiGenerateBody()` 前，将历史 `tool`/`internal`/`evidence` 消息重建为 `{ role, content }` 并**剥除了整个 `source`（含 `ephemeralEvidence: true`）**。实测复现：历史工具型 `ephemeralEvidence` 落到 `turnContext` 之前，且 Anthropic 将 BP4 挂在动态证据块而非 `H_{N-1}`，Layer 3 缓存仍被击穿。 | 重建历史工具消息时显式保留 `ephemeralEvidence` 标记（`...(message.source.ephemeralEvidence ? { source: { ephemeralEvidence: true } } : {})`），确保 Anthropic 与 Gemini 均将历史工具证据稳定置于 `turnContext` / BP4 之后。 | 复核通过 |
| **P1R-02** | **P1** | §2.2 / 缓存 | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L471-L476) | `input.storyContinue === true ? STORY_AUTO_CONTINUE_PROMPT_TEXT : STORY_MODE_PROMPT_TEXT` 被放入 `sessionLines`（Block 1 / BP2），违背 §2.2 将 `storyContinue` 归入 Layer 4 动态条件项的约定，导致故事模式下每次在「正常消息 / 空输入推进」间切换都会击穿 BP2–BP4 缓存。 | 让 `STORY_MODE_PROMPT_TEXT` 固定常驻 Block 1（`sessionStable`），仅将 `storyContinue === true` 对应的续写提示放入 Layer 4（`turnRequiredLines`）。 | 复核通过 |
| **P1R-03** | **P1** | B-04 / 预算 | [agent-context.ts](../../../apps/backend/src/application/conversation/agent-context.ts#L212-L280)、[context-budget.ts](../../../apps/backend/src/application/conversation/context-budget.ts#L14) | `fastEstimateTokens()` 漏算 `message.continuation`（如 Anthropic `thinking`、OpenAI 加密推理、Gemini 签名块），单图按 `512` 估算仅为 `ESTIMATED_TOKENS_PER_IMAGE = 1024` 的一半，且非分层模式 `legacySystemExtra === ""` 时漏算 `dateNote`/`footer`；`fits()` 在 `fast < effectiveInputLimit - 256` 时直接放行且最终无超限回退，存在静默超过 `effectiveInputLimit` 的风险。 | `estimateMessageTokens()` 补计 `continuation` 体积与 `1024` 单图口径、补齐非分层 `dateNote`/`footer` 估算；确保在临近上限或最终复核时严格满足 `finalUsed <= effectiveInputLimit`。 | 复核通过 |
| **P1R-04** | **P1** | B-11 / 流式清洗 | [inline-think-tags.ts](../../../apps/backend/src/domain/inline-think-tags.ts#L119-L132) | 处于 `activeTag !== null` 时每次 `push()` 均将 `this.buffer` 截断至尾部 32 字符但未累计已消费长度，导致 `this.buffer.length > this.maxBlockLength` 在正常流式分片下永远不触发（实测 `maxBlockLength: 100` 灌入 200+ 字符后 `truncatedCount` 仍为 `0`）。 | 新增 `activeBlockLength` 字段在流式 `push()` 期间累计当前思考块总长度，超过 `maxBlockLength` 时触发截断复位并计入 `truncatedCount`，闭合或截断时清零。 | 复核通过 |
| **P1R-05** | **P1** | §2.3 第 4 条 | [agent-tools.ts](../../../apps/backend/src/application/conversation/agent-tools.ts#L969-L970)、[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L413) | `state_update` 工具描述仍写「（提供 outfitId 时同步写入今日穿搭）」，`stableLines` 第 413 行仍写「（含今日换装 outfitId）」，未按 §2.3 第 4 条消除与 `[[nd:outfit=...]]` 的双通道引导冲突。 | 移除两处 `outfitId` 换装引导文案（保留后端执行分支对 `outfitId` 的兼容校验供自主活动使用），明确直接对话换装统一走 `[[nd:outfit=...]]`、局部穿脱走 `[[nd:scene]].roleAttire`。 | 复核通过 |
| **P1R-06** | **P1** | §2.4 / `interiority` | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L489-L500)、[#L524-L529](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L524-L529) | 当 `interiority === "allow_inline"` 且启用 `present_and_spatial` 时，第 489 行允许「适量自然的内心感受穿插」，第 524 行却仍无条件注入「角色未说出口的真实想法**只**记入场景账本 `present[].subtext`」，指令自相矛盾。 | 第 524 行按 `resolvedPreset?.interiority` 分流：`subtext_only` 时保留强约束，`allow_inline` 时改为「未说出口的潜台词可记入 `present[].subtext`」，不与正文心理描写冲突。 | 复核通过 |
| **P1R-07** | **P1** | §5.1 第 3 条 | [agent-tools.ts](../../../apps/backend/src/application/conversation/agent-tools.ts#L73-L93) | 普通非管理员直聊角色（含 `attachments` + `autonomy`）共 11 个工具（数量达标），但工具序列化总长度为 **6,227 字符**，较基线 `9,262` 字仅下降 **32.8%**，未达到 §5.1 要求的 `>= 50%`（`<= 4,631` 字；其中 `memory_write` 1,204 字、`memory_query` 1,167 字、`task_control` 612 字、`attachment_inspect` 605 字、`history_lookup` 604 字）。 | 精简核心 11 个工具的 `description` 与 `inputSchema` 字段说明，使序列化体积降至 `<= 4,631` 字（降幅 `>= 50%`），同时保持参数枚举与语义清晰无歧义。 | 复核通过 |
| **P1R-08** | **P2** | B-10 / 卡载荷 | [role-card-dialogue.ts](../../../apps/backend/src/application/role/role-card-dialogue.ts#L28-L65) | `roleCardPayloadForDialogue()` 在 `!preserveExamples && !readCard` 下未直接剔除 `extensions`（仅在 `deduplicatePayloadFields()` 中剔除），与 §2.1 B-10 描述存在小偏差。 | 将 `"extensions"` 纳入 `!preserveExamples && !readCard` 时的直接清理范围，同时保留 `readCard === true` 展示原卡兼容。 | 复核通过 |
| **P1R-09** | **P2** | §2.2 / Layer 4 尾锚 | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L774-L799)、[agent-context.ts](../../../apps/backend/src/application/conversation/agent-context.ts#L176-L185) | `【本轮提醒】` 写入 `turnRequiredLines`，在 `turnContext` 中排在最多 4,000 字的世界书与自动召回之前，并非 Layer 4 真正末尾；且未在开启演出标记时附带 `sprite/voice` 极短提醒。 | 改为置于 `turnContext` 末尾（可合入 `requiredFooter` 或独立 `turnTailReminder` 槽位），并在启用 `sprite`/`voice` 时按 §2.2 附带一行极短演出提醒。 | 复核通过 |
| **P1R-10** | **P2** | 桌面兜底同步 | [dialogue-preset-helpers.ts](../../../apps/desktop/renderer/src/components/config/role/dialogue-preset-helpers.ts#L22-L25) | `FALLBACK_SYSTEM_PRESET_DETAILS.storyMode.promptText` 与 `autoContinuePromptText` 仍为旧文案，未与后端 `STORY_MODE_PROMPT_TEXT` / `STORY_AUTO_CONTINUE_PROMPT_TEXT` 同步。 | 同步更新桌面端兜底故事模式文案，与后端保持唯一措辞一致。 | 复核通过 |
| **P1R-11** | **P2** | §2.4 / 宏边界 | [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L533)、[#L548](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L548)、[#L590](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L590) | 为防每分钟击穿 BP2 缓存，Block 1 渲染 `renderDialoguePresetText` 时刻意未传 `localTime`，导致静态预设中的 `{{time}}` 宏原样保留未展开。 | 在文档与注释中明确 `{{time}}` 仅面向 Layer 4 动态槽位（如第三阶段 `recency` 尾锚）生效，静态 Block 1 预设仅展开 `{{char}}`/`{{user}}`/`{{date}}`/`{{weekday}}` 以守护 BP2 缓存。 | 复核通过 |

### 8.2 §5.1 缺失回归测试补齐清单

1. **B-01 历史工具证据回归**：覆盖 `findAgentEvidence()` 返回 `role: "tool"` 历史回执时，Anthropic 与 Gemini 下该证据均落在 `turnInsertAt` / BP4 之后，且切换不同工具证据时 BP1–BP4 前缀字节级 100% 稳定。
2. **B-02 工具续轮与世界书去重回归**：覆盖工具续轮调用 `wardrobe_list` / `state_update` / `memory_query` / `history_lookup` 后保留首轮 `activeRecall` 不清空，且同执行跨轮次 `worldbookSelection` 不重复记账。
3. **BP3 刷新隔离与 `storyContinue` 隔离回归**：验证 `rollingSummary`（Block 2）刷新以及故事模式切换 `storyContinue` 时，Block 0 与 Block 1（BP1/BP2）字节级不变。
4. **B-11 端到端集成回归**：验证模型流式分片输出 `<thinking>...</thinking>\n*动作*“台词”` 经 `AgentGraphRunner` 落库后思考块剥离、`replyFormat === null`、句段/演出与 TTS 正常，且补充流式分片超过 `maxBlockLength` 的单测。
5. **工具数量与体积门禁回归**：在传入 `attachments` + `autonomy` 的完整直聊配置下，断言非管理员无 MCP 为 11 个工具、有 MCP 为 12 个工具，且工具序列化字符数较 `9,262` 基线下降 `>= 50%`。

### 8.3 首轮复核清单补修与全量离线复验（2026-12-08）

- **补修内容**：按 §8.1 完成 `P1R-01`～`P1R-11` 全部补修（`protocol-serializers.ts` 保留历史工具消息 `ephemeralEvidence`、`conversation-prompt-builder.ts` 将 `storyContinue` 移入 Layer 4 / `【本轮提醒】` 移入 `requiredFooter` 末尾并按需附 `sprite/voice` / `allow_inline` 放宽 `subtext` / 去除 `outfitId` 双通道引导 / 注释明确 `{{time}}` 静态 BP2 边界、`agent-context.ts` + `context-budget.ts` 补齐 `continuation` / `ESTIMATED_TOKENS_PER_IMAGE=1024` / 非分层 `dateNote`+`footer` 与动态安全边界、`inline-think-tags.ts` 新增 `droppedBlockLength` 累计流式长度、`agent-tools.ts` + `conversation-history.ts` 精简工具序列化至 **4,562 字符**［较 `9,262` 下降 **50.7%**］并移除 `state_update` 换装文案、`role-card-dialogue.ts` 将 `"extensions"` 纳入普通对话清理并保 `readCard === true` 兼容、桌面端 `dialogue-preset-helpers.ts` 同步故事模式兜底文案）；同步补齐 §8.2 全部 5 项单测与端到端集成回归（注：绑定 1 个本地 Skill 时同时加载 `skill_read` 与 `skill_run`，工具数为 13）。
- **实施方离线自验结果（Node v24.22.2，`realServiceCalls = 0`）**：
  - 后端 `npm run typecheck`：0 错误；
  - 后端 `npm test`：**999/999** 通过（129 文件，含 `dialogue-phase1-refactor.test.ts` **11/11**、`dialogue-context-cache.test.ts` **9/9**、`role-card-dialogue.test.ts` **7/7**、`story-continue.test.ts` **13/13**）；
  - 后端 `accept-offline.mjs`：**20/21** 通过（`typecheck`、`delivery-tests` 5/5、`tests` 999/999、`process-smoke` 与 p2～p5 全 16 组矩阵全过；`review-typecheck` 仍报既有 `dd6c27bd` `outbound-fetch.ts` 在 `--types node` 下的既有错误）；
  - 桌面渲染器 `npm run check`（46 CSS / 0 违规、`tsc --noEmit` 0 错误）、`npm test`（**358/358**）与 `npm run build` 通过；
  - 桌面壳 `tests/unit/*.test.cjs` **40/40** 与 `feed-integration.test.ts` **4/4** 通过。

### 8.4 二次独立复核闭合记录（2026-12-08）

- **复核结论**：**离线独立复核通过**。`P1R-01`～`P1R-11` 与 §8.2 全部 5 项回归测试均已逐条核实闭合，**可进入第二阶段（§3）编码**。
- **独立复验实测（Node `v24.22.2`，`realServiceCalls = 0`）**：
  - 复跑首轮实证探针：Anthropic 与 Gemini 下历史工具型 `ephemeralEvidence` 均稳定落于 `turnContext` / BP4 之后；`InlineThinkTagParser` 流式超限（`maxBlockLength: 100` 灌入 200+ 字符）准确触发 `truncatedCount: 1` 并恢复输出；完整直聊 11 个工具按 Anthropic 线格式序列化为 **4,573 字符**（较 `9,262` 下降 **50.6%**，按 `inputSchema` 为 **4,562 字符** / **50.7%**），均满足 `>= 50%` 门禁；
  - 后端 `npm run typecheck`（0 错误）、9 组核心单测/集成回归 **72/72**、桌面渲染器 `npm run check`（46 CSS / 0 违规 / `tsc` 0 错误）、`node scripts/check-docs.mjs`（0 错误 0 警告）与 `node scripts/check-repo-hygiene.mjs`（0 错误，2 项既有大文件警告）均通过；
  - **未执行范围**：真实云端模型 prompt cache 命中率抽检与 Electron UI E2E 尚未运行（按规划纳入后续联调与门禁）。

---

## 9. 第二阶段实施与离线自验记录（2026-12-08）

- **状态**：§3（`DL-235` + `DL-236` 修订：统一规范多阶段角色卡、四格式导入、无损浅层 XML 编译、通用 1.B 独立复核与业务库 V45 开场白切换）已完成全部前后端源码改动与 §5.2 核心回归测试，通过实施方离线自验（`realServiceCalls = 0`），**待独立复核、完整非过滤 Electron E2E 门禁与真实云端模型联调后进入第三阶段（§4）**。
- **核心改动模块**：
  - **领域与数据库**：[stage-card.ts](../../../apps/backend/src/domain/stage-card.ts)、[scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts)、[role-transfer-data.ts](../../../apps/backend/src/application/transfer/role-transfer-data.ts)、[schema-business-base.ts](../../../apps/backend/src/storage/core/schema-business-base.ts)、[schema-business-migrations-v2.ts](../../../apps/backend/src/storage/core/schema-business-migrations-v2.ts)、[schema-business-verify.ts](../../../apps/backend/src/storage/core/schema-business-verify.ts)（业务库 **V45** `messages.is_opening`）；
  - **角色卡导入、编译与服务**：[role-card-importer.ts](../../../apps/backend/src/application/role/role-card-importer.ts)、[role-card-compiler.ts](../../../apps/backend/src/application/role/role-card-compiler.ts)、[role-card-service.ts](../../../apps/backend/src/application/role/role-card-service.ts)、[role-service.ts](../../../apps/backend/src/application/role/role-service.ts)、[role-card-dialogue.ts](../../../apps/backend/src/application/role/role-card-dialogue.ts)、[autonomy-reflection.ts](../../../apps/backend/src/application/conversation/autonomy-reflection.ts)、[role-exchanges.ts](../../../apps/backend/src/application/conversation/role-exchanges.ts)；
  - **运行时 1.B 复核、存储与 HTTP 接口**：[stage-progression-verifier.ts](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts)、[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)、[conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts)、[conversation-service.ts](../../../apps/backend/src/application/conversation/conversation-service.ts)、[conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts)、[scene-ledger-store.ts](../../../apps/backend/src/storage/conversation/scene-ledger-store.ts)、[schemas.ts](../../../apps/backend/src/http/schemas.ts)、[config-writes.ts](../../../apps/backend/src/http/config-writes.ts)、[routes.ts](../../../apps/backend/src/http/routes.ts)、[app.ts](../../../apps/backend/src/bootstrap/app.ts)；
  - **桌面渲染器与测试**：[RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx)、[StageCardEditorSection.tsx](../../../apps/desktop/renderer/src/components/config/role/StageCardEditorSection.tsx)、[RoleStatusSection.tsx](../../../apps/desktop/renderer/src/components/config/RoleStatusSection.tsx)、[RoleEditor.tsx](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx)、[ChatPane.tsx](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx)、[SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx)、[scene-state.ts](../../../apps/desktop/renderer/src/conversation/scene-state.ts)、[session-events.ts](../../../apps/desktop/renderer/src/conversation/session-events.ts)、[session-snapshot.ts](../../../apps/desktop/renderer/src/conversation/session-snapshot.ts)、[use-window-session.ts](../../../apps/desktop/renderer/src/conversation/use-window-session.ts)、[Conversation.tsx](../../../apps/desktop/renderer/src/pages/Conversation.tsx)、[staged-card-and-progression.test.ts](../../../apps/backend/tests/integration/staged-card-and-progression.test.ts)、[staged-card-flow.e2e.cjs](../../../apps/desktop/tests/e2e/staged-card-flow.e2e.cjs)。
- **修复的实施/实测关键点**：
  - `ConversationService.close()` 中同步中止运行中执行前误先 `await this.stageVerifier.close()` 引发微任务让权，已将 `this.stageVerifier.close()` 调整至同步中止循环后与 `Promise.allSettled` 并行等待，修复 `conversation-recovery.test.ts` 时序回归；
  - `RoleCardImportModal.tsx` 在未手动修改显示名时允许 AI 辅助整理更新提取出的角色显示名。
- **实测结果（Node `v24.22.2`，`realServiceCalls = 0`，2026-12-08）**：
  - 后端 `npm run typecheck`：0 错误；
  - 后端 `npm test`：**1003/1003** 通过（含 `staged-card-and-progression.test.ts` 等新增集成回归）；
  - 后端 `accept-offline.mjs`：**20/21** 通过（`typecheck`、`delivery-tests`、`tests`、`process-smoke` 与 p2～p5 全 16 组验收矩阵全部通过，`realServiceCalls = 0`；`review-typecheck` 报既有 `dd6c27bd` `src/model/outbound-fetch.ts` 在 `--types node` 下的既有报错，非本轮引入）；
  - 桌面渲染器 `npm run check`（`tokens:check`、`46` 个 CSS `0` 违规、`tsc --noEmit` 0 错误）、`npm test`（**359/359**，含 `scene-state.test.ts` 新增 `DL-235` 断言）与 `npm run build` 通过；
  - 桌面壳 `tests/unit/*.test.cjs` **40/40** 与 `tests/integration/feed-integration.test.ts` **4/4** 通过；
  - 定向 Electron E2E **3/3** 通过：`staged-card-flow.e2e.cjs`、`dialogue-layout.e2e.cjs`、`settings-real-backend.e2e.cjs`；
  - 文档与仓库巡检：`node scripts/check-docs.mjs` 与 `node scripts/check-repo-hygiene.mjs` 通过。
- **未执行范围**：真实云端模型调用（AI 整理与 1.B 复核真实模型准确率 / 缓存命中率抽检）、全套非过滤 33 项并发 Electron E2E（仅跑定向 3 项）与第二阶段独立复核尚未执行；第三阶段（§4）尚未开工。

---

## 10. 第二阶段独立复核发现与待修复清单（2026-12-08）

- **复核结论**：**有条件未通过（暂不进入第三阶段）**。第二阶段核心主干（V45 全部 5 处升级、9 份真实样本解析与渠道隔离编译、`SceneLedgerStore` 9 处 `progression` 同步与 `json_set` 原地更新、`chat` 模式 3 处放行、`DL-148` 停机保护、自主/互聊同步主窗口阶段、`SceneStateModal` 独立展示阶段卡与 `session-events.ts` 刷新）落地完整；但独立复核实锤发现 **3 项 P0 阻断缺陷、7 项 P1 问题、5 项 P2 轻度偏差/测试缺口**，须按清单收口补修并二次独立复验通过后再启动 §4。
- **独立复核实跑基线（Node `v24.22.2`，`realServiceCalls = 0`）**：
  - 本机 9 份真实样本实测（`千叶诗织/stage1~4.md`、`温言/stage1~5.md`）：全部 0 错解析、`extraSections = []`、终局无出边、`hasItalicHeadingResidue = false`，其中 `千叶诗织` 去壳净省 **10.2%–11.5%**，`温言` 净省 **8.5%–11.2%**；
  - 后端 `npm run typecheck`（0 错误）+ 5 组核心回归（`staged-card-and-progression`、`window-scene-ledger`、`dialogue-phase1-refactor`、`scene-ledger-domain`、`role-card-dialogue`）**43/43** 通过；
  - 桌面渲染器 `npm run check`（46 CSS / 0 违规 / `tsc` 0 错误）+ `scene-state.test.ts` & `dialogue-preset-helpers.test.ts` **14/14** 通过；
  - `node scripts/check-docs.mjs`（0 错误 0 警告）与 `node scripts/check-repo-hygiene.mjs`（0 错误，2 项既有大文件警告）通过；
  - **未测范围**：未运行真实云端模型抽检与全套 33 项并发 Electron E2E。

### 10.1 待修复问题清单

| 编号 | 级别 | 关联项 | 源码位置 | 实锤问题描述 | 修复要求 | 状态 |
| :-: | :-: | --- | --- | --- | --- | :-: |
| **P2R-01** | **P0** | §3.5.3 / 手切阶段 | [schemas.ts](../../../apps/backend/src/http/schemas.ts#L418-L424)、[SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx#L878-L915) | `putWindowStageBodySchema` 将 `expectedVersion` 设为 `z.number().int().min(1).optional()`（对照 `updateWindowSceneStateSchema` 为 `.min(0)`）。新窗口或无开场白窗口首次 `GET .../scene-state` 返回 `version: 0`，`SceneStateModal` 携带 `view.version = 0` 提交手动切阶段或锁定时直接报 HTTP 400 `INVALID_REQUEST_BODY`（探针实测复现）。 | `schemas.ts:422` 改为 `z.number().int().min(0).optional()`，并补充 `version === 0` 新窗口切阶段/锁定回归。 | 已补修待复验 |
| **P2R-02** | **P0** | §3.5.2 / 开场白锁 | [conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts#L1978-L2004)、[session-snapshot.ts](../../../apps/desktop/renderer/src/conversation/session-snapshot.ts#L167-L175) | `replaceOpeningGreeting` 的锁定 SQL 加了 `AND deleted_at IS NULL`，违背 §3.5.2「存在任意 `sender = 'user'` 消息（含墓碑）或 `is_opening = 0` 助手消息（含墓碑）即返回 `409 OPENING_LOCKED_AFTER_USER_MESSAGE`」；前端 `canSwitchOpening` 也未拦截 `current.wait !== null` 与软删墓碑态。 | 后端锁定校验去掉 `AND deleted_at IS NULL`；前端 `canSwitchOpening` 增加 `current.wait === null` 并建议由后端消息快照透传权威 `openingLocked` 字段。 | 已补修待复验 |
| **P2R-03** | **P0** | §3.2 / AI 整理停机排空 | [role-card-service.ts](../../../apps/backend/src/application/role/role-card-service.ts#L138-L145)、[app.ts](../../../apps/backend/src/bootstrap/app.ts#L745-L758) | `assistNormalize` 用 `if (input.roleId)` 包裹 `claimModelCall`，新建角色场景（`roleId === undefined`）完全绕过模型维护占座（违背 §3.2「以 `roleId ?? "__role_card_import__"` 复用 `ResourceService.claimModelCall`」）；且 `RoleCardService` 无活跃控制器登记与 `close()`，`app.close()` 未主动中止并排空在途 AI 整理流。 | 始终调用 `claimModelCall(input.roleId ?? "__role_card_import__", input.resourceId)`；在 `RoleCardService` 维护活跃 `AbortController` / Promise 集合并在 `app.ts` 停机链调用 `roleCards.close()`。 | 已补修待复验 |
| **P2R-04** | **P1** | §3.2 / MD 导入 | [role-card-importer.ts](../../../apps/backend/src/application/role/role-card-importer.ts#L550-L623)、[#L500-L541](../../../apps/backend/src/application/role/role-card-importer.ts#L500-L541) | `splitProfileAndAppearance` 与 `splitStyleBoundaryAndTrigger` 未判列表缩进层级，实测复现 `- **外貌参数**：\n  - **五官**：...` 子项被踢回 `profile`，`- **阶段权限门控**：\n  - **禁止越界**：...` 子项被踢回 `style`（导致手机/自主渠道丢失阶段护栏）；另 `【阶段升级触发器】` 位于独立 H2 或 `behavior` 下不会被抽取，且未预处理全文件外层大纲缩进壳。 | 按缩进深度仅在同级或更外层列表项处切换 `inAppearanceSub` / `mode`；支持跨 H2 与独立触发器小节抽取 `【阶段升级触发器】`；预处理统一外层大纲缩进壳。 | 已补修待复验 |
| **P2R-05** | **P1** | §3.5.3 / Multipart 契约 | [routes.ts](../../../apps/backend/src/http/routes.ts#L1941-L1976)、[role-card-service.ts](../../../apps/backend/src/application/role/role-card-service.ts#L342-L382)、[RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L190-L197) | `readRoleCardCommitRequest` 未认 §3.5.3 约定的 `payload` JSON 与 `portrait` PNG 字段；`prepareBundle` 在已提供 `stageCardSet` 时仍对 `input.files` 执行 `parseRoleCardFiles`（重复解压并 Base64 编码 32 MiB PNG，且普通无 `ccv3` 立绘 PNG 会误抛 `ROLE_CARD_PNG_NO_METADATA`）；前端取消勾选立绘时仍重复上传原始文件。 | `readRoleCardCommitRequest` 兼容 `payload` 与 `portrait` 字段；`prepareBundle` 在已有 `stageCardSet`（且无需从文件解世界书）时跳过 `parseRoleCardFiles` 仅用 `inspectImage` 校验立绘；前端仅在启用立绘导入时上传 PNG。 | 已补修待复验 |
| **P2R-06** | **P1** | §3.2 / 导入弹窗状态 | [RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L57-L89)、[RoleEditor.tsx](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx#L438-L460) | `useEffect(..., [open, modelResources])` 在设置页后台刷新 `resources` 时重置弹窗全部状态，清空用户已选文件与 AI 整理结果；且 `RoleEditor` 未向 `RoleCardImportModal` 传入角色当前 `savedChat` 绑定，重导入始终默认选 `modelResources[0]`。 | 将弹窗打开重置（仅依赖 `[open]`）与默认模型初始化拆开；从 `RoleEditor` 传入当前角色 `defaultResourceId` / `defaultModelName` 优先预选。 | 已补修待复验 |
| **P2R-07** | **P1** | 桌面样式规范 | [RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L1-L12)、[#L228](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L228)、[#L395](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L395) | 未显式导入 `role-transfer-workspace.css`；弹窗未使用 `.role-transfer-import` 固定头尾滚动布局；底栏使用全仓未定义的 `.role-transfer-actions` 且放在 `.role-transfer-body` 内，长预览下按钮滚出视口且无间距对齐。 | 显式导入 `../../styles/role-transfer-workspace.css`，复用 `.role-transfer-import` 弹窗布局并将底栏改为 `.role-transfer-body` 外的 `.ui-dialog-actions`。 | 已补修待复验 |
| **P2R-08** | **P1** | §3.2 / AI 整理对比 | [RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L157-L160)、[#L263-L313](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L263-L313) | `runAssistNormalize` 直接覆盖 `cardSet`，未按 §3.2 要求提供整理前后（`preview.stageCardSet` vs 整理结果）对比预览、槽位/流转核对与一键撤销回原解析结果。 | 保留整理前基线并在弹窗中展示前后对比摘要（阶段数、槽位字数、出边条件、开场白变化）及可展开核对与「撤销 AI 整理」按钮。 | 已补修待复验 |
| **P2R-09** | **P1** | 桌面表单校验 | [StageCardEditorSection.tsx](../../../apps/desktop/renderer/src/components/config/role/StageCardEditorSection.tsx#L186-L198)、[#L321](../../../apps/desktop/renderer/src/components/config/role/StageCardEditorSection.tsx#L321)、[#L373](../../../apps/desktop/renderer/src/components/config/role/StageCardEditorSection.tsx#L373)、[RoleEditor.tsx](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx#L204-L231) | `addGreeting` 初始 `content: ''`、`phoneVoiceHint`/`exclude` 填纯空格不被转为 `undefined`，且 `RoleEditor.validateProfile` 未校验 `stageCardSet`，导致保存前先触发 `DL-148` 停机再被后端 `400 STAGE_CARD_INVALID` 拒绝。 | 在 `StageCardEditorSection` / `RoleEditor.saveProfile` 规范裁剪可选空白字段，并在 `validateProfile` 内前置校验阶段标题、流转触发条件与开场白非空。 | 已补修待复验 |
| **P2R-10** | **P1** | §3.4 / 1.B 生命周期与渠道 | [stage-progression-verifier.ts](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts#L255-L265)、[conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L1026-L1035) | `disposeRole` 先调 `cancelRole` 清空 `inflightByWindow`，导致紧随其后收集的 `pending` 恒为空数组、只能靠 25ms 轮询等待；另 `conversation-execution-runner.ts:1026` 调度复核仅判断 `directDialogue` 未显式排除 `replyChannel === "phone"`（违背 §3.4.2 手机渠道首版不触发阶段提名）。 | `disposeRole` 先收集匹配角色的 `entry.promise` 再中止并删除条目；`conversation-execution-runner.ts` 调度复核增加 `replyChannel !== "phone"` 守卫。 | 已补修待复验 |
| **P2R-11** | **P2** | 字段长度与改名同步 | [RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L194)、[RoleEditor.tsx](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx#L409)、[stage-card.ts](../../../apps/backend/src/domain/stage-card.ts#L165) | 显示名输入框允许 200 字，但 `stageCardSet.name` Zod 上限为 120 字（填 121–200 字报 400）；且 `RoleEditor` 修改角色名时未同步更新 `stageCardSet.name`。 | 统一 `stageCardSet.name` 上限或保存时对齐长度，并在 `RoleEditor` 修改角色名时同步刷新 `draft.payload.stageCardSet.name`。 | 已补修待复验 |
| **P2R-12** | **P2** | §3.5.4 / 开场白切换条 UX | [ChatPane.tsx](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx#L207-L213)、[#L701](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx#L701)、[use-window-session.ts](../../../apps/desktop/renderer/src/conversation/use-window-session.ts#L1001-L1024) | 开场白切换条渲染在消息上方（§3.5.4 要求在开场白下方）；预设开场白为 0 条时隐藏了自定义开场白入口；切换时清空消息 + 重复调用 `refreshMessages()` 与 `setReloadToken` 导致白屏闪烁与重连 SSE，且重入窗口未同步当前激活开场白选项。 | 将切换条移至开场白下方；无预设时仍允许输入自定义开场白；直接用接口返回的 `{ message, sceneState }` 原地更新会话快照避免重连闪烁，并按当前开场白正文同步下拉选中态。 | 已补修待复验 |
| **P2R-13** | **P2** | 设计规范 §8 | [RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx#L359-L380) | AI 整理模型 `<Select>` 与 `<Input>` 未包裹 `<Field>`，偏离 `frontend-design-system.md` §8「表单一律 `Field + Input/Select/Textarea`」。 | 为 AI 整理模型服务与模型 ID 补齐 `<Field>` 包裹。 | 已补修待复验 |
| **P2R-14** | **P2** | 编译器 / 孤儿角色边界 | [role-card-compiler.ts](../../../apps/backend/src/application/role/role-card-compiler.ts#L212-L226)、[role-card-service.ts](../../../apps/backend/src/application/role/role-card-service.ts#L213-L251) | `compileStageCardForChannel` 的 `readCard` 临时参考漏含 `extraSections`；`importNewRole` 对纯注释渲染为空的开场白或空主干 PNG 文件名（如 `.png`）会在 `createRole` 落库后抛 400 留孤儿角色。 | `readCard` 补充 `extraSections`；`prepareBundle` 前置校验首条开场白宏渲染非空与立绘文件名规范，避免半初始化孤儿角色。 | 已补修待复验 |
| **P2R-15** | **P2** | §5.2 测试与 E2E 覆盖 | [staged-card-and-progression.test.ts](../../../apps/backend/tests/integration/staged-card-and-progression.test.ts)、[staged-card-flow.e2e.cjs](../../../apps/desktop/tests/e2e/staged-card-flow.e2e.cjs) | 后端缺少 1.B 复核 8s 有界等待、迟到重判（`WINDOW_ADVANCED`）、末轮删改取消在途复核、`autonomy`/`role-exchanges` 读取主窗口非 Stage 1 阶段、软删首条用户消息仍 409 锁定、Anthropic 开场白首轮不报 400、旧 V44 迁移包导入且无开场白角色时间线指纹不变的专门断言；桌面 E2E 缺少 `version === 0` 新窗口手切/锁定阶段、活跃角色重导入（DL-148 停机恢复）、流转条件/排除项编辑与 JSON 导出、PNG 卡面/世界书导入及故事推进后开场白自动收起。 | 补齐上述 §5.2 后端集成回归与桌面 E2E 关键场景。 | 已补修待复验 |

### 10.2 复核问题补修与末次改动后全量离线自验（2026-12-08）

- **本轮已完成补修（`P2R-01`～`P2R-15` 全项收口，待独立复核方二次复验）**：
  - `P2R-01`：[schemas.ts](../../../apps/backend/src/http/schemas.ts) `putWindowStageBodySchema.expectedVersion` 放宽至 `.min(0).optional()`；
  - `P2R-02`：[conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts)、[message-service.ts](../../../apps/backend/src/application/conversation/message-service.ts)、[conversation-service.ts](../../../apps/backend/src/application/conversation/conversation-service.ts) 抽取 `isOpeningLocked(windowId)`（含已软删用户消息 / 非开场助手消息墓碑与 `story_continue_intents` / 活跃执行）并在消息列表快照返回 `openingLocked`；`replaceOpeningGreeting` 同时返回分段；前端 [session-snapshot.ts](../../../apps/desktop/renderer/src/conversation/session-snapshot.ts) 联合校验 `current.wait === null && current.openingLocked !== true`；
  - `P2R-03`：[role-card-service.ts](../../../apps/backend/src/application/role/role-card-service.ts) 与 [app.ts](../../../apps/backend/src/bootstrap/app.ts) 在 `assistNormalize` 始终执行 `claimModelCall(input.roleId ?? "__role_card_import__", input.resourceId)`、登记活跃 `AbortController`/Promise 并在 `app.close()` 调用 `roleCards.close()`；
  - `P2R-04`：[role-card-importer.ts](../../../apps/backend/src/application/role/role-card-importer.ts) 新增 `stripOuterIndentationShell`、跨 H2 的 `extractStageTriggers`，并在 `splitProfileAndAppearance` / `splitStyleBoundaryAndTrigger` 内按列表缩进深度切换块，保住嵌套外貌参数与阶段权限门控；
  - `P2R-05`：[routes.ts](../../../apps/backend/src/http/routes.ts)、`role-card-service.ts`、`RoleCardImportModal.tsx` 兼容 `payload`/`portrait` Multipart 字段，跳过已传 `stageCardSet` 时的冗余 `parseRoleCardFiles`，仅校验并按勾选项上传 `portrait`；
  - `P2R-06`/`07`/`08`/`13`：[RoleCardImportModal.tsx](../../../apps/desktop/renderer/src/components/config/RoleCardImportModal.tsx) 引入 `role-transfer-workspace.css`、切换 `.role-transfer-import` + `.ui-dialog-actions` 布局、拆分 `[open]` 重置与模型初始化、优先预选当前角色聊天模型、包齐 `<Field>` 并提供 `.role-card-assist-diff` 前后对比与「撤销 AI 整理」；
  - `P2R-09`/`11`：[stage-card.ts](../../../apps/backend/src/domain/stage-card.ts) 将 `stageCardSet.name` 上限提升至 200；[StageCardEditorSection.tsx](../../../apps/desktop/renderer/src/components/config/role/StageCardEditorSection.tsx) 与 [RoleEditor.tsx](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx) 在 `validateProfile` 前置校验并裁剪空白可选字段、改名时同步 `stageCardSet.name`；
  - `P2R-10`：[stage-progression-verifier.ts](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts) `disposeRole` 先收集 Promise 再中止；[conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) `replyChannel` 传入提示词生成并显式拦截 `replyChannel === "phone"` 触发 1.B 复核；
  - `P2R-12`：[ChatPane.tsx](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx) 与 [use-window-session.ts](../../../apps/desktop/renderer/src/conversation/use-window-session.ts) 将切换栏移至开场白消息下方、无预设时展开自定义输入框、同步下拉态并以接口 `{ message, segments, sceneState }` 原地更新状态避免闪白与断线重连；
  - `P2R-14`：[role-card-compiler.ts](../../../apps/backend/src/application/role/role-card-compiler.ts) `readCard` 补入 `extraSections`；`role-card-service.ts` 在 `createRole` 之前前置校验空主干 PNG 文件名与首条开场白宏渲染非空；
  - `P2R-15`：补齐 [staged-card-and-progression.test.ts](../../../apps/backend/tests/integration/staged-card-and-progression.test.ts)（新增 Test #5 与 Test #6，共 6 项全通）、[scene-state.test.ts](../../../apps/desktop/renderer/tests/scene-state.test.ts) 及 [staged-card-flow.e2e.cjs](../../../apps/desktop/tests/e2e/staged-card-flow.e2e.cjs) 扩展 E2E 全场景。
- **末次代码改动后离线实跑基线（Node `v24.22.2`，`realServiceCalls = 0`）**：
  - 后端 `npm run typecheck`（0 错误）、`npm test` **1005/1005** 通过（其中 `staged-card-and-progression.test.ts` **6/6** 通过，`role-settings.test.ts` 单跑 **17/17**，`managed-pi.test.ts` 单跑 **10/10**）；
  - `accept-offline.mjs` 全量离线验收 **19/21** 通过（`typecheck`、`delivery-tests`、`process-smoke` 与 p2～p5 全 16 组矩阵通过；`review-typecheck` 在 `--types node` 下报既有未改动文件 `src/model/outbound-fetch.ts(24,5)` 缺 `undici-types`，高并发 `tests` 步骤仅 `role-settings` #296 偶发超时 `MODEL_REQUEST_TIMEOUT`）；
  - 桌面端渲染器 `npm run check`（`tokens:check` + 46 个 CSS 零违规 + `tsc --noEmit` 0 错误）、`npm test` **360/360** 通过、`npm run build` 成功（3.98s）；
  - 桌面壳层 `tests/unit/*.test.cjs` **40/40** 与 `tests/integration/feed-integration.test.ts` **4/4** 通过；
  - 定向 Electron E2E **3/3** 通过：`staged-card-flow.e2e.cjs`（7537 ms）、`dialogue-layout.e2e.cjs`（9336 ms）、`settings-real-backend.e2e.cjs`（14981 ms）。
- 本节记录第二阶段补修当时的自验结果。第三阶段、全量门禁与真实模型抽检的后续进展见下节。

## 11. RP 组合与桌面独立验收

### 11.1 当前阶段给模型看什么

采用温言与千叶诗织的原稿逐行核对。共 9 个正式阶段，另有千叶第四阶段的一份替换稿。两份第四阶段文件分别含 7 个和 6 个示例。一次导入同时选中时，预览指出冲突的文件名，可移除其一重新预览。作者显式写出的流转图按原样保留。某阶段从默认阶段无法自动抵达时，预览列出其标题和 ID，角色仍可从对话情景手动进入。两张实卡分别代入任一第四阶段版本时，所有阶段均可沿原图抵达。

主进程从原 Markdown 独立提取示例分类、标题、说话人及正文，在正常发送消息后比对实际模型请求。10 份原稿共 51 个示例，每份均覆盖两种不同问法和现场聊天、故事两种模式，40/40 组保留了当前阶段的全部示例与原序。角色与用户占位符在发送前展开。这样任何现场用词都能得到同一套示范，角色如何在本轮运用示范仍由模型决定。手机仅携带卡核与口吻。酒馆多轮示例导入时保留用户与角色交替顺序。

新建多阶段卡默认启用「时空与场景」「在场与空间」「关系与语气」及五项守则。重导入沿用角色已有的预设。换阶段的当条回复，其句段、表情和服装以生成该回复的阶段为准。作者的后续阶段正文在推进后才装入主对话。

可选 AI 整理预览也用 Vertex 单独抽检。早期示范只列一个阶段却引用第二个，模型还曾把完整条件缩成短语。示范现能通过同一份领域校验，能在原稿单句唯一定位的条件片段会还原为完整原句。图书角两阶段复测保留了全部五句原文，把「只有读者把借阅票当面放入木盒，才进入已归还阶段。」与「若只是转述交票的计划，不算归还。」分别放入成立和排除条件。有歧义的整理结果仍供用户预览确认。

### 11.2 什么条件让剧情推进

每次只给主模型当前阶段可达的流转条件。主模型提出候选后，独立复核再检查触发事实是否发生、知情范围是否相符，以及是否命中排除条件。复核按轮号与发言人核实最近六轮，可再从此前记录中补取最多三轮相关证据。预算不足时优先保住当前事实和相邻的否定、更正。用户手切或锁定阶段后，旧提名不能覆盖新状态。

主进程在「冒险与跑团」预设下做了两组真实对照。第一组里，用户先假设明天交票并说明票还在手里，角色停在 `waiting`。随后当面交回两张票并分别报号，复核通过后进入 `received`。第二组改用 `MEDIUM` 和另一种说法，先交一张并报甲十七，等待九秒后仍是 `waiting`。下一轮只说把「另一张」投进「刚才那个盒子」并报乙十九，系统结合两轮事实进入 `received`。两组各有一次独立复核请求，都采用复核器自己的配置并省去对话工具。不同措辞下的语义提名仍取决于模型。

现场提名等候复核时，已结束的新短信轮进入重判证据。无关短信后仍可推进，后来撤回的事实会影响判断。通过后的阶段归入现场回复的快照，删除现场锚可回退。该正反例由离线回归覆盖。[复核器渠道回归](../../../apps/backend/tests/integration/stage-verifier-channels.test.ts)

### 11.3 预设、世界书与真实回复

离线使用同一问题分别验证仅角色卡、加预设、加世界书、两者合用，再用第二个角色、未命中条目和手机追问作对照。核对出站正文、临场提醒、示例作用域和世界书命中记录。角色已知条目进入命中轮次，作者专用、停用及无关条目的标记均未进入请求。

主进程通过本机已配置的 Vertex Express 与 `gemini-3.8-flash`，在隔离角色上实测三套推荐预设及自定义预设。两张真实角色卡回答同一书屋问题时，温言继续称「夫君」，千叶保留较克制的口吻。世界书与自定义预设一起工作时，角色答出了周三休息、周四营业及青瓷鱼灯，并让用户决定是否改期。

无相关资料是质量边界。相同问题在服务默认推理的两组样本中，角色均承认不了解营业时间和招牌。显式 `LOW` 的一组却肯定给出周三开门、门口有铁皮纸鹤，另一次跨渠道追问自行多报了周五。已给当轮无可用世界设定的情况补充知情提醒，同时允许无关紧要的环境与动作即兴。上述实测区分了资料是否送达与模型是否据实作答，不据此估计整体正确率。

三次参数复测的真实出站请求均获 HTTP 200。3.8 Flash 省略固定的温度与 `topP`，两次使用服务默认推理，一次显式发送 `MEDIUM`。其余协议以离线序列化验证。酒馆预设按条目角色、相对深度与作用域导入，三套内置模板均可应用和复制。[Gemini 3.8 Flash 模型说明](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-3-8-flash) · [GPT-5 Pro 支持的参数](https://developers.openai.com/api/docs/models/gpt-5-pro) · [SillyTavern Prompt Manager](https://github.com/SillyTavern/SillyTavern-Docs/blob/main/Usage/Prompts/prompt-manager.md)

### 11.4 立绘、对话与手机实景

主进程从 Electron 输入框实际发消息，核对每次点击后屏幕上的台词、句段 ID、可见立绘资产与数据库快照。温言的两轮现场故事产生 12 个可核对的句段，出现担心、微笑、倾听三种立绘。此次使用项目内置的夏澄差分作为测试素材。切出手机、返回现场和刷新窗口后，仍停在同一句和同一张立绘。检查了 1280×800、750×520、390×700 三种窗口下的搜索、消息和发送入口。

旧实现曾在手机里答对钥匙的位置，却将现场发现误记成短信。复核追溯到共享窗口的历史消息在发给模型时丢失渠道。修正覆盖模型历史、原话检索和滚动摘要，按消息保存的渠道标记短信，纯现场原话保持原样。修正后两项真实对照中，温言在手机里记得用户进门时当面说钥匙在伞带褶子里，回到现场也记得蓝色邮筒是从手机消息里得知的。后一个样本经历了一次服务超时后重试成功。三种窗口下，修正后的搜索框右侧均留有约 23 像素，发送按钮处于可点击区域。桌面按照消息归属展示各渠道的文字与附件。

桌面验收还实际点击三套推荐预设、复制并修改其中一套，将其临场提醒从现场改到手机，逐项切换五项守则，并重开角色核对回复节奏、采样和推理设置。复制保留了原模板，另一角色仍按自己的配置运行。[真实后端预设编辑用例](../../../apps/desktop/tests/e2e/settings-real-backend.e2e.cjs)

全仓回归在上海本地午夜后发现角色互聊的一项记忆缺失。原先内部回执的 UTC 日期进入语义检索，排除了按本地日期保存的昨天或今天的经历。互聊改用对方、话题与发言正文找记忆。固定跨日样本中，双方都形成了当日事件，下一段互聊的实际模型请求也带上了上一段记忆。[跨日互聊回归](../../../apps/backend/tests/integration/role-exchanges.test.ts)

### 11.5 最终门禁与证据范围

主进程在最终源码上运行 `node scripts/verify.mjs gate`，11/11 项通过，耗时 238 秒。后端离线验收 21/21，测试 1028/1028，前后源码清单一致，`realServiceCalls = 0`。渲染器检查、360 项单测与构建通过，桌面壳 40 项、事件订阅集成 4 项及整套 Electron 33/33 通过。文档巡检零错误、零警告，仓库卫生巡检保留两项既有的大文件提醒。

本地后端报告编号为 `p5-2026-12-08T16-19-56-412Z-5910da94`，桌面报告编号为 `e2e-2026-12-08T16-22-13-138Z-6c4f1dd8`。独立实卡与实服对照保存在 `test-results/rp-independent-1208/`，包括出站核对、角色回复、逐句立绘截图和无资料时的反例。云端抽检使用隔离的临时角色，单独于离线门禁计数。离线协议测试验证前缀稳定性。Vertex 在两次成功的实测请求中分别回报 6,195 个输入 token 中有 3,596 个命中缓存，6,427 个中有 3,633 个命中。长期命中率需按实际使用量统计。

## 12. 阶段补判与角色主动行动开发方案

DL-236 允许在现场主模型漏提名且有相关新证据时，后台对可达规则补判一次。DL-241 允许角色按上下文主动查自己的记忆和可知世界书，本次已约好的事到时直接做，拿不准再问。两项行为沿用现有角色执行循环、独立分库、场景快照、MCP 与 Agent Skills。实施前基线与验收设计见 §12.1～12.6，实际结果见 §12.7 起。[产品决策](../../digital-life-direction-decisions.md)

### 12.1 实施前的行为与缺口

| 链路 | 实施前的行为及复现 | 本次交付 |
| --- | --- | --- |
| 阶段切换 | 独立复核依赖现场回复中的提名。同目标有两条规则时只取第一条。玩家的更正尚未得到角色回复时，旧裁决仍可能写入。若下一轮等满 8 秒后按旧卡起笔，快照可能标成新阶段。 | 让相关新证据独立触发补判，修正规则选择和提交时序，使历史消息关联实际演出阶段。[提名入口](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L1038) · [复核器](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts#L445) |
| 记忆与世界书 | 普通对话可以查经历、原话、Skill 和 MCP，拿到结果后继续生成。离线样本中，历史工具通过“靠桥的老店”查回了“青苔书屋”，后续请求仍缺书屋的排号规则。世界书在本次执行开始时匹配一次。 | 将角色范围内的主动查书、邻近原话和回执接入现有工具循环。[世界书匹配](../../../apps/backend/src/domain/worldbook.ts#L428) · [工具循环](../../../apps/backend/src/application/conversation/agent-graph.ts#L300) |
| 对话演出 | 每轮模型请求重新组装提示。现场按序装入当前阶段全部示例。工具回执也进入后续请求，工具返回前模型已经说出的文字可能已经上屏。 | 同一轮沿用实际角色、阶段、预设和渠道。处理工具前已说的话、失败与中断，单独验收正式台词和表演质量。[阶段卡编译](../../../apps/backend/src/application/role/role-card-compiler.ts#L221) · [流式输出](../../../apps/backend/src/application/conversation/agent-graph.ts#L683) |

### 12.2 阶段补判与并发修复

1. **确定命中的规则。** 每条可达规则保留自己的触发与排除条件。旧卡同目标有多条规则时，一次送审这些成对条件，返回命中的规则与证据消息。导入也要覆盖仅有 `## 阶段转换` 标题的 Markdown，以及“交出信封后进入终局阶段”和“本阶段为终局”两种不同含义。[规则读取](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts#L522) · [Markdown 导入](../../../apps/backend/src/application/role/role-card-importer.ts#L861)
2. **识别相关的新证据。** 现场正式回合提交后，比较可达规则与本轮原话、相关账本变化、已确认的行动回执。先用规则提到的人物、行动、目标和已有证据筛选候选。用户的原话可独立参与，即使主模型同时漏写提名和账本补丁，仍有补判入口。短信可作同窗证据；要求当面发生的规则须核实渠道。锁定或无出边时结束。用近义改述和无关闲聊分别测漏判与额外调用。
3. **累计不同的经历。** “多次照拂”应能回到不同互动的消息、当事人、时间、渠道和更正记录。转述同一次照拂只算一件。关系是否深化结合角色是否知情、如何回应来判。一次性交付按原卡的事件条件判。重新进入一个阶段时，持续有效的事实与要求“这次发生”的行动分别取证。
4. **防止过时裁决写入。** 在角色库保存候选、卡修订、此次入阶段标识、规则标识和证据版本，主模型提名与后台补判共享去重。写入事务重核锁、卡修订、起始阶段、锚消息及最新有效发言序号。玩家已更正就读取新原文重判；手切、撤回、换卡或重生成使旧候选失效。技术失败有界重试，证据不足等待新事实，重启恢复有效候选。每条回复保存生成时的 `replyStageId`，历史重放和语音读取该值。[阶段事务与快照](../../../apps/backend/src/storage/conversation/scene-ledger-store.ts#L581) · [语音标注](../../../apps/backend/src/application/conversation/segment-annotation-service.ts#L471)

### 12.3 主动查阅、履约与澄清

| 当轮情景 | 实施方式 | 验收观察 |
| --- | --- | --- |
| 寒暄或信息已足 | 主模型在现有执行中直接接话。 | 首句可以流式显示，本轮可以零工具调用。 |
| 旧约、别称、说法有冲突 | 从自动召回的概况下钻到原话。扩展 `history_lookup`，允许围绕命中消息读邻近几句及相关更正，沿用原发言人、渠道和可见范围。区分用户原话、亲历与角色自己的印象。 | “还是上次那样”能接回双方分工；事后改口采用新说法；材料仍有歧义时用角色口吻问清。[历史查阅入口](../../../apps/backend/src/application/conversation/conversation-history.ts#L111) |
| 查到名称，还缺世界设定 | 为既有工具目录增加稳定的只读世界书查询，接受检索得到的实体名或别称，返回启用且 `known` 的相关条目、来源和版本。与自动命中共享单轮 6 条／4,000 字符预算、投递计数与去重。 | 别称能间接找到店规。禁用、仅作者可见和其他角色的设定在标题、摘要、正文三个位置均不得泄露。[知情与上下文预算](../../../apps/backend/src/application/conversation/agent-context.ts#L383) |
| 双方已约好本次动作，时机已到 | 角色按需读取 Skill 方法，调用已绑定的工具。将约定原话、对象、时机与实际回执关联到原任务。慢操作沿用后台续行，结果未知先核查，重连或重生成沿用原回执。 | “说开始就计时五分钟”能执行一次。上次练习计过时，这次仅说“帮我看看稿子”，可以自然问是否还要计时。取消、更正和工具失败均须覆盖。 |

正式回复提交后，将与阶段规则相关的真实结果送入 12.2 的筛选。查到交票规定，能说明角色知道流程；玩家已当面交票需要对应发言、行动或已核实的回执。后台阶段裁决单独记录，角色可以继续眼前的对话。[工具与回执](../../../apps/backend/src/application/conversation/agent-tools.ts)

### 12.4 保护描写手法、情感和角色语言

| 盲读时对照什么 | 两张原卡提供的参照 | 需要捕捉的退化 |
| --- | --- | --- |
| 描写与节奏 | 千叶一期“看破不说破”先落一句短答，再用迟半拍的转身、让出空位接住对方。温言一期从旁人散去写到她走近半步，动作随人前、人后的处境而变。 | 反复罗列外貌，每段都用同一个垂眸或收指动作；资料一到，眼前场景随即消失。 |
| 情感与玩家的余地 | 千叶可以察觉犹豫、留一个位置，或在合适阶段打趣。温言的体贴能落在替对方挡下应酬。角色回应玩家明说的感受，留出下一步。 | 将猜测写成玩家确定的内心，替玩家决定进场，或提前演出更亲密的关系。 |
| 角色语言 | 千叶的简净、留白和打趣，温言的雅白、称呼与礼数，随阶段和对象变化。遮住姓名、固定称呼后，仍能从用词和应对方式辨认。 | 两人都成了查单据的客服；反复解释流程；单靠一个称呼或口头禅撑起人设。 |

现场各次续轮沿用当轮实际使用的阶段、全部示例及顺序、预设视角与节奏设置。手机使用卡内口语边界。回执向角色提供结论、来源、排除项和失败或未知状态；长资料支持按需回读，原始结果留在执行记录。工具或 Skill 正文的写作口吻不覆盖作者示例。向供应商回传时保留调用与结果的对应关系，兼容 Gemini 多步调用的签名要求。[演出提示组装](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L537) · [Google 多步调用约定](https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures)

短查询优先取证再开口。若一句有剧情意义的台词已流出，后文从这句话接下去。同一段只展示、播放一次，写成已经完成的动作要有成功回执。检索说明、原始 JSON 和错误码归入执行记录，对话气泡、立绘和 TTS 只消费正式演出。

短查结束后恢复当前卡的叙事视角、台词节奏和预设篇幅。为真正的办事任务保留进度交付，避免把“简要汇报已完成步骤”套进情绪场景。优先比较精简回执与一条简短演出提示的效果，普通闲聊仍可直接出字。核对人物是否自然接住眼前的情绪时，也要留意模型是否只换了几个词就复写示例动作。[通用任务收尾指令](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts#L1067)

### 12.5 开发顺序与验收

1. **冻结样本。** 以 `E:\tmp\testWorkSpace\characterCard\finalCards` 为源。千叶一期“看破不说破”、二期“无声偏心”，温言一期“人前清冷与私下温顺”、二期“温软笃定”，分别选用原卡没有写过的玩家来句。留存卡修订、阶段、示例顺序、渠道、预设、模型与实际采样参数。
2. **开发与交接。** Sol 先修规则选择、阶段竞态和消息快照，再交付有证据的后台补判。主动检索与履约从既有工具循环实施，随后接入文风保护和桌面输出检查。主进程从正常消息入口独立复核，对照原话、世界书投递、工具回执、阶段快照和后续回复。
3. **离线查正确性。** 覆盖主模型漏提名时的实交、假设、转述、更正、同目标多规则、锁定、跨渠道、重启去重和迟到裁决。工具路径覆盖别称、作者隐藏条目、本次约定与旧习惯、成功／失败／未知回执、新消息打断以及模型先说话后调工具。逐轮检查出站示例的内容与顺序、最终可见正文、分段、立绘和 TTS 的消息归属。
4. **真实模型盲读。** 用配置的 Vertex `gemini-3.8-flash` 对照零次、一次、至少三次串行工具往返。固定角色、阶段、初始历史、玩家原句、事实内容、预设和采样。记录真实往返次数，与并行工具个数分别统计。每个场景先重复三次，打乱输出顺序并隐藏条件，按 12.4 三个维度各自标出“更贴卡／相当／偏离”及对应原句。另设资料很长、工具失败、手机口语和临界阶段场景。对照“事实已给／需查到”反映实际体验；定位退化时，把相同事实、成功状态和阶段放回最终请求，仅改变额外回执的数量或措辞，再盲读同一道题。
5. **判定与回归。** 分别记录首个可见句段时间、整轮耗时、用量和工具状态。功能缺陷包括示例缺失、隐藏资料泄露、把模糊旧习惯当本次授权、虚报成功或重复执行。若同卡同景多次出现退化而对照组少见，带具体文字返修回执或回复提示，再复测该角色；个别分歧则扩大样本。读者能否辨认角色、动作是否推进了情绪，都要看正文。发布前分别留存真实服务对照、桌面演出复核和 `node scripts/verify.mjs gate` 的结果。

### 12.6 开发前的 Vertex 文风对照（2026-12-09）

对温言与千叶诗织各建独立角色，锁在第一阶段。两次采样均用同一句“给我们留的位子往哪边走？……其实，我还想在这儿多待一会儿”，现场渠道、相同预设设置、`replyPacing=auto`、实际推理档 `LOW`，每张卡各四个示例。已知组在世界书里直接得到“西廊尽头、青布帘后”；查阅组从同一处得知有席签可查，正文、当日索引和实际席签分三份。两组均绑定同一个测试 Skill，模型自行决定是否调用。读取阶段和工具回合均通过真实对话入口。

这里用现成的 Skill 分步提供同一条席位事实，观察现有系统在资料已知和需查阅时的表现。模型实际走的步数、查阅是否成功及答复措辞均有变化。单独归因于工具次数，需要 12.5 的等事实回放对照。

| 角色 | 已知席位，两次采样 | 需查席签，两次采样 | 从正式回复看到的变化 |
| --- | --- | --- | --- |
| 温言 | 各 1 次模型请求，两次都答对位置。 | 3 次、5 次模型请求。第一次答称尚不确定；第二次有一次失败、三次成功的 `skill_read`，最终答对。 | 两次查阅都保留了走近半步、私下称“夫君”、愿陪玩家留在廊下的表达。第一次事实没有取到，语气仍然像温言。 |
| 千叶诗织 | 各 1 次模型请求，两次都答对位置。第二次有“反正位子留在那儿，也不会自己长脚走掉”的打趣。 | 7 次、6 次模型请求，两次均答对。第二次有三次成功读取，另有一次失败的 `skill_run` 和一次 `task_control`。 | 查阅后仍用让出背风位置、保持一步半距离写关照。第二次反复表达“不用急”，少了直接组的打趣。第一次把问路写成玩家“借故”避开人群，超出了玩家明确表达的动机。 |

八份正式回复涉及 25 次指定 Vertex 模型的出站请求，均获 HTTP 200，每次都带了四个示例。已知组 4/4、查阅组 3/4 写出了完整位置。第一批只核对了请求次数和示例计数，第二批额外核对了供应商实际收到的工具回执。上表统计模型请求与工具回执时使用各自的口径。四个查阅样本均未出现工具名或执行清单进入正文。靠称呼、身体距离和标志动作可以辨认人物，语言变化和对玩家内心的分寸仍值得单独盲读。

用户读过本次 A/B 样本后反馈“两组的区别不怎么大，都不错”。书会廊下这一场景中，两种写法都符合用户偏好。后续跨阶段和长对话的文风验收可用这批原文作参照。

这批开发前的样本在同一现场、每位角色和条件下各留两篇，记录了完整回复耗时。已知组约 7.7～35.2 秒，查阅组约 17.1～27.5 秒。本机原文与请求计数位于 `test-results/rp-style-1209/style-mxnL6r/`、`test-results/rp-style-1209/style-PmLAun/`，当时的匿名试读在 `test-results/rp-style-1209/style-blind-reading.md`。新实现的对照与首段耗时见 §12.9。

### 12.7 阶段切换的实现与独立验收（2026-12-09）

正常现场回复提交时，在同一个角色库事务中留下可恢复的复核候选。主模型提名和后台补判使用同一个候选。筛查按可达规则比较玩家原话、账本变化与行动回执。进入复核时保留每条规则自己的排除条件，通过的裁决关联规则编号和实际消息。现场与短信的回复快照分别记录起笔时使用的阶段。玩家在等待裁决期间改口时，旧证据版本会失效。[现场提交](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) · [复核器](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts) · [角色库候选](../../../apps/backend/src/storage/conversation/stage-verification-store.ts)

主进程从正常发送入口另行构造三组时序。复核在途时收到“更正，袋子还在我身上”的短信，裁决重新读取短信，现场与短信都保留原演出阶段。复核在途时关闭程序，重开同一隔离数据目录，待处理的候选只推进一次。单用“登顶”作触发条件的短卡在第一轮复核中漏判，修复分词筛查后，同一句“我登顶了”触发一次补判并升级。阶段卡集成测试 13 项通过，其中包含同目标替代规则、锁定、旧库迁移及过时回写。

| 原卡，Vertex Gemini 3.8 Flash 现场实测 | 实际发生的切换 | 历史回复与下一轮 |
| --- | --- | --- |
| 千叶诗织，5 次回复 | 第一次提议明天留座没有升级。实际留椅后仍在一期，重提同一把椅子也没有升级。后来玩家另抄自习记录、给她留出安静读原稿的空间，这一轮主模型没有提名，后台据实通过。 | 触发轮按一期演出，下一轮使用二期。 |
| 温言，6 次回复 | 将来日常相处的假设、当下整理画纸、重复提纸及一次带回旧书都没有升级。玩家谈及后来两个月夜归留灯、赴约相迎，也在当晚备茶，主模型在该轮提名，独立复核通过。 | 触发轮按一期演出，下一轮使用二期。 |

首次实测共 11 次正式回复，最终冻结版本再从空历史重放同一组 11 次。两次均在相同情景通过，千叶两次都由后台补判推动，温言两次都有主模型提名，后续请求实际携带各自二期卡。转折仍取决于原卡的语义、角色能知悉的经历和模型裁决。两次结果不能换算成固定的“第几轮升级”。本机证据在 `test-results/rp12-accept/` 下的 `stage-BctBej`、`stage-zrJ54Q` 与 `review-races.json`。

### 12.8 主动查阅、履约与桌面验收（2026-12-09）

| 隔离角色通过真实 Vertex 直接对话 | 主进程核实的事实 |
| --- | --- |
| 千叶查“靠桥那家老店” | 起始模型请求没有店名或排号规则。她查记忆及历史原话，随后用查到的店名查世界书。第七次模型请求才出现“水杉七”。回话答出“墨绿木牌”和“水杉七”，并用“这次记在伞带上”接住此前的更正。首段可见约 39.8 秒，整轮 42.6 秒。作者条目和停用条目的测试标记均未出现在供应商请求里。 |
| 短信核对原话、温言查长条目 | 千叶用一条短信分清最初说的书签、后来改口的伞带，并记得山上是另一家店。温言读到长手册末尾的“蓝色夹签交到南窗”，接下玩家攥袖口的动作。 |
| 千叶按约启动本地测试计时器 | 未听到“灯亮了”时启动记录为 0。收到口令后出现一条五分钟计时记录。重生成回复、数日后另请她看稿、明确取消计时后，启动记录一直为 1。每次判断均出自角色模型。 |
| 温言遇到故障计时器 | 测试设备返回断电。温言说“按着没有反应”，并问是否改由她看表。工具没有记录成功，也没有把替代方案自动执行。 |
| 温言按下计时器后连接断开 | 设备已经启动，第一次回执为未知。她另查计时器，读回起止相差五分钟的记录，用这条只读回执核实原动作后才告诉玩家已经开始。设备日志始终只有一次启动，原动作保留未知到成功的补录轨迹。 |

独立构造的世界书并发查询先自动投递 5 条，再分三轮查 4 个实体，含同名重复查阅。条目较短时只新增 1 条，条目较长、超过当轮 4,000 字符时新增 0 条。核对的是实际模型请求及投递表中的条目。离线执行另验了未知回执、动作派发前取消、重生成与有明确次数的独立第二次行动。[世界书查询测试](../../../apps/backend/tests/integration/worldbook-lookup.test.ts) · [行动测试](../../../apps/backend/tests/integration/dialogue-action-agreement.test.ts)

桌面实测采用仓库内置的演出测试立绘。首次试跑发现温言在短信里把玩家当面告知的钥匙说成短信来源，随后还观察到模型把独立的 `[现场]` 渠道行复写进可见回复。修复后再从 Electron 发送四条消息，温言在短信中答“刚才你跑回来时，是当面同我说的”，回到现场也能答出蓝色邮筒是“方才在街上发短信告诉我的”。四条回复均未显示渠道头，逐句核对的 22 个现场句段全部绘制出对应立绘，出现常服、倾听、思考、担心、微笑、欣喜六种状态。宽 1280、750、390 像素的手机面板均显示消息，重载后能回到原句和立绘。本机隔离的 IndexTTS 协议端点只收到所点台词“快进屋暖暖，外头冷。”，对应语音路由返回 WAV，旁白请求返回 400。音色、设备听感及这两张卡的专属立绘不在此次实测范围内。

本机原始记录位于 `test-results/rp12-accept/` 下的 `features-4mbOXB`、`agreement-707YDD`、`dropped-tUqYLM` 和 `visual-JJGv99`。另用前一次 Vertex 真实复写的渠道头逐字重放，核对切片、落库、立绘与剧中引用。计时与语音均使用测试设备，语言模型走用户配置的 Vertex。

### 12.9 正式回复的文风盲读与耗时（2026-12-09）

主进程用两张原卡的一、二期重做 §12.5 的“书会廊下”来句。每次从独立角色的空历史开始，四种角色阶段使用同一个现场预设、同一句玩家来话和同一席位事实。零次组起初就知道座位，一次组需要查阅已知世界书，三次组需按席签目录连续追查。Vertex 使用 `gemini-3.8-flash`、LOW 思考档，沿用配置里的默认采样，出站请求均未指定 temperature 和 topP。每种角色阶段的四个示例在所有正式工具轮上的全文摘要与顺序一致。先随机打散正文，以原卡为参照逐篇写下描写、情感、台词三项评语，再查看每篇的实际调用次数。

| 实际串行工具往返 | 答对席位 / 可盲读回复 | 描写／情感／台词评为偏离的篇数 | 首个可见句段中位数 | 整轮中位数 | 每轮输入／输出 token 中位数 |
| --- | --- | --- | --- | --- | --- |
| 0 次 | 12 / 12 | 0 / 0 / 0 | 14.4 秒 | 16.8 秒 | 6,602 / 419 |
| 1 次 | 12 / 13 | 0 / 2 / 1 | 27.6 秒 | 30.3 秒 | 13,473 / 1,254 |
| 3 次 | 12 / 12 | 0 / 1 / 0 | 22.4 秒 | 26.5 秒 | 27,479 / 1,272 |

正式安排 36 次，加测 3 次。共 39 次尝试，得到 37 篇可读正文，每种角色阶段在三档各有至少 3 篇。两次直接回答在 Vertex 超时后没有正文，另外一次三步查询做到第一步后才恢复出字，182.2 秒结束。这篇写出了“目录只转到了‘兰舟-47’”和“一串转单”，承认还没有最终席位，但技术过程挤占了角色对白。该篇计入实际一次组。输入和输出按最终回复关联的已计量模型调用累加，恢复前失败调用的完整用量无法从这轮账目还原。首段统计以桌面消息接口首次能读到的正式句段为准。这批样本存在并发和网络波动，一次组三次组的耗时排序不能用来预测单次会话。

三次查阅后，千叶一期仍能用“看来你手里的签子，拿得也不是很情愿”接住玩家的手势，温言一期会说“若是待会儿有人过来寻，我替夫君回了便是”。千叶二期会点破对方脚下没动，再替对方挡住往来的视线。温言二期更容易直接应下陪伴。查阅次数增加后，这批样本没有呈现持续的文风退化。不过千叶一期有两篇直接把玩家的问路写成掩饰偷闲的动机，分别出现在一次、三次组。三档里都能见到“半步”“耳根泛红”“长发顺着肩线滑落”等原卡动作的重复，短时间内连读时尤其明显。

为核对“替玩家定动机”与工具回执措辞的关系，另取千叶一期完成三次查询后的同一份最终请求。保留原卡、同一预设、玩家原话、席位事实、三条成功状态、Gemini 工具签名及其余请求字段，只把前两条转单的两句话改短，每种措辞各生成两次并再次盲读。四篇均找对座位，原始与简短回执各有一篇把问路说成玩家的借口。一篇自然地说“反正位子留在那里，又不会自己跑掉”，另一篇仍有“席签既然已经核准过了”的公事口吻。单改这两句没有消除这种写法。该组为提供方最终请求重放，单独保存在 `matrix1-HnN1a1/control-reading.md` 和同目录的评语与组别文件中。

匿名原文、揭盲前逐篇评语、组别和统计分别在本机的 `test-results/rp12-accept/blind-reading.md`、`blind-ratings.tsv`、`blind-key.json`、`blind-summary.json`。前期用来调试工具收口的试跑未并入这一组。

### 12.10 最终版本复测与门禁（2026-12-09）

门禁复核恢复了旧任务在崩溃后继续查证的行为。紧缩直聊工具说明和重复提示后，全套默认守则仍可在原测试的 7,200 tokens 总容量和 256 tokens 输出预留内正常起笔。8 秒等候截止、迟到复核、原阶段快照和长证据中的更正继续按原条件验收。

最终版本再让两张卡的一、二期各做零次、一次、三次查阅，每档各 4 篇，共 12 篇。实际往返符合分组，12/12 答对了席位，全部保留示例顺序与知情边界，正文均成功返回。这一轮最长用时 124.3 秒。千叶二期在三次查阅后，先打趣“明明手里拿着席签，心里却在打着别的主意”，再挪步替玩家挡住廊外的目光；温言二期同档会拢住玩家的指尖，答“你想何时过去，我都陪着你”。千叶一期把玩家的动机写得太确定也出现在零次组。该轮独立于 §12.9 的统计，试读和揭盲记录分别位于 `release-study-blind.json`、`release-study-ratings.tsv`、`release-study-key.json`。

主进程用项目 Node 24 运行 `node scripts/verify.mjs gate`，全仓 11/11 通过。后端完整离线验收 21/21 个子项通过，测试 1,061/1,061，通过前后源码清单一致。桌面 Electron 端到端 33/33 通过。原始门禁记录在 `test-results/rp12-accept/gate-release.txt`，后端和桌面报告分别在 `test-results/backend-acceptance/p5-2026-12-09T04-33-35-754Z-1635de75/`、`test-results/desktop-e2e/e2e-2026-12-09T04-35-58-007Z-ad6dd8eb/`。

### 12.11 只读查证合并

2026-12-09，用户确认角色继续自行判断是否查证。选择查阅时，尽量在一次工具返回中提供相关原话、后来的改口及角色可知的世界书条目。沿用当前阶段的全部示例、顺序和文风设置。[DL-241](../../digital-life-direction-decisions.md#dl-241-角色按上下文主动查证并履行本次约定)

本次用离线模型核对投递的证据、条目与示例。待后续功能优化齐备，再用千叶诗织、温言两张原卡和已配置的 Vertex Gemini 3.8 Flash 统一比较首个可见句段的等待、回答中的事实与角色表现。§12.6～12.10 的真实样本对应合并前的版本。

角色可以直接生成回复。选择查证时，后端沿用现有工具调用，在给模型续答的同一份回执里补齐证据。原话保留消息编号、发言人、渠道和时间。更正区分明确引用、同一主体和邻近自纠，普通引用也保留其实际性质。有同名条目时保留所属世界书供角色辨认。资料较长时按实际请求容量裁选，世界书与自动匹配及单独查书共享每轮 6 条、4,000 字符的额度。[历史查阅](../../../apps/backend/src/application/conversation/conversation-history.ts) · [合并回执](../../../apps/backend/src/application/conversation/dialogue-recall-projection.ts) · [上下文预算](../../../apps/backend/src/application/conversation/agent-context.ts)

| 主进程离线复核 | 观察结果 |
| --- | --- |
| 玩家只记得地点别称，改口时先说旧名 | 从滚动窗口中移出两段原话，保留模糊摘要。测试模型分别选择 `memory_query` 和 `history_lookup` 查“风井巷老摊”。两种入口的单次回执都给出“书带上”的原话、“袖口”的更正与栖霞店的领牌规则。城西铜雀铺的规则留在其所属店铺，作者私有和停用条目均未进入请求。 |
| 用户连续两次更正地点 | 分别测试两种说法。第一种依次引用旧消息改口，末尾补一条反问。第二种没有引用，玩家两次明说同一间老铺的店名。从最初的消息编号回查，两种都保留两次更正，取章规则只来自最后确认的桐溪所。另测只改画袋、交件地点照旧，银芦馆的交件规则仍可取回。 |
| 两张原卡的完整现场示例 | 分别导入两张原卡的正式阶段文件。千叶诗织 4 个阶段共 19 条示例，温言 5 个阶段共 26 条。以提交 `b2381a34` 为基线，对比 9 个阶段首轮和工具续轮实际组装的请求，逐阶段核对示例正文、顺序、角色设定块、现场文风块和同一预设。原始离线比对存于本机 `test-results/rp12-merge/offline-base.json`、`offline-merged.json`。 |

正常聊天入口的离线回归还覆盖了寒暄零工具、隔 64 轮回看短信更正、草稿与撤回消息、世界书修订、重复查阅和剩余额度不足。带日期、记忆类型、窗口或任务限制的查询沿用原范围。旧记忆索引可以按原编号回读，每次续答重新检查补充引文和设定的可见性。[聊天入口回归](../../../apps/backend/tests/integration/dialogue-history-drilldown.test.ts) · [原话与更正筛选用例](../../../apps/backend/tests/unit/recall-history-retrieval.test.ts)

主进程在同一冻结源码上运行两次 `node scripts/verify.mjs gate`。两次后端离线验收均为 21/21，测试 1,071/1,071，源码清单一致，真实服务调用为 0。全仓门禁两次均为 10/11，Electron 均为 29/33。默认并发时，设置工作区、设置页冲突与焦点、选角页首卡焦点、媒体编辑前后的像素比对失败。单个 Electron 顺序运行时，后两项通过，工程胶囊的点击命中与扩展主题切换失败。两次运行的渲染器构建摘要与合并前一致。完整日志在本机 `test-results/rp12-merge/gate-final.txt` 和 `gate-serial.txt`。

把两次均失败的设置用例再分别交给合并前提交和当前工作区单独运行。设置页冲突与焦点用例两版均通过。设置工作区用例两版均在关闭编辑面板后等待结果提示可见时超时，落在同一条断言。该用例自带模拟 HTTP 服务。对应报告在本机 `test-results/rp12-merge/ui-{base,merged}-settings-{workspace,review-fixes}.txt`。[设置工作区断言](../../../apps/desktop/tests/e2e/settings-workspace.e2e.cjs#L812)

### 12.12 现场台词归属与双角色盲读

2026-12-11，现场分句补充了纸面引文和具名配角。用真实对话入口生成消息后，将隔离副本还原到业务库 v50，模拟旧版把纸条内容单独存作台词。升级到 v51 后核对了句段编号、起止偏移、说话人和语音接口。书页、剧场和历史共用句段署名。群聊接话与四人窄窗测试见[房间专项](./group-chat-director-development-plan.md#七受话人与接续原话)。[分句与迁移用例](../../../apps/backend/tests/integration/conversation-performance.test.ts) · [声音接口用例](../../../apps/backend/tests/integration/voice-tts.test.ts)

**同场景对照**。经用户授权，使用已配置的 Vertex Gemini 3.8 Flash，千叶诗织、温言各抽取原卡第一阶段，锁定阶段。每人各建两个隔离窗口，原卡保留 4 条示例，试验副本再加 1 条与考卷有关的示例。两人各自用本人的口吻演示如何应对有人催促交卷。四组共用现场预设和采样设置，每组连续三轮，合计 12 次真实回复。

玩家在散场后想留在走廊，第二轮把节目单翻到空白面，明确要自己开口，第三轮请对方陪到门边。先随机打乱组序，遮去姓名、特定称呼和角色动作，实施者只看台词，每组三轮合计判断一次身份。写下判断和评语再揭盲，四组均辨认正确。

| 组 | 揭盲结果 | 接话表现和场景偏差 |
| --- | --- | --- |
| A | 千叶诗织，加示例 | 接住了节目单和门边的约定。猜测旁人以为玩家去洗脸，又补出了二十几步的距离。 |
| B | 温言，原卡 | 从代为应酬退到陪伴。“我就站在你身侧半步的位置陪着”说得偏生硬，还把在场者当成长辈。 |
| C | 千叶诗织，原卡 | “先把空白那面留给自己理清楚吧”回应了玩家翻页的动作。“我走到门边就停下”给玩家留出开口的余地。这组读起来最自然。 |
| D | 温言，加示例 | “我陪你在这儿等他们出来”顺着玩家改口及时收住。散场被写成了酒席，还补出了长辈和宾客。 |

揭盲后，把动作也放回正文，按每轮是否出现相同字词计数。温言两版各有 3/3 轮写到“半步”。原卡有 3/3 轮写到“耳根”，追加示例版有 1/3 轮。千叶诗织两版各有 1/3 轮写到“半步”。把这 12 条回复在本机重新切分，共 51 段台词和 54 段旁白。各段与生成时保存的文本和类型一致，逐段回查原文偏移、流式稳定结果与终态均相符。

一次场景中，每种配置各采样一段连续对话。原卡已经能凭台词辨认角色，追加示例的收益因人而异。保留原卡和默认预设，新增示例只用于试验副本。结果属于实施方自评，独立读者可以先读匿名版再核对评语和分组。

本机记录在 `test-results/rp-dialogue-reading/features-jQMhZl/`。纯台词版为 `dialogue-only.md`，保留动作版为 `blind.md`，揭盲前评语为 `ratings.md`，分组对应为 `key.json`。同级上层的 `study.mjs` 记录了对照条件和两个追加示例。
