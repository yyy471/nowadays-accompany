# 角色卡专属规范、动态阶段、四态着装与对话展现开发方案

2026-12-06 · 方案定稿并完成独立架构复核。第一阶段通过独立离线复验，R1～R5 已关闭，真实模型与外部语音服务待抽检，见 §7.7。产品依据为已确认的 [DL-235～DL-238](../../161-digital-life-direction-decisions.md#dl-235-角色卡导入分层适配nowadays-专属角色卡规范与开场白落窗)（协同修订／补充 `DL-136`、`DL-138`、`DL-189`、`DL-206`、`DL-210`、`DL-212`、`DL-226`、`DL-230`）。独立方案复核见第 6 节，第一阶段实现与验证见第 7 节。

---

## 1. 目标边界与确认项对齐矩阵

| 决策编号 | 已确认需求（唯一权威以 `161` 为准） | 现有代码基线（已有实现） | 本方案落点（工程设计） |
| --- | --- | --- | --- |
| **DL-238** | 统一第一人称可见客观白描指引（台词用 `“...”`、动作环境用 `*...*`、心理留 `subtext` 不入正文）；修复 `**重音**` 触发整条文档降级；台词改为自适应紧凑气泡（剥外层成对引号）+ 框外侧线动作 + 净台词 TTS + 同轮句间距与末尾时间收束 | [reply-format.ts](../../../apps/backend/src/domain/reply-format.ts) 遇 `**` 整条转 `'markdown'`；[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) 在 `chat` 挂预设时丢失星号指引且与 `story` 分裂；[conversation.css](../../../apps/desktop/renderer/src/styles/conversation.css) 气泡固定 `width: 94%` | **阶段一**：收窄 `replyFormat` 仅匹配块级文档；统一跨模式客观白描提示词；[message-segments.ts](../../../apps/backend/src/domain/message-segments.ts) 保偏移不变量剥除台词外层引号与句外括号动作；气泡 `fit-content` + 行内重音/破折号微排版 + TTS 净文本清洗 |
| **DL-237** | 移除常驻衣柜全列表，平时仅注唯一当前着装锚点；`wardrobe_list` 按需查衣柜 + `[[nd:outfit=...]]` 单轮内联换装；每日选衣提前至晨间/冷启动后台完成（不覆盖未完结特殊剧情）；`present_and_spatial` 落地 `intact` / `modified` / `custom` / `nude` 四态 + `effectiveClothing` 在身最终态与已脱原套装部件备查（兼容仅穿丝袜、掀开衣物及连续多次穿脱；无立绘临时装舞台保留已有立绘） | Layer 2 常驻全柜列表，Layer 4 仅含服饰名无详细外观，首聊由主对话顺带选衣；[inline-performance-tags.ts](../../../apps/backend/src/domain/inline-performance-tags.ts) 仅认 `sprite` / `voice`；[scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 仅有自由字符串 `appearanceDelta` | **阶段二**：移除 Layer 2 常驻衣柜，新增 `wardrobe_list` 工具与 `[[nd:outfit=...]]` 跨套差分即时切换；新增 `DailyOutfitCoordinator`（晨间 `07:00`+ 与冷启动/恢复单步选衣 + 连续剧情守卫）；`WindowSceneState` 扩展 `roleAttire` 四态并与 [model-planner.ts](../../../apps/backend/src/scene/model-planner.ts) 过场图及 `SceneStateModal` 打通 |
| **DL-235** | 建立 `nowadays-role-card/v1` 受控 Markdown 规范（强制纯外貌体态锚点、禁写固定服饰）深度适配；酒馆 V2/V3 `.json` / `.png`（可选存卡面立绘、可选导世界书）与普通自写 `.md`（剥外层列表缩进壳、保自定义标题）兼容导入；开场白落入首条消息并支持首聊前切换；新建与设定页双入口 | [role-service.ts](../../../apps/backend/src/application/role/role-service.ts) 已有 `definition.text` + `payload`；[worldbook.ts](../../../apps/backend/src/domain/worldbook.ts) 已支持提取 `character_book`；[RoleStatusSection.tsx](../../../apps/desktop/renderer/src/components/config/RoleStatusSection.tsx) 新建仅手填两框，无通用角色卡导入与开场白落窗 | **阶段三前半**：新增 `role-card-spec.ts` 与 `role-card-importer.ts`（纯 Node PNG `tEXt`/`zTXt`/`iTXt` 解析 + 酒馆 V2/V3 + 保真 MD + 专属卡强校验与服饰词巡检）；新增预览/导入/更新与首聊前切换开场白接口及桌面预览纸笺、对话首聊前切换条 |
| **DL-236** | 专属卡固定提供 `relationship`、`arc`、`unlocks` 三类标准槽；Layer 1 驻留核心不变量，Layer 2 互斥装卸当前激活阶段与解锁块（未激活零注入防剧透）；导入专属卡默认开启预设核心分组与第 5 条连续性守则；采用「`[[nd:scene]]` 内联提名 + 后台轻量独立复核（1.B）」准确切换阶段 | [role-card-dialogue.ts](../../../apps/backend/src/application/role/role-card-dialogue.ts) 仅静态剥离 `first_mes`/`mes_example`；普通对话默认关闭全部场景分组（[dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts)）；无阶段状态与独立复核器 | **阶段三后半**：`WindowSceneState` 扩展 `progression`（随 `DL-204` 快照回退与迁移包同步）；`splitRoleCardForDialogue` 按当前 `progression` 组装 Layer 1/2/4；新增 `StageProgressionVerifier` 独立复核、下一轮有界等待与 `DL-204` 取消保护；`SceneStateModal` 支持查看/手改/单槽锁定 |

### 分期实施顺序与理由

1. **阶段一先行（`DL-238` 对话展现与白描指引）**：改动集中在 `domain/reply-format`、`domain/message-segments`、`conversation-prompt-builder` 与前端气泡组件，无数据库结构变更，且能直接为阶段三的「开场白落窗展示」提供干净的分句与紧凑气泡底座。
2. **阶段二承接（`DL-237` 单服饰锚点、前置选衣与四态着装）**：完成场景账本 `roleAttire`、`[[nd:outfit=...]]` 与 `wardrobe_list`，把「角色卡禁写固定服饰 → 运行时唯一着装锚点」的消费端先建好。
3. **阶段三收口（`DL-235` + `DL-236` 专属角色卡规范、导入与三槽复核切换）**：在着装消费端与对话渲染端均就绪后，一次性闭环专属卡编写规范、多格式导入、开场白切换与三槽动态替换。

---

## 2. 阶段一详细设计：对话客观白描指引、句段切分与台本精修（`DL-238`）

### 2.1 后端统一客观白描提示词契约

修改 [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) 与 [dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts)：

1. **消除挂载预设丢失格式规则的缺陷并严格隔离手机渠道（对齐 `DL-233`）**：
   - 将公开回复格式契约从 `promptPresetItems.length === 0` 的条件分支中抽离，作为所有非自主活动、**面对面现场渠道**直接对话（含普通对话模式与故事模式、无论是否挂载自定义预设条目）共用的基础演出格式说明。
   - **渠道硬门控**：严格按当前回复渠道分支——仅面对面现场渠道注入 `“...”` + `*...*` 客观白描与舞台内联标记规则；手机聊天渠道（`DL-233`）只注入纯口语短消息规范，明确禁止生成 `*...*` 动作描写、场景叙述、心理旁白或任何舞台演出标记。
2. **统一客观白描四要素边界**：
   - **台词（说出口的话）**：统一使用中文双引号 `“...”` 包裹；平常简短聊天可以只有台词，意思说完即止。
   - **动作与环境旁白**：统一使用单星号 `*...*` 描写对方肉眼可见的神态、动作与环境细节（故事模式下引号外的客观叙述段自动作为旁白处理）；禁止使用圆括号 `（...）` 夹带动作或舞台提示。
   - **心理活动（严格留入 `subtext`）**：明确要求公开正文遵循第一人称可见客观白描，**禁止在回复正文中直白展开角色内心独白或心理 OS**；角色未说出口的真实想法统一在启用场景账本时记入 `present[].subtext`。

### 2.2 收窄 `replyFormat` 整条文档降级判据

修改 [reply-format.ts](../../../apps/backend/src/domain/reply-format.ts)（前后端共用）：

- **保留 `'literal'`**：代码文件头/函数定义、顶层 JSON 对象或数组、XML/HTML 文档、YAML/TOML 配置块维持原判据。
- **收窄 `'markdown'`**：
  - **移除**单处 `**加粗**`、`__加粗__`、`` `行内代码` `` 与 `[文本](链接)` 直接将整条回复判为 `'markdown'` 的规则；
  - **仅当命中块级结构文档特征**时返回 `'markdown'`：
    1. 含围栏代码块（行首 `` ``` `` 或 `~~~`）；
    2. 含 GFM 表格分隔行（`| --- |`）；
    3. 含连续 `>= 2` 行无序／有序列表项或引用块（`> `），或含 ATX 标题行（`# `～`###### `）且正文主体非对白句段。

### 2.3 句段切分、外层引号剥离与括号动作兼容

修改 [message-segments.ts](../../../apps/backend/src/domain/message-segments.ts)：

1. **严守偏移硬契约**：所有产出的 `MessageSegmentDraft` 继续严格满足 `content.slice(startOffset, endOffset) === text`（数据库 `messages.content` 完整保留带引号与星号的原始回复，供历史面板 [HistoryPanel.tsx](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx) 与记忆证据回查原貌）。
2. **成对引号台词先剥壳、独立 `spanIndex` 再按标点切句（修复 `quoteDepth` 锁死长台词缺陷）**：
   - 在 `inlineStarSpans` 与 `narrationBodySpans` 阶段先识别成对闭合引号区间 `[quote.start, quote.end]`（`“...”`、`「...」`、`『...』`）：将每个成对引号块向内收缩为 `[quote.start + 1, quote.end - 1]` 并分配**独立 `spanIndex`**（防止同行相邻 `“嗯。”“换好啦。”` 被 `shouldMerge` 跨引号合并后重新把中间的 `”“` 切入文本），随后交由 `splitSpan` 在 `quoteDepth === 0` 下按句号/问号/感叹号自然断句与同引号块内短句合并，确保长台词与句中 `[[nd:sprite=...]]` 正常分句生效，同时严格保持 `content.slice(startOffset, endOffset) === text`。
   - 若整行纯台词未带引号（模型漏打引号兜底），仍按 `speech` 正常断句。
3. **星号与句外括号动作剥壳**：
   - 行内与整行 `*...*` 统一切为 `kind: "narration"`，起止偏移取星号内侧净文本；
   - 对**位于引号之外**的独立括号段 `（...）` / `(...)` / `【...】`（如句首 `（轻声叹气）“走吧。”` 或句尾 `“没事啦。”（把脸别过去）`），统一识别为 `kind: "narration"` 并将偏移收缩至括号内侧净文本（消除侧线旁白出现 `— （把脸别过去）` 的双重符号，且彻底阻断句尾括号动作混入 TTS）；
   - **保留引号内的自然语义括号**：位于 `“...”` 台词内部的补充说明（如 `“我在车站（东门）等你”`）保持在 `speech` 句段内不拆分，保障日常地点/时间括号表达不断裂。

### 2.4 净台词 TTS 合成清洗

在后端 [voice-service.ts](../../../apps/backend/src/application/media/voice-service.ts) 句段合成入口与前端试听/合成透传处：

- 维持仅 `segment.kind === "speech"` 显示喇叭与允许合成；
- 在 `VoiceService.resolveSegmentSpeech`（`voice-service.ts:605`）判空与调用 `this.synthesize` 之前统一执行纯文本净化 `cleanSpeechTextForTts()`：剥除行内重音标记 `**([^*\n]+)**` / `__([^_\n]+)__` 的包裹符（保留文字本体）及历史旧句段可能残留的外层成对引号，折叠多余空白，杜绝语音引擎朗读出星号或空白停顿异常。

### 2.5 桌面台本排版精修与故事对白高亮兼容（方案 1.A）

修改 [ReplyContent.tsx](../../../apps/desktop/renderer/src/conversation/ReplyContent.tsx)、[ChatPane.tsx](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx)、[HistoryPanel.tsx](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx) 与 [conversation.css](../../../apps/desktop/renderer/src/styles/conversation.css)（`conversation.css` 顶行 `ds/color=5` 豁免配额已满，新增规则 100% 使用 `--nd-semantic-*` / `--dlg-*` 令牌，零新增裸色值/裸圆角/裸时长，通过 `npm run check`）：

1. **自适应紧凑气泡与全断点覆盖**：
   - 同步修改 `conversation.css` 基础规则、助手高权重选择器 `.dialogue-message.assistant .dialogue-speech .dialogue-bubble`（原 `flex: 0 1 94%`）以及 `<=1199px` / `<=959px`（含 `720×540` 最小窗）响应式断点：统一改为 `flex: 0 1 auto; width: fit-content; max-width: min(88%, 42em)`（助手侧含小喇叭时预留按钮空间 `max-width: min(calc(100% - 40px), 42em)`），使短句气泡紧贴文字宽度，右侧小喇叭紧随气泡边缘。
2. **句段内轻量富文本、标点微排版与 `DL-212` 故事对白高亮兼容**：
   - `ReplyContent` 在非文档模式下支持解析行内 `**重音内容**` 渲染为 `<strong className="dialogue-inline-emphasis">`（采用 `font-weight: var(--nd-semantic-type-emphasis)` 与语义墨色令牌），连续破折号 `——` 包裹 `<span className="dialogue-em-dash">` 消除字间断缝；
   - **故事模式高亮不退化**：外层引号剥离后，当 `story === true` 且为助手 `speech` 句段（不含外层引号的新句段）时，`ReplyContent` 与 `HistoryPanel`（含搜索 `MarkedText`）直接对整段 `speech` 应用 `.dialogue-story-speech` 强调样式并叠加行内重音/破折号渲染；含引号的旧历史混合句段保留正则按引号高亮回退。
3. **同轮连续句段呼吸组与时间戳收束**：
   - `ChatPane` 计算相邻行是否同属一条 `row.messageId`：同轮非首段挂载 `data-same-turn=""` 采用紧凑间距（`6px`），每轮末尾保持标准轮间距（`14px`）；
   - `<time className="dialogue-time">` 仅在用户消息或助手同轮最后一条可见行（`lastOfRound.get(row.messageId) === row.id`）渲染，并将其样式从旧 `right: calc(6% + 11px)` 绝对定位调整为贴合紧凑气泡/轮末操作栏排布，避免悬空或与 `.dialogue-round-tools` 重叠。

---

## 3. 阶段二详细设计：单服饰锚点、对话前选衣与四态连续着装（`DL-237`）

### 3.1 移除常驻衣柜全列表与新增 `wardrobe_list` 工具

1. **上下文瘦身（[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)）**：
   - 删除 Layer 2 中遍历全衣柜拼装的 `角色衣柜可用服饰` 列表；
   - 删除 Layer 4 中旧的 `今天还没有完成穿搭决定，请调用 state_update...` 首聊选衣催促段；
   - Layer 1 工具规则（当衣柜服饰数 `>= 1` 时）固定注入一句稳定规则：*「平时上下文仅提供此刻实际在身着装；当剧情场景变化需要换衣服，或用户问起有哪些衣服时，调用 `wardrobe_list` 查看衣柜可选服饰。」*
2. **`wardrobe_list` 只读工具（[agent-tools.ts](../../../apps/backend/src/application/conversation/agent-tools.ts)）**：
   - 输入参数：无必填参数（可选 `query?: string` 关键词过滤）；
   - 返回结构：`{ currentBaseOutfitId, items: Array<{ outfitId, name, description, hasStandee, spriteNames: string[] }> }`（按 `AppearanceStore.listOutfits()` 读取未删除服饰；若有 `description` 优先返回 `description`，为空时可回退生图服饰描述摘要）；
   - 动态页投影过滤：将 `wardrobe_list` 归入内部只读查询工具（[feed-actions.ts](../../../apps/backend/src/storage/conversation/feed-actions.ts) 不生成「对话行动」卡片，遵循 `DL-231`）。

### 3.2 内联换装指令 `[[nd:outfit=...]]` 与跨套差分即时绑定

修改 [inline-performance-tags.ts](../../../apps/backend/src/domain/inline-performance-tags.ts)、[conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 与 [conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts)：

1. **解析器门禁扩展与流式跨套动态白名单**：
   - 将 `conversation-execution-runner.ts` 中 `inlinePerformance` 的初始化条件扩展为 `wardrobeCount >= 2 || (initialOutfitBrief?.current?.sprites.length ?? 0) > 0 || inlineVoiceEmotion`，并在正文流式与终态清洗出口无条件兜底剥离残余 `[[nd:...]]` 标签——彻底防止「衣柜有 2 套纯立绘服饰（无表情差分）且未开 TTS」时模型输出的 `[[nd:outfit=...]]` 原样泄漏进气泡；
   - `InlinePerformanceDirective` 新增可选字段 `outfit?: string`（解析后的合法 `outfitId`）；`InlinePerformanceTagOptions` 扩展传入衣柜服饰映射表 `wardrobeOutfits?: ReadonlyMap<string, { sprites: ReadonlySet<string>; spriteAliases: ReadonlyMap<string, string | null> }>`、唯一名称映射 `outfitAliases?: ReadonlyMap<string, string | null>` 及初始 `initialOutfitId?: string | null`；
   - 当流式解析遇到 `[[nd:outfit=真丝睡衣;sprite=害羞]]` 时：先将 `outfit` 按 ID 或衣柜内唯一服饰名解析为目标 `outfitId`，**当场切换解析器内部的当前生效服饰上下文**，再使用目标服饰的 `sprites` 与 `spriteAliases` 校验同一标签及后续句段的 `sprite`！若 `outfit` 不存在或重名歧义，仅忽略该 `outfit` 字段并保留原服饰。
2. **句段级滑动状态折叠与同事务状态提交（消除终态全量覆盖与偏移错位）**：
   - 重构 `ConversationStore.insertMessageSegments` 与 `applyInlinePerformance`：**移除**终态提交时用单一 `outfitId` 覆盖整条消息全部句段的 `UPDATE message_segments SET outfit_id = ?, home_asset_id = ? WHERE message_id = ?`；
   - 改为按句段升序推进滑动状态 `{ activeOutfitId, activeHomeAssetId, activeSpriteAssetId }`，按 `directive.offset < segment.endOffset` 消费落在该句段结束前的全部指令（兼容外层引号/星号剥壳后 `segment.startOffset` 向右内缩的偏移），逐字段折叠 `{ outfit, sprite, voice }`（不再因 `sprite === null && voice === null` 跳过纯换装指令，不再因流式已写 `annotatedAt` 跳过终态重算；切换 `outfit` 时同步切换 `activeHomeAssetId` 并清空旧套装残留 `activeSpriteAssetId`，除非同标签或后续指令指定了新套装合法 `sprite`）；
   - `completeExecution` 同事务将最终 `activeOutfitId` 写入 `role.state.outfitId` 与 `role.state.outfitReviewedOn = roundLocalDate`；若本轮发生有效 `[[nd:outfit=...]]` 换装且 `[[nd:scene]]` 未显式声明非 `intact` 着装，在 `commitTurnSceneState` 同步将窗口 `roleAttire` 重置为 `{ state: "intact", baseOutfitId: finalOutfitId }` 并标记 `changeFlags.outfitChanged = true`（确保从上一轮 `modified`/`custom`/`nude` 换穿衣柜新衣时账本同步复原）。

### 3.3 对话前完成每日选衣（`DailyOutfitCoordinator`）

新增 `apps/backend/src/application/conversation/daily-outfit-coordinator.ts` 并接入 [bootstrap/app.ts](../../../apps/backend/src/bootstrap/app.ts)：

1. **双触发通道与跨系统休眠兜底（确保进对话前已完成）**：
   - **清晨定时 + 休眠唤醒兜底通道**：参考 `AutonomyReflectionCoordinator`，在每日本地 `07:00` 清晨安静时段结束后（叠加 `0～15` 分钟按 `roleId + localDate` 确定性哈希抖动）自动触发检查；同时在系统休眠恢复/周期调度检查入口补充 `localHour >= 7 && outfitReviewedOn !== todayLocalDate` 幂等补偿，防止 Windows 夜间休眠导致单次 `setTimeout` 漂移；
   - **冷启动与恢复通道**：应用启动各角色初始化就绪后（多角色按上限 `2` 并发节流避免瞬时尖峰）、以及已停止角色经 `POST /v1/roles/:roleId/activity/resume` 恢复活动时，后台立即异步触发一次检查（不阻塞 HTTP 响应与首屏渲染）。
2. **准入、资源占用声明与停机/删除排空（严格对齐 `DL-71` / `DL-148`）**：
   - 仅对 `initStatus === "ready"`、活动态 `active`、已绑可用 `chat_model`、衣柜可用服饰数 `>= 2`、且 `role.state.outfitReviewedOn !== todayLocalDate` 的角色运行；衣柜仅有 `1` 套可用服饰且尚未选定 `outfitId` 时，无需调用模型，直接静默写入该唯一 `outfitId` 与 `outfitReviewedOn = todayLocalDate`；
   - 内存维护 `inflightRoles: Map<string, { promise: Promise<void>; controller: AbortController }>` 防并发重入；发起调用前通过 `ResourceService.claimModelCall(roleId, binding.resourceId)` 声明模型资源租约，并接入 `hasExternalWork(roleId)` / `notifyExternalIdle` 生命周期——模型服务维护期自动避让，角色停机（`DL-148`）、删除（`waitForRoleInflightIdle`）、`disposeRole` 或 `app.close()` 时立即中止/排空在途调用；
   - `ConversationStore.startModelCall` 放宽支持 `executionId: string | null`（传入 `executionId: null, taskId: null, purpose: "autonomous", callKind: "other"`，既不污染 `DL-155` 任务 `primary_decision` 统计，又计入 `DL-183` `autonomy` 分类并按 `DL-105` 消耗 1 点自主额度；同时扩展启动恢复 `failOrphanedModelCalls` 清理所有残留 `status = 'running'` 的孤儿 `model_calls`）。
3. **单步极简调用与未完结特殊剧情保护**：
   - 构造无工具单轮请求（`maxOutputTokens = 256`）：输入角色显示名、简短人设摘要（截取前 400 字）、本地日期与星期、当前 `role.state` 近况及衣柜服饰清单，要求返回 JSON `{"outfitId":"..."}`；
   - **落库、跨窗口连续剧情守卫与实时广播**：
     - 校验返回的 `outfitId` 仍存在于衣柜，基于读取时的 `expectedStateVersion` 更新 `role.state.outfitId` 与 `outfitReviewedOn = todayLocalDate`（若期间已有对话执行抢先更新了状态版本且已定今日穿搭，则放弃旧结果）；
     - 遍历该角色下全部非自主直接对话窗口（`listWindows`）的 `window_scene_states`：仅当窗口处于 `clockMode === "realtime"` 且 `roleAttire.state === "intact"` 时同步更新该窗口 `roleAttire.baseOutfitId`；凡处于 `clockMode === "story"` 独立剧情时钟，或正停留在未完结的 `"modified" | "custom" | "nude"` 特殊着装场景的窗口，**严禁覆盖窗口场景账本中的剧情着装**；
     - 提交后通过 `FeedEventHub.publish` 发布角色状态变更主题（不写外键受限的 `execution_stream_events`），触发前端 `App.tsx` 即时重拉 `/state` 刷新主页与空闲对话舞台立绘。

### 3.4 四态连续着装状态机与复杂亲密场景对齐

修改 [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts)、[dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts)、[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)、[model-planner.ts](../../../apps/backend/src/scene/model-planner.ts) 与 [SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx)：

1. **账本数据结构（`WindowSceneState.roleAttire`，100% 兼容 V38～V44 旧快照）**：
   ```ts
   roleAttire: {
     state: "intact" | "modified" | "custom" | "nude"; // 默认 "intact"
     baseOutfitId: string | null;       // 基准衣柜套装 ID
     effectiveClothing: string;         // 上限 800 字：modified / custom 下当前在身最终态描述
     occlusionNote: string;             // 上限 300 字：nude / 暴露状态下的环境遮挡（如被单、浴水）
     hairAndBodyDelta: string;          // 上限 400 字：独立于衣物的持续发型/体表变化（如高马尾、微汗、发梢湿透）
   }
   ```
   - 旧快照无 `roleAttire` 时：若原 `present[kind="role"].appearanceDelta` 非空，自动归一化为 `modified`（或保留在 `hairAndBodyDelta` / `effectiveClothing`），零迁移丢失；支持 `DL-204` 末轮删除/重生成随 `message_scene_snapshots` 精确回滚。
2. **`[[nd:scene]]` 增量更新契约（归属 `present_and_spatial` 分组开关）**：
   - `sceneLedgerPatchSchema` 支持可选 `roleAttire: { state?, baseOutfitId?, effectiveClothing?, occlusionNote?, hairAndBodyDelta? }`；
   - 提示词明确规则：
     - 完整穿戴衣柜套装时保持 `state: "intact"`，省略 `effectiveClothing`；
     - 发生脱减、上衣推高掀开、裙摆撩起、半褪或脱剩单品（如仅穿丝袜）时，切为 `state: "modified"` 并在 `effectiveClothing` **直接写出合并后的当前在身最终态**（删去已脱离身体的衣物，保留仍在身单品的材质款式及具体掀开/暴露部位）；后续轮次若继续脱减或穿回单件，在上一轮最终态与原套装备查基础上更新 `effectiveClothing`；全部整理穿好恢复原样时切回 `state: "intact"` 且清空 `effectiveClothing`；
     - 换上衣柜外临时衣物（如裹浴巾、泳装）切为 `state: "custom"` 并填写 `effectiveClothing`；
     - 完全赤裸一丝不挂切为 `state: "nude"`，清空 `effectiveClothing`，如有浴水/被褥遮挡填入 `occlusionNote`。
3. **Layer 4 上下文注入优先级（彻底杜绝旧衣词幻觉与穿回丢细节）**：
   - **`intact`**：注入 `【当前在身着装】${outfit.name}：${outfitAnchorText}`（若有 `hairAndBodyDelta` 并列附上）；
   - **`modified`**：置顶注入 `【此刻身体实际在身着装与暴露状态（最高优先级唯一事实）】${effectiveClothing}` + `hairAndBodyDelta`；下方附降级只读备查：`【原基准套装部件款式备查（当前未完整穿在身上，严禁当作穿戴整洁；仅在角色重新拾起、穿回已脱衣物或核对在身残余单品材质时参考）】${outfit.name}：${outfitAnchorText}`；
   - **`custom`**：注入 `【此刻临时着装（非衣柜套装）】${effectiveClothing}` + `hairAndBodyDelta`（不注入衣柜服饰锚点；左侧舞台按方案 3.1 保留已有立绘，待生成过场图覆盖）；
   - **`nude`**：注入 `【此刻着装状态】全身未着任何衣物（裸身）${occlusionNote ? `，${occlusionNote}` : ""}（禁止描写任何在身衣物触感或整理衣领裙摆动作）` + `hairAndBodyDelta`；若有 `baseOutfitId` 同样仅附未穿备查。
4. **过场图规划器与 `img2img` 参考图防穿帮协同（[model-planner.ts](../../../apps/backend/src/scene/model-planner.ts) + [comfyui-generator.ts](../../../apps/backend/src/scene/comfyui-generator.ts)）**：
   - 生成 `SceneImagePlanPrompt` 时读取目标轮快照 `roleAttire`：当处于 `modified` / `custom` / `nude` 时，不再将完整原套装 `textAnchors.clothing` 作为默认在身服饰传入，而是直接将 `effectiveClothing`（`nude` 时明确标注全身赤裸无衣物及 `occlusionNote`）与 `hairAndBodyDelta` 作为主角色当帧穿着基准，并在规划器系统提示词中禁止从原立绘或历史回填已脱除衣物；`outfitChangedBetween` 同步覆盖 `roleAttire` 变化以驱动自动判图；
   - **`img2img` 模式防穿帮补齐**：现有 `composeSceneImagePrompt` 在 `modelType === "img2img"` 下仅拼 `[settings.basePrompt, sceneText]` 而丢弃 `cast[].clothing`，且上传带完整衣服的 `role_scene_references` 参考图。当快照处于非 `intact`（`modified` / `custom` / `nude`）时，在 `img2img` `full_scene` 正向提示词中显式注入基于参考人物替换/去除原衣物的当前在身状态指令（`cast[0].clothing` + `hairAndBodyDelta`），防止图生图照搬参考图整套衣服造成穿帮；同时支持无衣柜服饰但具备专属卡 `[core.appearance]` 的角色在 `text2img` 模式下正常出图。

---

## 4. 阶段三详细设计：专属角色卡规范、多格式导入与三槽复核切换（`DL-235` + `DL-236`）

### 4.1 `nowadays-role-card/v1` 专属编写规范与校验器

新增领域模块 `apps/backend/src/domain/role-card-spec.ts`（使用仓库已安装的 `yaml@2.9.1` 与 `zod` 解析校验，零新增第三方依赖；并同步将编写规范沉淀至 [role-config-and-activity.md](../../specs/role-config-and-activity.md)）：

1. **标准文件结构（单文件受控 Markdown）**：
   - **YAML 头部（`--- ... ---`）**：
     - `spec`: 固定字面量 `"nowadays-role-card/v1"`
     - `name`: 角色显示名（1～80 字，必填）
     - `englishName?`: 英文名/副标题（可选，1～80 字）
     - `bio?`: 关系页展示简介（可选，≤ 500 字）
     - `states?`: 仅允许声明标准双互斥槽 `relationship`（关系阶段）与 `arc`（剧情章节）：
       ```yaml
       states:
         relationship:
           default: friend
           options:
             stranger:
               label: 初识戒备
               when: 初次相识尚未建立信任
             friend:
               label: 熟稔拍档
               from: [stranger]
               when: 共同完成协作并建立默契与信任
               exclude: 普通客套寒暄
             enemy:
               label: 决裂对立
               from: [stranger, friend]
               when: 发生核心背叛、重大欺骗或立场彻底敌对
               exclude: 日常玩笑拌嘴、赌气吐槽或短暂意见分歧
         arc:
           default: daily
           options:
             daily: { label: 日常篇, when: 平稳日常期 }
             crisis: { label: 危机篇, from: [daily], when: 核心主线冲突正式爆发 }
       ```
     - `unlocks?`: 渐进解锁字典 `Record<unlockKey, { label: string; when: string; exclude?: string; fromRelationship?: string[]; fromArc?: string[] }>`（最多 32 项）。
   - **受控二级标题块（`## [标签] 可选可读标题`）**：
     - 必填核心块：`## [core.appearance]`（本体与感官锚点）、`## [core.persona]`（核心人格与语言准则）；
     - 可选核心块：`## [core.background]`（公开背景底盘）；
     - 动态状态块：`## [state: relationship=<id>]`、`## [state: arc=<id>]`、`## [unlock: <id>]`；
     - 开场白块（可多段）：`## [greeting: <标题>]` 或 `## [greeting: <标题> | init: relationship=<id>, arc=<id>]`；
     - 口吻示例块：`## [examples]`（通用）或 `## [examples: relationship=<id>]` / `## [examples: arc=<id>]`（随阶段绑定切换）。
2. **严格校验与服饰词静态巡检**：
   - **硬错误（阻止按专属规范入库，精确定位行号与原因）**：缺少 `name` 或必填核心块、未知的 `[...]` 块标签、`[state:...]` / `[unlock:...]` / `init:` / `from` 引用了头部未声明的 ID、`default` 未在 `options` 中定义、声明了 `states` 选项却缺少对应的 `## [state: ...]` 正文块；
   - **服饰污染告警（`warnings`）**：对 `[core.appearance]` 文本执行服饰词典扫描（检测连衣裙、百褶裙、衬衫、T恤、西装、校服、制服、风衣、毛衣、卫衣、牛仔裤、短裙、丝袜、长筒袜、高跟鞋、运动鞋、领带、外套等显著服饰词），命中时返回告警项与命中词片段，提醒作者将服装移入衣柜以保持纯体貌锚点纯净。

### 4.2 多格式角色卡导入器（`application/role/role-card-importer.ts`）

统一解析器输入 `{ fileName: string; bytes: Buffer }`（上限 `16 MiB`）：

1. **`.png` 角色卡解析（纯 Node `Buffer` + `node:zlib`，零新增第三方依赖）**：
   - 校验 PNG 8 字节魔数与 `IHDR` 合法性；顺序扫描 Chunk（校验长度边界防畸形包越界），读取 `tEXt`、`zTXt`（有界 `inflateSync`，解压上限 `4 MiB` 防解压炸弹）与 `iTXt` 文本块；
   - 优先匹配关键字 `ccv3`（Character Card V3），次选 `chara`（Character Card V2），Base64 解码为 UTF-8 JSON 后交由酒馆 JSON 解析分支处理；同时保留原 PNG 图像字节与尺寸供勾选创建初始默认服饰主页立绘。
2. **酒馆 V2 / V3 `.json` 普通兼容解析（严格对齐 `DL-227` / `DL-235`）**：
   - 提取 `name`、`description`、`personality`、`scenario`、`system_prompt`、`post_history_instructions` 组合为清晰 Markdown 设定文本，原始对象存入 `definition.payload`；
   - 收集 `[first_mes, ...alternate_greetings]` 去空后生成可选开场白数组；
   - 若存在 `character_book`，调用 [worldbook.ts](../../../apps/backend/src/domain/worldbook.ts) `parseImportedWorldbook` 生成世界书预览及跳过/停用明细（遵循 `DL-227`：常规关键词条目默认「角色知道」，含 `constant` / `use_regex` / `selective` 条目保留并强制 `enabled: false`，超 `1800` 字或无关键词条目跳过并在 `warnings` 明细列出）。
3. **自写 `.md` / `.txt` 分流解析**：
   - 剥离 BOM 与统一外层大纲缩进壳（如首行 `- # 夏澄 (Xia Cheng)` 且后续行统一带 2 空格列表缩进时，无损还原为顶层 `# 夏澄 (Xia Cheng)` 与 `## ...` 标准层级）；
   - 若含 `spec: nowadays-role-card/v1` YAML 头：进入 **4.1 专属规范严格解析**，生成 `CompiledNowadaysCard` 存入 `definition.payload.nowadaysCard`；
   - 否则进入**普通 Markdown 原稿保真解析**：完整保留自定义小标题与正文结构，从首个 H1 提取 `displayName`（支持 `夏澄 (Xia Cheng)` 拆出 `englishName`）或回退文件名，按标题或 `<START>` 识别示例块与开场白块。

### 4.3 HTTP 接口、活动守卫、种子执行开场白与全卡宏替换

1. **新增与扩展接口（支持预览告警确认与世界书/立绘显式勾选）**：
   - `POST /v1/roles/card/parse`：通过渲染层 `<input type="file" accept=".md,.markdown,.txt,.json,.png" />` + `apiUpload` 上传单文件（`<= 16 MiB`）或文本解析预览（只读无副作用，返回识别格式、三槽概览、开场白列表、世界书预览、PNG 卡面可用性及硬错误/服饰词 `warnings`）；
   - `POST /v1/roles/import-card`：创建新角色，请求体支持显式开关 `{ importWorldbook?: boolean, importAvatarAsDefaultOutfit?: boolean, greetingIndex?: number | null, userDisplayName?: string, acknowledgeWarnings?: boolean }`（若存在服饰污染告警且 `acknowledgeWarnings !== true` 则返回待确认提示；原子完成：创建 `stopped` 角色 → 若为专属卡则将角色预设 `present_and_spatial`、`relationship_and_tone`、`goals` 与 `guardrailsEnabled` 默认置为 `true` 并初始化窗口 `progression` → 勾选 `importWorldbook` 时经 `WorldbookStore` 写入 `role_worldbooks` → 勾选 `importAvatarAsDefaultOutfit` 时以 PNG 卡面建立「默认形象」服饰、写入主页立绘并同步设置 `role.state.outfitId` → 若选定开场白则创建种子 `executions` 并写入默认主窗口首条开场消息）；
   - `POST /v1/roles/:roleId/import-card`：从角色卡更新既有角色设定——**登记入 [config-writes.ts](../../../apps/backend/src/http/config-writes.ts) 的 `ROLE_CONFIG_WRITES`（强制要求角色 `stopped`，前端 `RoleEditor.tsx` 统一经 `write.runWrite` 暂停保存与恢复，运行中主角色对话内不可自改）**。遵循 `DL-03` 保留全部对话历史、事件记忆与衣柜：勾选 `importWorldbook` 时仅替换/追加角色卡绑定世界书而保留用户自建独立世界书（校验 `WORLDBOOK_BOOKS_MAX = 16`）；勾选 `importAvatarAsDefaultOutfit` 时自动复用空立绘默认槽或避让重名（防 `409 OUTFIT_ALREADY_EXISTS`）；窗口现有 `progression` 中仍存在于新卡的阶段 ID 原样保留，已移除的阶段 ID 安全回退至新卡 `default`；
   - `PUT /v1/roles/:roleId/windows/:windowId/opening-greeting`：首聊前切换开场白 `{ greetingIndex: number }`——校验窗口内不存在任何 `sender = 'user'` 消息（含软删墓碑）且无运行中执行（否则返回 `409 OPENING_LOCKED_AFTER_USER_MESSAGE`），同事务复用种子开场消息 `message_id` 原位更新 `content`（若此前已被软删则恢复 `deleted_at = NULL`）、重建 `message_segments` 与 `message_scene_snapshots`、将窗口 `progression` 同步为所选开场白的 `init` 初始阶段，并经种子 `execution_id` 写入 `turn_mutated` + `scene_state_updated` SSE 事件。
2. **开场白种子 `executions` 契约、Anthropic 首条消息守卫与全卡宏替换**：
   - **种子执行根治五处底层关联**：写入开场白时，同事务在 `executions` 表创建一条归属该主窗口的已完成种子记录（`trigger_type = 'autonomous'`, `trigger_message_id = NULL`, `status = 'completed'`）并赋给开场消息 `messages.execution_id`（`is_opening = 1`），同步生成 `message_segments` 与 `message_scene_snapshots`。由此：① `LatestMessageOperations` 将其判为 `writable` 可正常软删除（不抛 `409 LATEST_MESSAGE_ROUND_IN_PROGRESS`）；② `execution_stream_events` 具备合法非空外键推送刷新；③ `SceneImageService` 可为开场白手动生成过场图（不抛 `409 SCENE_IMAGE_ANCHOR_INVALID`）；④ `evidenceRoundShieldSql` 在首条用户消息前自动保护开场白不被 24h 静默整理提前提炼进长期记忆；⑤ [latest-turn-capability.ts](../../../apps/backend/src/application/conversation/latest-turn-capability.ts) 对 `isOpening` 固定返回 `canRegenerate = false, canDelete = true`；
   - **Anthropic 协议首条消息守卫**：修改 [protocol-serializers.ts](../../../apps/backend/src/model/protocol-serializers.ts) `toAnthropicMessages`（对齐 `google-gemini.ts:697`），当窗口因开场白使 `items[0]?.role === "assistant"` 时，在头部前置插入 `{ role: "user", content: [{ type: "text", text: APPLICATION_TRIGGER_INPUT }] }`，防止首轮对话向 Anthropic `/v1/messages` 请求时报 HTTP 400；
   - **全卡大小写不敏感宏替换**：`{{char}}` 动态替换为当前 `role.displayName`（角色改名后自动生效）；`{{user}}` 优先读取用户可选指定的称呼，未配置时统一回退为 `"你"`。不仅在开场白落窗/切换时替换，同时在 `role-card-dialogue.ts` 组装 Layer 1 核心人设、Layer 2 阶段/解锁块与对话示例时统一执行。

### 4.4 三类标准阶段槽运行时装卸与「内联提名 + 独立复核（1.B）」

1. **状态持久化、快照同步与回退/重置守卫（`WindowSceneState.progression`）**：
   - 在 `scene-ledger.ts` 的 `WindowSceneState` 增加：
     ```ts
     progression: {
       relationship: string | null;
       arc: string | null;
       unlocks: string[];
       locked: { relationship?: boolean; arc?: boolean; unlocks?: boolean };
     }
     ```
   - 在 `SceneLedgerStore.rollbackToLatestActiveMessage`（当无剩余助手快照 `row === undefined`）与 `resetWindowState` 中：若角色存在 `CompiledNowadaysCard`，`progression` 回退至卡片声明的 `default` 初始阶段（而非清空为 `null`），且在 `preserveUserLocked` 路径一并保留 `current.state.progression.locked` 用户阶段锁。
2. **零剧透分层上下文装卸与 `adminSeat` 兼容（[role-card-dialogue.ts](../../../apps/backend/src/application/role/role-card-dialogue.ts) + [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)）**：
   - **封堵 `corePayloadJson` 剧透泄漏**：在 `roleCardPayloadForDialogue` 中一并剔除 `nowadaysCard` 以及酒馆 `alternate_greetings` / `data.alternate_greetings`，严禁未激活阶段与未解锁秘密经 `设定附加信息：${card.corePayloadJson}` 混入 Layer 1；
   - **兼容内置主角色 `adminSeat`（对齐 `DL-153`）**：当 `definitionPayload.nowadaysCard` 存在时，`splitRoleCardForDialogue` 不再因 `adminSeat === true` 短路返回全文，同样按专属卡拆分 `[core.*]` 与阶段槽，同时由 `conversation-prompt-builder.ts` 继续置顶保留不可覆盖的管理员系统身份头；
   - **Layer 1（稳定前缀）**：专属卡固定输出 `[core.appearance]` + `[core.persona]` +（若有）`[core.background]`，不含任何阶段块与示例；
   - **Layer 2（阶段稳定层）**：读取本轮冻结的 `progression`，仅拼入当前唯一激活的 `[state: relationship=X]`、唯一激活的 `[state: arc=Y]`、已解锁的 `[unlock: Z]`，以及通用 `[examples]` 与匹配当前 `X`/`Y` 的阶段专属口吻示例片段；
   - **Layer 4（本轮可变层）**：计算未锁定槽位中满足 `from` 可达条件的候选阶段与未解锁项，仅注入单行简目（`目标ID｜名称｜触发条件 when｜排除项 exclude`），绝不泄露目标阶段的内部设定正文；
   - **内置防穿帮守则第 5 条（[dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts)）**：新增 `"5. 着装暴露与阶段边界连续性：严格延续当前在身着装、掀开位移或裸露状态，未经明确穿回整理不得自行恢复整齐衣着；严格贴合当前激活的关系阶段与知情边界回应，未解锁过往不得提前透露。"`
3. **`[[nd:scene]]` 提名与 `StageProgressionVerifier` 独立复核（方式 1.B）**：
   - `sceneLedgerPatchSchema` 新增可选 `stageProposals: z.array(z.object({ slot: z.enum(["relationship", "arc", "unlock"]), target: z.string(), reason: z.string() })).max(4).optional()`；`mergeSceneLedgerPatch` **不直接把 `stageProposals` 写入 `progression`**，仅将合法候选提取返回给执行器（若当轮执行被中断且无有效提名则跳过复核）；
   - 回复事务提交后，后台启动 `StageProgressionVerifier`：
     - 过滤掉已被用户锁定的槽位、不在可达集合内的目标或已处于目标状态的冗余提名；
     - 统一经 `ResourceService.claimModelCall` 声明租约、纳入 `hasExternalWork(roleId)` 停机/删除排空，并调用 `startModelCall`（`executionId: null, taskId: null, purpose: "user_chat", callKind: "other"`，归入 `DL-183` `dialogue` 用量且不污染任务主调用统计，`maxOutputTokens = 512`），首次判定仅使用截至提名助手消息的材料，按下述规则组装；输出沿用 `decisions` 数组，逐项返回 `slot / target / approved / reason`。
     - **角色与预设**：冻结本轮角色设定中与信任、冲突、和解等有关的片段，以及已启用预设中的相关约束、当前及候选阶段的判据。每项提名附事实依据；证据不足维持原阶段，后续轮次可依据仍成立的事实补提。
     - **对话原文**：默认带同窗最近 6 个完整用户对话轮，含提名轮；一次已完成回复与其实际处理的全部用户消息算一轮。仅在提名涉及早先事件时，从截至该轮的最近 30 轮中按提名引用的消息或事件关键词选取相关原文，带消息 ID 和次序，去重后顺序排列。若模型输入预算不足，先舍弃较远旁证，标明材料缺失；关键证据缺失时维持原阶段。
     - **状态与心理**：随提名冻结角色当时与关系有关的状态字段及窗口关系动态；从同窗有效快照取最近 2～3 次相关状态变化。单列提名轮主角色的潜台词及此前最近 1～2 次心理转折，注明来源轮次，连续沿用同值只计一次。分组关闭、旧轮缺快照或未记录潜台词时留空。区分客观事件、角色当时已知事实和主观猜测；怀疑可支持戒备，确认背叛须有角色获知事实的证据。
     - **并发、快照同写与回退防竞态四保险**：
       1. 每个窗口维护在途复核句柄 `{ sourceMessageId, baseSceneVersion, promise, controller }`；
       2. 若用户在复核完成前立即发出下一轮消息，新执行在读取本窗 `sceneStateRecord` 前有界等待该 `promise`（上限 `8s`，同时绑定新轮 `running.controller.signal` 与角色停止信号——一旦用户连发触发 `supersedeWindow` 或停止角色立即中止等待），等待内通过则采用新阶段；超时则冻结原阶段完成该轮。迟到结果若窗口已前进，待新轮提交后以最新有效轮重新核对期间变化，仍满足才在新锚点按版本提交，保留原提名来源；不得改写已发回复。原提名已撤销、阶段已手改或槽已锁定时丢弃；
       3. 若用户对末轮执行删除或重新生成（`DL-204`），立即调用 `controller.abort()` 取消该轮复核；
       4. 复核通过落库时，在同一 SQLite 事务内校验 `window_scene_states.last_message_id === sourceMessageId` 与乐观锁 `version`，**同时更新 `window_scene_states` 与 `message_scene_snapshots`（`WHERE message_id = sourceMessageId`）中的 `progression`**（防止后续在第 N+1 轮执行回退时把第 N 轮已生效的阶段跃迁误回滚丢失），并广播 `scene_state_updated` SSE 事件；桌面端 `SceneStateModal` 同步支持三槽查看、手动切换（复用统一 `<Select>` 组件）与单槽锁定。

### 4.5 数据库版本、列校验清单与单角色迁移兼容

- **业务库升至 `V45` 并补齐严格列校验**：
  - `roles.definition_payload_json`、`window_scene_states.state_json`、`message_scene_snapshots.snapshot_json`、`role_dialogue_presets.config_json` 均为既有 JSON 列；`model_calls.call_kind` 复用既有合法值 `'other'`，`message_segments.kind` 保持 `'speech' | 'narration'`；
  - 为准确标识「首聊前可切换的初始开场消息」而不污染 `source_platform` 渠道语义，同步更新 [schema-business-base.ts](../../../apps/backend/src/storage/core/schema-business-base.ts)（`BUSINESS_SCHEMA_VERSION = 45`）、[schema-business-migrations-v2.ts](../../../apps/backend/src/storage/core/schema-business-migrations-v2.ts)（`44 -> 45` `addColumnIfMissing`）与 **[schema-business-verify.ts](../../../apps/backend/src/storage/core/schema-business-verify.ts)（`BUSINESS_COLUMNS.messages` 增补 `"is_opening"`，防止打开旧库抛 `STORAGE_ERROR`）**：`messages` 表新增 `is_opening INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1))`；
  - **单角色迁移包兼容（[role-transfer-data.ts](../../../apps/backend/src/application/transfer/role-transfer-data.ts) + [role-transfer-package.ts](../../../apps/backend/src/application/transfer/role-transfer-package.ts)）**：在 `PROJECTION.messages` 追加 `is_opening`，在 `TRANSFER_COLUMN_DEFAULTS.messages` 登记 `{ deleted_at: null, is_opening: 0 }`，并在旧版（`< V45`）角色包导入写表时对缺省行做 `is_opening ?? 0` 回填——既防止 `NOT NULL` 插入报错，又保证未含开场白角色的导出时间线指纹与旧版 100% 保持一致。

---

## 5. 分阶段验收标准与回归门禁

每一阶段完成编码后，必须先通过**实施方离线自验（`realServiceCalls = 0`）**，再经过**独立复核（Subagent 代码与契约审查）**，最后在具备本机配置时执行真实模型抽检留证。

### 5.1 阶段一验收标准（`DL-238` 对话格式指引与台本展现）

1. **提示词契约单测**：
   - 验证普通对话无预设、普通对话挂载自定义预设、故事模式三种组合下，面对面现场渠道均稳定包含「台词双引号 `“...”`、可见动作环境单星号 `*...*`、禁止正文展开内心独白（潜台词入 `subtext`）」指引；手机聊天渠道（`DL-233`）不含 `*...*` 动作与舞台标记指引。
2. **`replyFormat`、`segmentMessage` 多句切分与 TTS 净化单测**：
   - 含 `**加粗强调**`、`` `短词` `` 的角色对白（如 `*她叉腰笑道：*“这可是**头号机密**哦！”`）`replyFormat` 返回 `null`，正常切分为 `narration` + `speech` 两段，且严格满足 `content.slice(startOffset, endOffset) === text`；
   - **长引号多句断句与相邻引号不粘连测试**：`“今天外面风好大啊。我刚泡了热茶，你要不要先喝一口暖暖身子？”` 按标点正常切分为多个无外层引号的 `speech` 句段；同行 `“嗯。”“换好啦。”` 不把中间 `”“` 切入气泡正文；
   - 围栏代码块、GFM 表格、JSON 对象仍准确返回 `'markdown'` / `'literal'`；句首/句尾括号动作 `（耳根微红）` 切为无外层括号的 `narration`；引号内自然括号 `“车站（东门）”` 保留在 `speech` 内不误拆；
   - `VoiceService.resolveSegmentSpeech` 将 `这可是**头号机密**哦！` 净化为 `这可是头号机密哦！` 再送入合成器。
3. **桌面渲染器与样式门禁**：
   - `cd apps/desktop/renderer && npm run check`（`tokens:check` + `lint:styles` 0 违规 + `typecheck`）、`npm test` 与 `npm run build` 全过；
   - 新增渲染单测与 Electron `dialogue-layout` 验证：短台词气泡在标准窗与 `720×540` 最小窗下均随内容收缩（不再撑满 94%/96% 宽）、故事模式下剥去引号的 `speech` 句段在 `ReplyContent` 与 `HistoryPanel` 仍保持 `.dialogue-story-speech` 强调样式、含 `**重音**` 句段保留小喇叭且点击推进正常、同轮多句仅末句显示时间戳。

### 5.2 阶段二验收标准（`DL-237` 单服饰锚点、前置选衣与四态连续着装）

1. **上下文单锚点与按需衣柜测试**：
   - 角色拥有 4 套服饰时，常规对话出站模型请求的 `systemBlocks` / `turnContext` **不包含其他 3 套未穿服饰的名称或描述**，仅含当前 1 套完整服饰锚点；
   - 模型调用 `wardrobe_list` 成功返回全部 4 套服饰信息，且动态页 `GET /v1/roles/:roleId/feed/actions` 不为该只读查询生成动态卡片；
   - **内联跨套换装与前序句段保留测试**：即使衣柜仅有 2 套纯主页立绘（无表情差分、未开 TTS），模型输出 `"等我一下。"[[nd:outfit=睡衣]]"换好衣服啦。"` 仍 0 标签泄漏，第 1 句保留原服饰 `outfit_id`，第 2 句切换为睡衣 `outfit_id`，提交后 `role.state.outfitId` 与窗口 `roleAttire` 同步更新为 `intact` + 睡衣。
2. **对话前每日选衣与生命周期排空测试**：
   - 模拟冷启动、系统休眠唤醒与跨 `07:00` 晨间三个场景（衣柜 3 套，`outfitReviewedOn` 为昨日）：在发送任何用户消息前，`DailyOutfitCoordinator` 仅发起 1 次无工具轻量调用即更新今日 `outfitId`、记入 `autonomy` Token 账本并发布 `FeedEventHub` 状态刷新；同日再次启动或并发触发 0 次重复调用；验证模型维护期避让与角色停机/删除时在途调用正常排空；
   - **连续特殊剧情保护断言**：当任一直接对话窗口处于 `clockMode = "story"` 或 `roleAttire.state = "nude" | "modified" | "custom"` 时，晨间选衣完成后该窗口内的 `roleAttire` 原样保持不被覆盖。
3. **复杂与亲密场景连续多次穿脱及 `img2img` 防穿帮测试（重点验收）**：
   - 构造 5 轮连续剧情链：`intact`（穿白衬衫+百褶裙+蕾丝黑丝）→ 第 1 轮上衣掀开（`modified`）→ 第 2 轮脱去衣裙**只穿丝袜**（`modified`，验证第 3 轮请求中置顶 `effectiveClothing` 保留黑丝细节、不含“穿着白衬衫”，同时原套装备查标明未穿在身）→ 第 3 轮全裸入浴（`nude`，零在身衣物词）→ 第 4 轮从床边拾起白衬衫单件披上（`modified`，验证能从原套装备查取回白衬衫材质细节）→ 第 5 轮穿戴整齐恢复（`intact`，自动恢复原套装完整锚点）；
   - 验证过场图规划器与 `comfyui-generator.ts`（含 `text2img` 与 `img2img` `full_scene` 模式）在「只穿丝袜」与「全裸」快照下构造的正向提示词显式携带当前在身着装覆盖描述、不含已脱上衣与百褶裙锚点；验证 `DL-204` 删除末轮后 `roleAttire` 精确回退上一轮快照。

### 5.3 阶段三验收标准（`DL-235` + `DL-236` 专属角色卡、导入与三槽复核切换）

1. **多格式解析、专属规范校验与勾选开关测试**：
   - 使用真实夏澄样卡转化出的 `nowadays-role-card/v1` 样卡测试：准确解析 `core.appearance`、`core.persona`、`relationship` / `arc` / `unlocks`、带 `init` 的多开场白、分阶段示例与全卡 `{{char}}` / `{{user}}` 宏替换；
   - 故意注入未知阶段 ID、缺 `core.appearance`、以及在外貌块写入“身穿黑色连衣裙配白丝袜”，分别验证硬错误拦截与服饰污染预览告警及 `acknowledgeWarnings` 确认闭环；
   - 测试酒馆 V2/V3 `.json`、带 `tEXt(chara)` 与 `zTXt/iTXt(ccv3)` 的 `.png` 角色卡（验证 `importAvatarAsDefaultOutfit` 与 `importWorldbook` 勾选/取消双分支、已有角色更新保留自建独立世界书与防重名立绘），以及带 `- # 标题` 大纲缩进壳的自写 `.md` 原稿保真导入；
   - 验证运行中角色调用 `POST /v1/roles/:roleId/import-card` 被 `ROLE_CONFIG_WRITES` 停机守卫拦截，停机更新（含内置主角色夏澄 `adminSeat`）后历史对话与事件记忆 100% 保留。
2. **开场白种子执行、首聊前切换与协议兼容测试**：
   - 导入含 2 条开场白（分别绑定 `init: relationship=friend` 与 `init: relationship=enemy`）的专属卡：新建后主窗口自动存在带已完成种子 `execution_id` 的首条开场消息；验证首聊前可正常切换开场白（同步更新 `progression` 并推送 SSE）、可软删除开场白（不报 409）且删除后仍可重选恢复、可对开场白发起过场图规划，以及首轮向 OpenAI / Gemini / Anthropic 序列化请求均合法（Anthropic `messages[0].role === "user"` 不报 400）；用户发送首条消息后再次请求切换返回 `409 OPENING_LOCKED_AFTER_USER_MESSAGE`。
3. **三槽零剧透隔离、快照同步与方式 1.B 独立复核测试**：
   - 处于 `friend` 阶段时，断言送往主模型的 Layer 1（含 `corePayloadJson` 且覆盖 `adminSeat` 角色）/ Layer 2 / Layer 4 全文**完全不含** `enemy` 阶段设定正文与未解锁 `unlock` 正文，且连续两轮普通对话 Layer 1 与 Layer 2 字节级 100% 一致；
   - **防误切测试**：用户开玩笑吐槽一句，主模型即使误提 `stageProposals: [{ slot: "relationship", target: "enemy" }]`，独立复核器依据 `exclude: "日常玩笑拌嘴"` 判 `approved: false`，下一轮仍保持 `friend`；
   - **等待内跃迁与跨轮回退保留测试**：第 N 轮剧情发生明确背叛事实，主模型提交 `enemy` 提名，用户在复核未返回前立即发第 N+1 轮消息——执行器有界等待复核通过后，第 N+1 轮立即装入 `enemy` 块；随后对第 N+1 轮执行删除/重生成（`DL-204`），因第 N 轮 `message_scene_snapshots` 已同事务回写新阶段，窗口准确保留第 N 轮已生效的 `enemy` 阶段；若继续删除第 N 轮，则回退至 `friend`（首轮无前序快照时回退卡片 `default` 并保留 `locked` 开关）；
   - **复核输入与时序**：捕获离线模型实际请求。构造 31 轮历史（含一轮用户连发），校验最近 6 轮完整、30 轮内早先承诺按需补入、第 31 个倒数轮次及其他窗口内容排除；状态重复只保留变化，潜台词缺失或分组停用时保持缺省。对照「怀疑泄密」与「亲自确认泄密」判例；验证无提名零调用、漏提后可补提。模拟复核耗时 9 秒且新轮发生和解，断言新轮保持冻结阶段、旧提名无法覆盖和解，删除原轮或手动锁定后迟到结果失效。
   - **V45 校验与角色包兼容测试**：旧 V44 业务库升级至 V45 通过 `schema-business-verify.ts` 严格列校验；V45 导出再导入后 `is_opening`、`roleAttire` 与 `progression` 完整还原，旧 V44 包导入零报错且无开场白角色时间线指纹不变。

### 5.4 全仓收口门禁

全部三阶段完成后执行：
- 后端：`cd apps/backend && npm run typecheck && npm test`；
- 桌面渲染器与壳：`cd apps/desktop/renderer && npm run check && npm test && npm run build`、`cd apps/desktop && npx -y node@24 --test tests/unit/*.test.cjs`；
- 定向 Electron E2E：`dialogue-layout`、`dl206-stage-frame`、`settings-workspace`、`workflow-real-backend-chain`；
- 文档与仓库卫生：`node scripts/check-docs.mjs`、`node scripts/check-repo-hygiene.mjs` 均 0 错误。

---

## 6. 独立架构与源码契约复核记录（2026-12-06）

由独立复核子代理（`Independent Plan Auditor`）对照 `DL-235`～`DL-238`、[前端设计规范](../../specs/frontend-design-system.md) 与前后端真实源码执行逐行契约审计，共识别 **6 项 `P0` 阻断冲突、7 项 `P1` 边界偏差、3 项 `P2` 完善项**，均已合入上文第 2～5 节正文定稿：

| 级别与编号 | 独立复核发现的真实源码冲突点 | 正文已落地的闭环补正位置 |
| --- | --- | --- |
| **P0-1** | `roleCardPayloadForDialogue` 未剔除 `nowadaysCard` 会把全部未激活阶段与未解锁秘密经 `corePayloadJson` 拼入 Layer 1；`splitRoleCardForDialogue` 在 `adminSeat` 分支短路绕过专属卡阶段拆分 | **§4.4.2 / §5.3.3**：`roleCardPayloadForDialogue` 显式剔除 `nowadaysCard` 与 `alternate_greetings`；`splitRoleCardForDialogue` 对含 `nowadaysCard` 角色统一拆分核心块，同时保留 `conversation-prompt-builder` 的 `DL-153` 管理员头置顶 |
| **P0-2** | 无 `execution_id` 的开场消息会导致 `LatestMessageOperations` 软删报 `409`、`appendStreamEvent` 与 `SceneImageService` 外键/非空报错、`evidenceRoundShieldSql` 24h 护盾失效，且 `toAnthropicMessages` 首条为 `assistant` 时必报 HTTP 400 | **§4.3.1～4.3.2 / §5.3.2**：写入开场白时同事务创建已完成种子 `executions` 并绑定 `execution_id` 与快照，切换时原位复用 `message_id`；`toAnthropicMessages` 对齐 `google-gemini.ts` 前置补齐触发 `user` 消息 |
| **P0-3** | 全台词加 `“...”` 会触发 `message-segments.ts` 的 `quoteDepth > 0` 锁死多句断句；剥去外层引号后 `ReplyContent` / `HistoryPanel` 的 `DL-212` 故事对白高亮失效；`VoiceService.resolveSegmentSpeech` 未剥 `**重音**` 星号 | **§2.3～2.5 / §5.1**：先提取成对引号剥壳并赋独立 `spanIndex` 再在 `quoteDepth === 0` 下自然断句；故事模式对已剥壳助手 `speech` 句段直接应用 `.dialogue-story-speech`；`VoiceService` 合成前统一清洗重音符号 |
| **P0-4** | 纯立绘无差分且未开 TTS 时 `inlinePerformance` 未初始化导致 `[[nd:outfit=...]]` 原文泄漏；`insertMessageSegments` 终态 `UPDATE` 会用最后一套衣服覆盖同轮前序句段，且剥引号内缩后偏移匹配错位 | **§3.2 / §5.2.1**：初始化门禁扩至 `wardrobeCount >= 2` 并加出口兜底剥离；删除整条覆盖 `UPDATE`，改为按 `directive.offset < segment.endOffset` 推进滑动服饰/立绘/差分状态，并同步复原窗口 `roleAttire` |
| **P0-5** | `StageProgressionVerifier` 异步通过后仅改 `window_scene_states` 未改第 N 轮 `message_scene_snapshots`，导致第 N+1 轮回退误丢已生效阶段；首轮回退/重置会清空专属卡 `default` 初始阶段与 `progression.locked` | **§4.4.1 & §4.4.3 / §5.3.3**：复核落库同事务回写 `sourceMessageId` 快照；无快照回退与重置时恢复卡片 `default` 初始阶段并保留 `progression.locked` |
| **P0-6** | `DailyOutfitCoordinator` 与 `StageProgressionVerifier` 缺 `startModelCall(executionId: null)`、`failOrphanedModelCalls` 孤儿清理、`ResourceService.claimModelCall`、`hasExternalWork` 停机/删除排空及 `FeedEventHub` 广播 | **§3.3.2～3.3.3 / §4.4.3**：放宽 `startModelCall` 可空 `executionId` 并全量清理孤儿 `running` 调用；两组件统一接入模型租约与外部在途排空，每日选衣经 `FeedEventHub.publish` 通知前端刷新立绘 |
| **P1-1～P1-7** | `img2img` 穿衣参考图导致 `nude`/`custom`/`modified` 穿帮；V45 漏改 `schema-business-verify.ts` 与旧包回填；`character_book` 漏勾选开关与 `role_worldbooks` 合并规则；未硬隔离 `DL-233` 手机渠道；漏改 `ChatPane` 与 `conversation.css` 响应式 `94%/96%` 气泡；更新卡重名立绘冲突；全卡 `{{char}}`/`{{user}}` 宏替换缺口 | **§2.1 / §2.5 / §3.4.4 / §4.2～4.5**：逐一补入 `img2img` 非 `intact` 正向覆盖词、`BUSINESS_COLUMNS.messages` 白名单、世界书与卡面立绘双勾选开关、手机渠道门控、全断点紧凑气泡与轮末时间、全卡动态宏替换 |
| **P2-1～P2-3** | 夜间休眠唤醒晨间选衣漂移与多角色并发尖峰；8s 复核等待未绑新轮 `supersedeWindow` 取消信号；`conversation.css` 色值豁免配额已满与渲染层文件上传方式 | **§2.5 / §3.3.1 / §4.3.1 / §4.4.3**：增加休眠唤醒幂等补偿与上限 2 并发节流；等待绑定新轮与停机 `AbortSignal`；前端严守 `--nd-*` 令牌并使用 `<input type="file"> + apiUpload` 与统一 `<Select>` |

### 6.1 关系阶段复核上下文源码核对（2026-12-06，设计对照）

- [ConversationStore](../../../apps/backend/src/storage/conversation/conversation-store.ts) 的 `listRecentMessages(windowId, limit)` 按消息条数从窗口最新位置读取。实施时新增带提名序号上界的完整轮读取，按助手 `execution_id` 与用户 `processed_by_execution_id` 归组，限定有效、已完成的直接对话，过滤软删、旧生成结果及无用户输入的开场白；同一回复处理多条用户输入时保留全部原文。
- [SceneLedgerStore](../../../apps/backend/src/storage/conversation/scene-ledger-store.ts) 已按助手消息保存、读取提交后的窗口快照；[scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 已有 `relationshipAndTone` 及 `present[].kind/mood/subtext`。可在上述轮次内比较相邻快照、只取主角色条目，并沿用分组开关。[执行器](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 在无账本且无需输出时可跳过场景提交，历史缺项须可读。
- [RoleStore](../../../apps/backend/src/storage/role/role-store.ts) 的角色当前态和版本与窗口快照分开保存。提名提交时需冻结当时的相关角色字段；对需跨轮比较的全局字段，随今后的助手消息快照保存最小投影，旧轮仅使用已有窗口材料。后台延时读取最新角色状态会混入提名之后的信息。
- 本次核对覆盖现有存储与执行入口；限界取轮、复核材料组装、迟到结果重判和第 5.3 节新增用例均待实施验证。

## 7. 第一阶段实施记录（2026-12-06）

- 现场普通与故事模式共享客观白描规则。手机回复的格式入口已单列，实际渠道路由由 DL-233 接入。新句段保留原文偏移，剥离台词引号和句外动作符号。格式未闭合的行沿用流式稳定边界，换行或终态后再释放句段。
- 桌面对话使用自适应气泡、框外动作侧线和轮末时间戳，故事历史兼容旧引号与新净台词。语音服务合成前统一净化句段文本。
- 离线自验通过后端类型检查及 47 项对话、故事和语音专项，渲染器令牌、样式、类型、测试及构建均通过。Electron `dialogue-layout` 覆盖标准窗、720×540 最小窗、故事历史高亮、轮末时间及重音台词配音入口。
- 独立实施复核与真实模型抽检待完成。

### 7.1 第一阶段独立实施复核（2026-12-06）

**结论：未通过。** 按 §2 与 §5.1 复核当前工作区。以下输入分别经句段函数、旧记录桌面投影、语音净化函数或故事组件静态渲染复现。

| 编号 | 复现与影响 | 补修后复验条件 |
| --- | --- | --- |
| R1（P1） | 旧版将 `*她叉腰笑道：*“这可是**头号机密**哦！”` 作为文档保存为单个 speech。升级后 `rowsForMessage` 直接展示旧段并开放喇叭；`resolveSegmentSpeech` 调用的净化函数保留动作和单星号。 | 用旧版单段记录打开对话和历史，核对动作展示并捕获离线合成器入参，确保只送入净台词。 |
| R2（P1） | `*她点头并说**好呀***“走吧。”` 的动作末尾恰好是行内重音。扫描器跳过加粗的闭合双星后，又因前一字符是星号拒绝动作闭合符，整段动作进入 speech。 | 断言输出为旁白和台词各一段、偏移可回切，只有「走吧。」可配音。 |
| R3（P2） | 普通对话漏写外引号时，`我在车站（东门）等你。` 被拆成两段台词和动作「东门」，播放时漏掉地点。 | 将句中语义括号保留在台词，覆盖现有句首、句尾独立动作回归。 |
| R4（P2） | 故事台词 `“请记住「明天见」这三个字。”` 去掉外引号后，`StorySpeech` 仅对「明天见」生成强调节点。当前识别旧混合句段的条件也命中了新句段内部的引用。 | 主对话、历史和搜索均强调整段；旧历史的混合叙述仍仅强调引号内对白。 |
| R5（P2） | 三行文档 `# 操作说明`、`*请仔细阅读*`、`以下说明分为三个部分。` 被判为普通回复。ATX 标题分支把任一星号起始行当成整篇是对白的依据，导致标题和说明被拆成演出句段。 | 该文档返回 markdown，同时保留对白主体带标题时的原有呈现。 |

独立离线复验通过后端类型检查及对话演出、内联演出、故事推进、语音四个专项（55/55），渲染器令牌、样式（46 个 CSS，0 违规）、类型检查、单测（352/352）与构建，以及 Electron `dialogue-layout`（1/1，覆盖 1280×800 和 720×540）。手机仅验证提示词构造分支，实际渠道路由归 DL-233。真实模型与外部语音服务未抽检。

### 7.2 第一阶段复核补修（2026-12-06）

- **R1**。旧整段记录在读取时还原动作与台词。保留原句段的一处播放入口，旧段多句台词按顺序合成。直接调用配音接口的离线测试已捕获净台词「这可是头号机密哦！」。
- **R2、R3**。重音闭合后允许紧邻的单星关闭动作。括号在句首、句间或其他已识别的独立片段后作为动作处理，句中语义括号保留在台词。专项断言动作、台词归类与原文偏移。
- **R4**。用原始消息与句段偏移确认已剥壳的故事台词。主对话、历史和搜索全文高亮，旧混合段沿用按引号局部高亮。
- **R5**。标题配单行斜体说明仍走文档展示。带标题且正文有成对引号对白时仍按句演出。

实施方离线自验覆盖后端类型检查及 48 项专项，渲染器令牌、样式、类型检查、单测与构建均通过。Electron `dialogue-layout` 验证了旧整段记录的对话与历史展示、播放入口及故事内引号台词在对话、历史、搜索中的全文高亮。补修待独立复验。

### 7.3 第一阶段补修后独立复验（2026-12-06）

五个原始用例均通过。R1 原例在旧记录投影中拆为动作和台词，离线配音接口捕获「这可是头号机密哦！」。R2 原例输出一段旁白和一段台词，原文偏移回切一致。R3 的「车站（东门）」与句首、句尾独立动作通过。R4 的台词内引号在对话、历史和搜索中均保持整段强调。R5 的标题加斜体说明返回 Markdown。R3、R4 本轮关闭，阶段一仍有以下三项待补修。

| 关联项 | 补测输入 | 实际结果与复验条件 |
| --- | --- | --- |
| R1（P1） | 旧整段 speech 保存纯动作 `*她把**旧书**合上。*`；旧故事整段保存 `她把**旧书**合上。“晚安。”` | 两例均投影为带原句段 ID 的台词行。兼容函数要求同时找到动作和台词，并始终按 chat 重切；配音取词分别保留整段动作和故事旁白。纯动作应无喇叭且接口拒绝合成，故事混合段只应送入「晚安。」。 |
| R2（P1） | `***轻轻**点头。*“走吧。”` | 加粗紧邻动作开头时，首个星号未被识别为动作起点。第一段仍为 speech。应还原旁白「**轻轻**点头。」并保留原文偏移，只有「走吧。」可播放。 |
| R5（P2） | 四行文档依次为 `# 安装说明`、`先打开设置页面。`、`“立即安装”按钮位于窗口右侧。`、`完成后重启应用。` | 引号开头的按钮名使整份文档返回 null，标题与说明被拆为台词。该输入应保留 Markdown，原有以对白为主体的标题用例仍应按句演出。 |

独立离线复验通过后端类型检查及五个对话和语音专项（61/61）、渲染器 check（46 个 CSS，0 违规）、单测（354/354）、构建及 Electron `dialogue-layout`（1/1，含 1280×800 和 720×540）。新增边界通过直接运行句段分类、旧数据桌面投影、配音取词与文档判定复现。真实模型和外部语音服务仍待抽检。

### 7.4 第一阶段新增边界补修（2026-12-06）

- **R1**。读取旧整段记录时带上执行保存的对话模式。有模式记录的旧故事按生成时的规则重切，模式缺失时沿用普通对话规则。纯动作显示为旁白，调用配音接口返回 `VOICE_SEGMENT_NOT_SPEAKABLE`。旧故事混合段的离线合成器收到「晚安。」。
- **R2**。动作起始符可以紧接一对加粗标记。新增边界验证旁白为「**轻轻**点头。」，台词为「走吧。」，两个句段均可按偏移回切原文。
- **R5**。标题下开头带引号的按钮说明保留 Markdown。整行由成对引号对白及可选动作构成时，仍可作为有标题的对白演出。

实施方离线自验通过后端 48 项专项、渲染器检查和单测、构建及 Electron `dialogue-layout`。新增边界待独立复验。

### 7.5 第一阶段新增边界独立复验（2026-12-06）

§7.3 留下的三个复现用例均通过。R1、R2 本轮关闭；R3、R4 回归通过。R5 的按钮说明已修复，仍有一项对白误判待补修。

- **R1**：旧纯动作显示为旁白；实际调用离线配音接口得到 HTTP 400 与 `VOICE_SEGMENT_NOT_SPEAKABLE`，模拟合成器调用数保持不变。旧故事按生成时保存的模式读取，同一接口返回 HTTP 200，模拟合成器收到「晚安。」。
- **R2～R4**：动作起首及末尾紧邻加粗的输入均保留旁白类别，台词「走吧。」独立，偏移可回切。句中「车站（东门）」与独立括号动作通过回归，带内部引号的故事对白在主对话、历史与搜索保留整段高亮。
- **R5（P2）**：按钮名起行的安装说明正确返回 Markdown。另用两行输入复核对白：第一行为 `# 门口`，第二行为 `“等一下。”*我推开门。*“进来吧。”`。`replyFormat` 返回 markdown，`segmentMessage` 输出一个整段；去掉标题后，同一正文正确输出台词、旁白、台词。当前标题判定只允许动作出现在一组引号对白的两端。复验条件为带标题时也保留两句对白的独立播放入口与中间动作，同时继续保留按钮安装说明的文档格式。

独立离线复验通过后端类型检查和五个对话、语音专项（61/61），渲染器 check（46 个 CSS，0 违规）、单测（355/355）、构建，以及 Electron `dialogue-layout`（1/1，含标准窗与最小窗）。真实模型及外部语音服务待抽检。

### 7.6 带标题的交替对白补修（2026-12-06）

- **R5**。标题格式判定与句段切分共用台词和动作扫描规则。正文一行可以任意交替出现成对引号台词和动作。安装说明中引号按钮名之后的说明文字仍让该行归入文档正文。
- 复验用例覆盖「等一下。」、中间动作和「进来吧。」的演出顺序，以及加粗、括号两种动作写法。标题与中间动作作为旁白，两句台词各有独立的播放句段 ID。所有句段偏移可以回切原文。
- 实施方离线自验通过后端类型检查与 62 项专项、渲染器检查与单测、构建及 Electron `dialogue-layout`。本次补修待独立复验。

### 7.7 第一阶段独立离线复验与提示词核对（2026-12-06）

R5 关闭，第一阶段 R1～R5 均已通过独立离线复验。运行原始输入后，标题「门口」和中间动作「我推开门。」成为旁白，两句对白「等一下。」「进来吧。」顺序正确，均可按偏移回切原文，桌面投影保留独立播放句段。引号按钮名开头的安装说明继续判为 Markdown。

通过正常发消息入口提交「你在哪里？」，在离线模型入口捕获本轮请求，确认 `turnContext` 含完整现场白描指引。让模拟模型返回无引号的「我在门口等你。」，原文照常落库并生成一个 speech 句段。生产代码对现场普通与故事对话均注入该指引，自定义对话预设启用时也保留。标题和示例剧情用于检验兼容性；现场提示词允许只写台词。真实模型遵循率与外部语音服务仍待抽检。

本次验证通过后端类型检查与五组专项（62/62）、渲染器 check（46 个 CSS，0 违规）、单测（356/356）及 Electron `dialogue-layout` 定向验收（1/1）。

## 8. 第二阶段实施记录（2026-12-06）

- 正常对话仅提供实际着装锚点。离线模型查询 `wardrobe_list` 时收到完整衣柜，动态过滤该只读查询。同轮换装按句段保存套装与立绘，纯立绘衣柜也能换装。撤销首轮换装会恢复换装前的窗口基准，后续回退优先读取上一条有效快照。
- 冷启动、活动恢复和清晨检查触发后台选衣。离线验收覆盖冷启动先选毛衣、续聊保持剧情雨衣，以及跨 07:00、维护期避让、并发触发只请求一次。同步调度入口以选衣资格为前提，空衣柜沿用既有调度时序。
- 四态着装随回复提交和回退。六轮离线剧情覆盖局部穿脱、只留单品、无衣物、临时装、重新穿回单件和恢复原套装。过场图规划读取目标轮快照，整幅图需要参考时使用定格句段对应服饰。场景面板显示实际着装。
- 后端类型检查与着装定向用例通过。全量后端 978/980，余项为管理工具恢复回滚、停机后立即导出的停机时序用例。渲染器检查、单测、构建及 Electron `dialogue-layout`、`dl206-stage-frame` 均通过。文档巡检零错误、零警告。
- 真实模型、外部生图服务及独立实施复核待完成。

### 8.1 第二阶段独立实施复核（2026-12-06）

**结论：DL-237 离线复核未通过。** 对照 §3 与 §5.2，标准中文引号换装、按需查询衣柜、带基准套装的连续六轮着装与末轮快照回退均通过。额外重放发现以下四项。

| 编号 | 复现与影响 | 关闭条件 |
| --- | --- | --- |
| S2-R1（P1） | 旧衣为外套、另有睡衣，两套均只有主页立绘。通过普通消息入口返回 §5.2 的半角引号原例 `"等我一下。"[[nd:outfit=睡衣]]"换好衣服啦。"`。净正文未泄漏标签，但两句被短句合并，落库仅有一个穿睡衣的句段。 | 分界位于换装标记时，前句继续绑定外套及其主页立绘，后句才切换睡衣；覆盖半角引号原例和已通过的中文引号用例。 |
| S2-R2（P1） | 角色已有衣柜套装，窗口保存 `custom`、`effectiveClothing=雨披`、`baseOutfitId=null`。提交一轮无换装指令、无场景补丁的普通对白后，窗口变为 `intact` 且雨披描述被清空。场景提交将缺少基准 ID 与换装共用同一重置分支。 | 普通续聊和重载保留特殊着装；补齐基准 ID 时仍保留在身描述，显式穿回衣柜套装时才复原。 |
| S2-R3（P2） | 选衣模型开始后按停机路径取消，再于同日按恢复入口请求并执行晨间检查。模型租约已释放，今日选衣日期仍为空，但总调用数停在 1。协调器发起调用即记录当天已尝试，恢复时直接跳过。 | 取消后，同日恢复且仍符合资格时允许完成一次选衣；已成功的同日请求继续去重。 |
| S2-R4（P2） | 旧快照的主角色 `appearanceDelta` 合法长度为 417 字符，「外套已经脱下，只穿蓝衬衫」位于末尾。归一化仅将前 400 字符复制至 `hairAndBodyDelta`，场景规划随后隐藏旧字段。实际规划请求缺少尾句，服饰锚点仍为「深色长外套」。旧字段原文仍在数据中。 | 将合法旧快照的造型事实完整传给后续对话与生图规划，覆盖接近旧字段 500 字符上限的输入。 |

独立运行后端类型检查、七个专项共 88/88、渲染器 check（46 个 CSS，0 违规）、单测 356/356、构建，以及 Electron `dialogue-layout` 和 `dl206-stage-frame`，均通过。S2-R1、R2 使用临时角色数据库和正常发消息入口，R3 使用协调器的 cancel/request/checkMorning 生命周期入口，R4 直接捕获规划器输出。§8 所列后端全量 978/980 为实施方记录。本轮未重跑全量，真实模型与外部出图待抽检。

### 8.2 第二阶段复核补修（2026-12-07）

- **S2-R1（换装边界防短句合并）**：[message-segments.ts](../../../apps/backend/src/domain/message-segments.ts) 的 `segmentMessage` 与 `settledMessageSegments` 支持传入 `breakOffsets`，在换装标记偏移处先拆分同行片段再执行断句与短句合并；[conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts) 在流式增量、正式提交与中断收尾时传入有效 `[[nd:outfit=...]]` 偏移。半角引号原例 `"等我一下。"[[nd:outfit=睡衣]]"换好衣服啦。"` 与无引号短句均稳定切为两段，前句保留原服饰与主页立绘，后句切换目标服饰，原有中文引号用例回归通过。
- **S2-R2（无换装续聊保留特殊着装与单套装复原）**：[scene-ledger-store.ts](../../../apps/backend/src/storage/conversation/scene-ledger-store.ts) 的 `commitTurnSceneState` 将「补齐缺失 `baseOutfitId`」与「显式换装重置为 `intact`」拆开：仅在 `outfitChanged === true` 或窗口尚无 `roleAttire` 时初始化为 `intact`，普通续聊仅补写 `baseOutfitId` 而保留 `modified`/`custom`/`nude` 及 `effectiveClothing`、`occlusionNote`、`hairAndBodyDelta`；同时将 [conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 的内联演出初始化条件放宽至衣柜可用服饰数 `>= 1`，使单套装角色处于特殊着装时也能通过 `[[nd:outfit=...]]` 显式穿回并复原 `intact`。
- **S2-R3（选衣取消后同日可重试）**：[daily-outfit-coordinator.ts](../../../apps/backend/src/application/conversation/daily-outfit-coordinator.ts) 改为仅在未触发 `AbortSignal` 取消时记录当日 `attempted`（并允许正在中止的旧任务完成后重新排入队列），同时确保取消状态下 `finishModelCall` 记为 `failed`。停机取消后同日恢复并执行 `request` / `checkMorning` 可完成选衣，成功后再进行同日去重。
- **S2-R4（旧快照接近 500 字造型事实无损传递）**：[scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 将 `roleAttire.hairAndBodyDelta` 长度上限对齐 `TEXT_LIMITS.presentAppearanceDelta`（`500` 字），`normalizeWindowSceneState` 不再对旧快照主角色 `appearanceDelta` 做 `400` 字截断，确保 `417`～`498` 字符末尾的穿着与造型事实完整进入后续对话提示词与过场图规划请求。
- **体验与交互顺手补齐**：[SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx) 与 [scene-state.ts](../../../apps/desktop/renderer/src/conversation/scene-state.ts) 补齐 `roleAttire` 四态／基准套装／遮挡／体表变化的编辑与只读套装名展示；[HistoryPanel.tsx](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx) 与 [ReplyContent.tsx](../../../apps/desktop/renderer/src/conversation/ReplyContent.tsx) 统一渲染普通模式、搜索命中与动作行的行内重音、破折号、行内代码与链接（同步 [voice-service.ts](../../../apps/backend/src/application/media/voice-service.ts) TTS 清洗）；[ChatPane.tsx](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx) 与 [conversation.css](../../../apps/desktop/renderer/src/styles/conversation.css) 将轮末时间并入操作栏、统一同轮台词／动作间距并放宽文档气泡上限；[Conversation.tsx](../../../apps/desktop/renderer/src/pages/Conversation.tsx) 按舞台实际穿着计算缺失差分提示与立绘作用域；[daily-outfit-coordinator.ts](../../../apps/backend/src/application/conversation/daily-outfit-coordinator.ts) 增强选衣 JSON 容错；[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) 为纯立绘衣柜补充标签不可见规则；[agent-tools.ts](../../../apps/backend/src/application/conversation/agent-tools.ts) 在 `wardrobe_list` 返回差分 `assetId`；[scene-image-service.ts](../../../apps/backend/src/application/media/scene-image-service.ts) 去除 `img2img` 下已由 `cast` 承载的重复服饰覆盖拼接。

实施方离线自验（`realServiceCalls=0`）：后端 `typecheck`、9 组定向单测与集成测试 **105/105** 通过（上轮全量后端 **982/984**，余 2 项为既有停机时序用例），桌面渲染器 `check`（46 个 CSS，0 违规）、单测 **358/358** 与生产构建通过，Electron `dialogue-layout` 与 `dl206-stage-frame` E2E 通过，文档巡检 0 错误 0 警告、仓库卫生 0 错误。本次补修待独立复验，真实模型与外部出图待抽检。
