# 对话上下文底座、统一规范多阶段角色卡与系统级预设开发计划

2026-12-07 · 本文档为 **DL-235（修订）、DL-236（修订）、DL-238（修订）、DL-239、DL-240** 的唯一权威工程开发计划。已完成的 `DL-238`（台本展现）与 `DL-237`（四态着装）实施及复核记录归档于 [attire-and-dialogue-format-record.md](./attire-and-dialogue-format-record.md)；原单卡 YAML 三槽旧方案已作废删除。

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
| `temperature` | 透传；对 `o1/o3/o4/gpt-5/deepseek-reasoner` 及思考启用态自动跳过；`zai` 钳位 `(0, 1]`、`mimo` 钳位 `[0, 1.5]` | 透传；推理启用且模型禁采样时跳过 | 透传；**启用 `thinking` 时跳过** | 合并入 `generationConfig.temperature` |
| `topP` | 透传；**推理禁采样模型同步跳过 `top_p`** | 透传；**推理禁采样模型同步跳过 `top_p`** | **启用 `thinking` 时跳过**；未启 thinking 且同时设了 `temperature` 时**始终省略 `top_p`**（防 Claude 4.x 报 400） | 合并入 `generationConfig.topP` |
| `frequencyPenalty` / `presencePenalty` | 透传；**`zai` 静默忽略** | **静默忽略**（Responses API 不支持，传即 400） | **静默忽略**（Anthropic 不支持） | **静默忽略**（Vertex v1 严格 protobuf 易 400） |
| `reasoningEffort` | OpenAI `o1/o3/o4/gpt-5` → `reasoning_effort`；`deepseek`/`mimo`/`zai` → `thinking: { type: "enabled" \| "disabled" }`；`openrouter` → `reasoning: { effort }`；未知兼容网关非推理模型静默省略 | OpenAI → `reasoning: { effort }`；`xai` 仅 `grok-3-mini` 映 `low`/`high`（`grok-4*` 省略防 400） | 仅对支持思考的 Claude 家族（3.7/4.x）输出 `thinking: { type: "enabled", budget_tokens }`，**严格钳位 `1024 <= budget_tokens <= maxTokens - 1024`**（`maxTokens <= 1024` 或 `off` 则省略） | `gemini-2.5-flash*` → `thinkingBudget`（`0/1024/4096/8192`）；`gemini-2.5-pro*` → `thinkingBudget`（**绝不传 `0`**，`off` 省略或 `128`）；`gemini-3*`/`4*` → `thinkingLevel`（`low`/`medium`/`high`，`off` 仅 flash 映 `MINIMAL`、pro 省略）；其余模型省略 |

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

每一阶段完成编码后，必须依次通过：**① 实施方离线自验（`realServiceCalls = 0`）→ ② 独立子代理复核 → ③ 具备本机配置时的真实模型抽检留证**。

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
