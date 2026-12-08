# 对话白描台本（DL-238）与四态着装换装（DL-237）实施与复核记录

2026-12-07 · 本文件归档已完成的 **DL-238（第一阶段）** 与 **DL-237（第二阶段）** 实施、独立复核与补修记录。原方案中未实施的旧版阶段三（单卡 YAML 三槽 `nowadays-role-card/v1`）已作废删除，新的三阶段完整开发计划见 [对话上下文底座、统一规范多阶段角色卡与系统级预设开发计划](./dialogue-context-staged-cards-and-presets-plan.md)。

---

## 1. 第一阶段：对话客观白描格式指引与台本精修（`DL-238`）

### 1.1 实施范围（2026-12-06）

- 现场普通与故事模式统一注入客观白描规则；手机回复格式分支独立预留（实际渠道路由由 `DL-233` 接入）。
- [reply-format.ts](../../../apps/backend/src/domain/reply-format.ts) 收窄整条文档降级判据，仅块级结构（围栏代码块、GFM 表格、多行列表/引用、非对白主体 ATX 标题）返回 `'markdown'`；行内 `**重音**`、`` `代码` `` 与 `[文本](链接)` 保留自然句段演出。
- [message-segments.ts](../../../apps/backend/src/domain/message-segments.ts) 严守 `content.slice(startOffset, endOffset) === text` 偏移不变量，完成成对引号剥壳与独立 `spanIndex` 断句、星号与句外独立括号动作剥壳，保留引号内及句中语义括号。
- [voice-service.ts](../../../apps/backend/src/application/media/voice-service.ts) 合成前统一执行净台词清洗（剥除重音星号、行内代码反引号与链接 URL），仅 `speech` 句段开放合成。
- 桌面端 [ReplyContent.tsx](../../../apps/desktop/renderer/src/conversation/ReplyContent.tsx)、[ChatPane.tsx](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx)、[HistoryPanel.tsx](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx) 与 [conversation.css](../../../apps/desktop/renderer/src/styles/conversation.css) 完成自适应紧凑气泡、框外侧线动作、同轮紧凑间距、轮末时间戳与故事对白高亮兼容。

### 1.2 独立复核与关闭记录（2026-12-06）

**最终结论：R1～R5 全部通过独立离线复验关闭，真实模型与外部语音服务待抽检。**

| 编号 | 独立复核发现的问题 | 补修与独立复验关闭结果 |
| --- | --- | --- |
| R1（P1） | 旧整段记录未按生成时模式重切，旧纯动作或混合故事段误开喇叭并把动作/旁白送入配音 | 读取旧整段记录按执行保存的对话模式重切；旧纯动作拒合成（`VOICE_SEGMENT_NOT_SPEAKABLE`），旧故事混合段离线合成器仅捕获净台词「晚安。」（关闭） |
| R2（P1） | 加粗紧邻动作起点或末尾（`***轻轻**点头。*` / `*...**好呀***`）时动作闭合识别失效 | 动作起止符兼容紧邻加粗标记，偏移回切原文一致（关闭） |
| R3（P2） | 漏写外引号时句中语义括号 `我在车站（东门）等你。` 被误拆为动作 | 仅句首/句间/独立片段后的括号归动作，句中语义括号保留在台词（关闭） |
| R4（P2） | 故事剥壳台词内含内部引用 `「明天见」` 时高亮退化为仅高亮内部引用 | 用原文与句段偏移区分新剥壳台词与旧混合段，主对话/历史/搜索均全文高亮（关闭） |
| R5（P2） | 带 ATX 标题文档（按钮名行/单行斜体说明）与带标题交替对白（`# 门口` + `“等一下。”*我推开门。*“进来吧。”`）判别边界错位 | 标题判定与句段切分共用扫描规则：按钮说明与纯说明文档保留 `'markdown'`，带标题交替对白保留独立台词与中间动作（关闭） |

- 复验基线（离线 `realServiceCalls = 0`）：后端 `typecheck` + 5 组专项（62/62）、渲染器 `check`（46 CSS / 0 违规）+ 单测（356/356）+ 构建、Electron `dialogue-layout`（1280×800 与 720×540）全过。

---

## 2. 第二阶段：单服饰锚点、对话前每日选衣与四态着装（`DL-237`）

### 2.1 实施范围（2026-12-06）

