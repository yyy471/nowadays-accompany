# DL-210 窗口级实时场景与故事账本、对话稳定性与过场图联动方案及实施记录

> **创建日期**：2026-12-01  
> **关联决策**：[DL-210](../../161-digital-life-direction-decisions.md#dl-210-窗口级实时场景与故事账本对话一致性护栏与过场图联动) · [DL-202](../../161-digital-life-direction-decisions.md#dl-202-主对话-token-预算完整角色设定与按整理周期追加历史) · [DL-203](../../161-digital-life-direction-decisions.md#dl-203-对话可切换到故事模式并主动续写) · [DL-204](../../161-digital-life-direction-decisions.md#dl-204-消息操作按对话整轮) · [DL-206](../../161-digital-life-direction-decisions.md#dl-206-差分与下一句同帧切换) · [DL-193](../../161-digital-life-direction-decisions.md#dl-193-文生图固定画风人物和镜头随剧情变化)  
> **前端规范**：[前端设计规范](../../specs/frontend-design-system.md)

## 1. 背景与目标

对照本地 SillyTavern 预设 `Freaky Frankenstein 5.4 Internal States (2).json` 的结构化状态锚定机制与 Nowadays 现有对话/过场图实现，补齐以下核心短板：

1. **窗口级即时舞台状态缺失**：现有 `role.state` 面向跨窗口长期状态，缺少每轮维护的窗口级时空、场景固定视觉样貌、动态环境、在场站位/手持物/临时穿脱、配角档案与任务/伏笔账本。
2. **生图连续性锚点不足**：`ModelSceneImagePlanner` 此前仅能读取碎片消息、`textAnchors` 与上一张图 `previousScene.cast`，易发生地点装修风格跳变、光线漂移与配角换脸。
3. **对话护栏与世界书持续在线**：提炼 4 条中文对话一致性护栏（空间物理连续性、反全知、去复读/去 AI 说教腔、情绪内驱与推进感），并将账本地点与在场人物纳入世界书触发线索。
4. **第一人称兼容与静默按需 UI**：过场图默认第一人称 POV，特殊双人场景未填主角外观时自动背影/侧影/剪影兼容；主聊天流零噪音，在「演出设置」旁提供弹窗面板查看、手动编辑与清空重置。

## 2. 总体技术方案

### 2.1 数据结构与分层边界
- **业务库升级至 V38**：
  - `windows` 新增 `scene_ledger_enabled INTEGER CHECK (scene_ledger_enabled IS NULL OR scene_ledger_enabled IN (0, 1))`（`NULL` 跟随 `dialogue_mode === 'story'`，`0`/`1` 为显式覆写）。
  - 新增 `window_scene_states`：按 `window_id` 持久化最新合并后的 `WindowSceneState`、`version` 乐观锁与 `last_message_id`。
  - 新增 `message_scene_snapshots`：按助手 `message_id` 保存该轮提交后的场景快照与 `SceneChangeFlags`，用于历史过场图重画与 `DL-204` 末轮删改/重生成回退。
- **6 板块 `WindowSceneState`**：
  - `timeAndScene`：`clockMode`（`realtime` | `story`）、`storyTime`、`location`、`subLocation`、`fixedAppearance`、`weather`、`lightingAndEnv`。
  - `present`：在场人物数组（`name`、`kind`: `role|protagonist|npc`、`position`、`action`、`holding`、`appearanceDelta`、`mood`、`subtext`）。
  - `spatialRelations`：人物间相对距离与物理接触。
  - `characterProfiles`：非主角色配角的持久档案（`name`、`appearance`、`clothing`、`status`: `present|offscreen`、`offscreenLocation`、`offscreenActivity`、`knowledgeBoundary`）。
  - `goals`：活跃/已完成任务目标。
  - `relationshipAndTone`：本窗互动基调与关系张力。
  - `userLocked`：`windowRules`（窗口硬规则数组）与 `protagonistAppearance`（可选主角外观备注）——模型只读，合并补丁时严格忽略来自模型的修改。
  - `notes`：故事便签与伏笔（上限 10 条）。

### 2.2 流式剥离与上下文洁净（不破坏 `DL-202` 前缀缓存）
- 模型在回复最末尾输出 `[[nd:scene]]{...}[[/nd:scene]]` 增量补丁（空账本首轮填全，后续只写变化字段）。
- `AgentGraphRunner` 流式出口与 continuation 清理**先经 `InlineSceneTagParser` 剥离 `[[nd:scene]]...[[/nd:scene]]`，再经 `InlinePerformanceTagParser` 剥离 `[[nd:sprite=...;voice=...]]`**，防止 `[[nd:` 前缀冲突。
- 剥离后的纯净文本写入 `messages` 表与对话历史；出站时仅把**最新 1 份** `WindowSceneState` 写入 `Layer 4（turnRequired）`，`Layer 1/2` 稳定前缀与历史消息保持不变。

### 2.3 HTTP 接口契约（热生效，运行中生成时写删返回 `409 WINDOW_GENERATING`）
- `PATCH /v1/roles/:roleId/windows/:windowId/settings`：扩展 `sceneLedgerEnabled?: boolean | null`。
- `GET /v1/roles/:roleId/windows/:windowId/scene-state`：返回开关状态、有效状态、`state`、`version`、`updatedAt`、`busy`。
- `PUT /v1/roles/:roleId/windows/:windowId/scene-state`：用户手动编辑保存（校验 `WindowSceneState` 与可选 `expectedVersion`）。
- `DELETE /v1/roles/:roleId/windows/:windowId/scene-state`：清空重置（可选保留 `userLocked`）。

### 2.4 过场图联动
- 最新有效助手轮优先读取含用户手改的最新 `window_scene_states`；历史旧轮读取 `message_scene_snapshots`。
- `ModelSceneImagePlanner` 消费 `sceneSnapshot`，执行「第一人称 POV 优先 + 特殊双人场景未填 `protagonistAppearance` 时自动背影/侧影/剪影兼容 + 固定地点样貌沿用 + 临时穿脱叠加」。

### 2.5 桌面端接入
- 在 [Conversation.tsx](../../../apps/desktop/renderer/src/pages/Conversation.tsx) 工具栏「演出设置」旁增加「场景与故事」图标按钮；
- 复用 `ui/Modal`、`useConfirm`、`useMotionPolicy` 与 `--nd-*` 语义令牌实现 `SceneStateModal` 与 `conversation-scene-state.css`；
- 在「演出设置」弹窗内同步提供「启用场景与故事账本」开关。

## 3. 分阶段推进与复核记录

| 阶段 | 范围 | 执行方 | 状态 | 定向验证 |
| --- | --- | --- | --- | --- |
| 阶段 0 | 写入 DL-210 与开发方案文档 | 主进程 | 已完成 | `node scripts/check-docs.mjs`（0 错误 0 警告） |
| 阶段 1 | 领域模型、流式标签剥离、V38 迁移与仓储 | Claude CLI + 主进程复核 | 已完成 | `typecheck` + 5 组单测 48/48 通过 |
| 阶段 2 | 对话执行链、护栏提示词、世界书联动与 HTTP 接口 | Claude CLI + 主进程复核 | 已完成 | `typecheck` + 7 组集成/单测 44/44 + 3 组复跑 27/27 |
| 阶段 3 | 过场图规划器与生图服务联动 | Claude CLI + 主进程复核 | 进行中 | — |
| 阶段 4 | 桌面「场景与故事」按钮、弹窗与设置联动 | Claude CLI + 主进程复核 | 待开始 | — |
| 阶段 5 | 最终全量验收、卫生检查与状态归档 | 主进程 | 待开始 | — |

*(后续各轮 Claude CLI 开发结果、主进程复核意见与纠偏记录将按小节追加在本节下方。)*

### 3.1 阶段 1 复核与验证记录（2026-12-01）
- **实施方**：本机 `claude` CLI（`task-153`）。
- **主进程复核结论**：
  - `scene-ledger.ts` 覆盖 6 板块字段、`userLocked` 免疫模型补丁、配角按 `name` 合并、便签 10 条上限、世界书线索提取与 `Layer 4` 紧凑格式化；
  - `inline-scene-tags.ts` 正确处理 `[[nd:scene]]` 与 `[[nd:sprite=...]]` 共享 `[[nd:` 前缀的分片释放，不吞演出标签，非法 JSON 与断流均不泄漏；
  - SQLite V38 迁移幂等（`addColumnIfMissing` + `CREATE TABLE IF NOT EXISTS`），并同步完成 `role-transfer-data.ts` 与 `role-transfer-package.ts` 对旧包缺表与默认列的兼容。
  - 复核发现 `SceneLedgerStore.rollbackToLatestActiveMessage` 原写死 `lastMessageId: null`，已交由阶段 2 顺手修正为回退目标消息 `s.message_id`。
- **定向验证**：`npm run typecheck` 通过；Node 24 定向测试 5 文件（`scene-ledger-domain`、`inline-scene-tags`、`scene-ledger-store`、`storage-schema`、`role-transfer-package`）48/48 通过。

### 3.2 阶段 2 复核与验证记录（2026-12-01）
- **实施方**：本机 `claude` CLI（`task-205`）。
- **主进程复核结论**：
  - 修正 `rollbackToLatestActiveMessage` 回退 `lastMessageId` 并补齐单测断言；
  - `agent-graph.ts` 流式与 `continuation` 均先剥 `[[nd:scene]]` 再剥 `[[nd:sprite/voice]]`；
  - `conversation-prompt-builder.ts` 保持 `Layer 1`/`Layer 2` 字节级稳定，将 4 条中文护栏、最新 1 份场景账本与内联指令放入 `Layer 4`；
  - `conversation-execution-runner.ts` 在提交后、`dispatchAutomatic` 前合并补丁并落库 `window_scene_states` 与 `message_scene_snapshots`，并把地点与在场人物注入世界书匹配；
  - `conversation-service.ts`、`role-store.ts`、`http/schemas.ts`、`http/routes.ts` 补齐 `sceneLedgerEnabled` 热开关、`GET/PUT/DELETE /scene-state`（生成中返回 `409 WINDOW_GENERATING`）及 `DL-204` 末轮删除/重生成回退。
- **定向验证**：`npm run typecheck` 通过；`window-scene-ledger.test.ts` 等 7 文件 44/44 通过，续轮剥离复跑 3 文件 27/27 通过。

### 3.3 阶段 3 复核与定向验证（2026-12-01）
- **实施方**：本机 `claude` CLI（`task-237` + 修补 `task-366`）。
- **主进程复核结论**：
  - `scene-image.ts` 与 `scene-image-service.ts` 按目标消息是否为最新已完成／已中断助手消息分别取源：最新轮读取当前 `window_scene_states`（即时反映用户手改与 `protagonistAppearance`），保留该消息 `changeFlags`；历史旧轮仅读取该消息 `message_scene_snapshots`，无快照旧数据返回 `null`；
  - `model-planner.ts` 构建结构化 `sceneSnapshot` 载荷时显式剥离 `subtext` 与离场 `characterProfiles`，并通过 `hasSnapshotPayload` 守卫保证仅含 `windowRules`/`notes` 的账本不会注入空 `sceneSnapshot: {}`；系统规则落实第一人称 POV 默认不写主角入 `cast`、缺省 `protagonistAppearance` 时双人镜头仅背影／剪影以及 `auto` 触发结合 `changeFlags`。
- **定向验证**：`cd apps/backend && tsc --noEmit` 通过；Node 24 运行过场图 6 文件（`scene-image-planning`、`scene-image-auto`、`scene-image-core`、`scene-image-message-cancel`、`scene-image-layers`、`scene-image-ledger`）共 55/55 通过。

### 3.4 阶段 4 复核与定向验证（2026-12-01）
- **实施方**：本机 `claude` CLI（`task-378`）。
- **主进程复核结论**：
  - `apps/desktop/renderer/src/ui/icons.tsx` 新增 24×24 `1.7` 线宽 `notebook` 图标；`apps/desktop/renderer/src/conversation/api-types.ts` 与后端 `WindowSceneState` / `WindowSceneStateView` / `WindowSettingsInput.sceneLedgerEnabled` 字段完全对齐；
  - `apps/desktop/renderer/src/conversation/scene-state.ts` 实现纯逻辑归一化（过滤空条、裁剪 `windowRules` 20 / `notes` 10）、开关解析、基于归一化的脏检测及 `WINDOW_GENERATING`/`SCENE_STATE_VERSION_CONFLICT` 错误文案；
  - `apps/desktop/renderer/src/conversation/use-window-session.ts` 与 `session-events.ts` 接入 `sceneStateRevision` 递增与 `loadSceneState`/`saveSceneState`/`resetSceneState`；
  - `apps/desktop/renderer/src/conversation/SceneStateModal.tsx` 与 `apps/desktop/renderer/src/styles/conversation-scene-state.css` 完整呈现 7 个折叠分组、生成中只读横幅、409 冲突刷新、带「保留用户锁定规则」的 `useConfirm()` 重置及显眼「模型只读」标识；`apps/desktop/renderer/src/pages/Conversation.tsx` 在「演出设置」左侧紧邻放置图标按钮并在「演出设置」弹窗内同步开关，未改动消息气泡与对话主节奏。
- **定向验证**：`cd apps/desktop/renderer && npm run check`（`tokens:check`、`lint:styles` 46 个 CSS 零违规、`typecheck` 全过）、定向单测 4 文件（`scene-state`、`story-continue`、`conversation-scene-options`、`conversation-window-model`）41/41 通过、`npm run build`（2.54s）通过。

### 3.5 阶段 5 全量离线验收结论（2026-12-01）
- **通过范围与实测计数**：
  - 后端类型检查：`apps/backend` `tsc --noEmit` 通过（0 错误）。
  - 后端全量测试：`apps/backend/scripts/verify/run-tests.mjs` 与 `scripts/verify.mjs unit` 实跑 **919/920 通过**（DL-210 相关领域、内联标签、V38 迁移、导包兼容、对话流水线、回退、HTTP 路由与过场图规划全通）；评测用例 `backend-eval-tests` **8/8 通过**；动态集成 `feed-integration` **3/3 通过**；交付测试 `delivery-tests` 通过。
  - 后端离线验收 `apps/backend/scripts/verify/accept-offline.mjs`：16 个阶段矩阵（`p2-*` / `p3-*` / `p4-*` / `p5-*`）与 `process-smoke`、`delivery-tests`、`typecheck` 均通过（报告 `test-results/backend-acceptance/p5-2026-12-01T14-07-04-249Z-443b1e4e/summary.json`）。
  - 桌面端：`apps/desktop/renderer` `npm run check`（46 份 CSS 零违规、`tokens:check` 同步、`typecheck` 通过）、全量单测 **333/333 通过**、`npm run build`（Vite 构建通过）；桌面壳 `apps/desktop/tests/unit/*.test.cjs` **40/40 通过**（含脱仓生产包离线启动冒烟）；`apps/pi-mcp` `lifecycle.test.mjs` 独立串行 **7/7 通过**（`verify.mjs unit` 并发期间曾偶现 Windows `kill EPERM` 1 项，独立串行复跑全过）。
  - 文档与仓库卫生：`node scripts/check-docs.mjs`（14 核心、165 归档、0 错误 0 警告）；`node scripts/check-repo-hygiene.mjs`（993 跟踪文件、0 错误、2 个既有单文件大小超预算告警均非 DL-210 改动文件）。
- **既有非 DL-210 问题与未验证边界（如实记录）**：
  - `accept-offline.mjs` 中 `review-typecheck` 因既有 `src/model/outbound-fetch.ts(24,5)`（`dd6c27bd` / DL-209）缺少 `RequestInit.dispatcher` 类型声明失败；
  - `apps/backend/tests/integration/workspace-and-transfer-http.test.ts:252`（「HTTP 迁移：运行中导出 409，停机导出后新机预检映射并导入且默认停机」）返回 `409 ROLE_NOT_STOPPED (state: "stopping")`（同文件其余 9/10 通过；DL-210 未改动角色活动状态机与停止接口）；
  - 本次全部为离线模拟模型与单元测试／构建校验，真实大模型提示遵从度、真实生图、Electron 桌面端 UI 交互与白昼／夜澜视觉检查待后续实机联调与 E2E 确认。