- 移除 Layer 2 常驻全柜列表，平时仅注入当前唯一实际在身着装；新增只读工具 `wardrobe_list`（[feed-actions.ts](../../../apps/backend/src/storage/conversation/feed-actions.ts) 不生成动态卡）与流式内联换装 `[[nd:outfit=...]]`（跨套切换差分白名单，按句段滑动状态落库）。
- 新增 [daily-outfit-coordinator.ts](../../../apps/backend/src/application/conversation/daily-outfit-coordinator.ts)，覆盖清晨 `07:00`+、休眠补偿、冷启动与活动恢复后台单步选衣，接入 `ResourceService.claimModelCall`、`hasExternalWork` 排空与连续剧情着装保护（不覆盖 `story` 时钟或 `modified`/`custom`/`nude` 状态）。
- [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 落地四态着装 `roleAttire`（`intact`/`modified`/`custom`/`nude`、`baseOutfitId`、`effectiveClothing`、`occlusionNote`、`hairAndBodyDelta`），并与 [model-planner.ts](../../../apps/backend/src/scene/model-planner.ts)、[scene-image-service.ts](../../../apps/backend/src/application/media/scene-image-service.ts)（含 `img2img` 防穿帮）及 [SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx) 打通。

### 2.2 独立复核发现（2026-12-06）与补修自验（2026-12-07）

**当前状态：S2-R1～S2-R4 及 10 项体验/健壮性细节均已补修并通过实施方离线自验（提交 `3e5cc5a`），待独立复验与真实模型/外部出图抽检。**

| 编号 | 独立复核发现的问题 | 2026-12-07 补修落实 |
| --- | --- | --- |
| S2-R1（P1） | 半角引号原例 `"等我一下。"[[nd:outfit=睡衣]]"换好衣服啦。"` 在换装边界被短句合并为单一睡衣句段 | [message-segments.ts](../../../apps/backend/src/domain/message-segments.ts) 新增 `breakOffsets` 在换装偏移处先拆段再合并；[conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts) 在流式/提交/中断全路径传入有效 `outfit` 偏移 |
| S2-R2（P1） | 处于 `custom` 且 `baseOutfitId=null` 时，普通续聊误将窗口重置为 `intact` 清空临时装 | [scene-ledger-store.ts](../../../apps/backend/src/storage/conversation/scene-ledger-store.ts) 将「补齐缺失 `baseOutfitId`」与「显式换装重置 `intact`」拆离；[conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 将内联演出衣柜门禁放宽至 `>= 1` 支持单套装角色穿回复原 |
| S2-R3（P2） | 选衣请求被停机取消后当日仍记为 `attempted`，同日恢复无法重试 | [daily-outfit-coordinator.ts](../../../apps/backend/src/application/conversation/daily-outfit-coordinator.ts) 仅在未取消时记录 `attempted`，允许中止任务排空后重入队并将取消的 `finishModelCall` 标为 `failed` |
| S2-R4（P2） | 旧快照接近 500 字的 `appearanceDelta` 归一化时被截断至 400 字 | [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 将 `hairAndBodyDelta` 上限对齐 `TEXT_LIMITS.presentAppearanceDelta`（`500`）并移除 `.slice(0, 400)` |

- 同步补齐项：`SceneStateModal` 补全 `roleAttire` 四态与基准套装编辑表单；`HistoryPanel` 统一行内重音/破折号/代码/链接渲染并与 TTS 净化一致；`ChatPane` 轮末时间并入操作栏与文档气泡扩宽至 `94%`；`Conversation.tsx` 按舞台实际穿着计算缺失差分与作用域；`daily-outfit-coordinator.ts` 增强 JSON 容错；`conversation-prompt-builder.ts` 为纯立绘衣柜补充标签不可见说明；`wardrobe_list` 返回差分 `assetId`；`scene-image-service.ts` 去除 `img2img` 重复服饰覆盖拼接。
- 实施方离线自验基线（`realServiceCalls = 0`）：后端 `typecheck` + 9 组定向测试 **105/105**（上轮全量 **982/984**，余 2 项为既有停机时序用例），渲染器 `check`（46 CSS / 0 违规）+ **358/358** + 构建，Electron `dialogue-layout` 与 `dl206-stage-frame` E2E 通过，文档与仓库巡检 0 错误。
