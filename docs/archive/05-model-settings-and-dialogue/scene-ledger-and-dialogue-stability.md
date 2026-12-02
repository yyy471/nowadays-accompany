# DL-210 窗口级实时场景与故事账本、对话稳定性与过场图联动方案及实施记录

> **创建日期**：2026-12-01  
> **关联决策**：[DL-210](../../161-digital-life-direction-decisions.md#dl-210-窗口级实时场景与故事账本对话一致性护栏与过场图联动) · [DL-202](../../161-digital-life-direction-decisions.md#dl-202-主对话-token-预算完整角色设定与按整理周期追加历史) · [DL-203](../../161-digital-life-direction-decisions.md#dl-203-对话可切换到故事模式并主动续写) · [DL-204](../../161-digital-life-direction-decisions.md#dl-204-消息操作按对话整轮) · [DL-206](../../161-digital-life-direction-decisions.md#dl-206-差分与下一句同帧切换) · [DL-193](../../161-digital-life-direction-decisions.md#dl-193-文生图固定画风人物和镜头随剧情变化)  
> **前端规范**：[前端设计规范](../../specs/frontend-design-system.md)
> **后续开发方案**见 [第 4 节 角色级对话预设实现方案](#4-角色级对话预设实现方案)。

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
| 阶段 3 | 过场图规划器与生图服务联动 | Claude CLI + 主进程复核 | 已完成（离线复核） | `tsc --noEmit` + 过场图 6 文件 55/55 通过 |
| 阶段 4 | 桌面「场景与故事」按钮、弹窗与设置联动 | Claude CLI + 主进程复核 | 已完成（离线复核） | 渲染器 `check` + 4 文件 41/41 + `build` 通过 |
| 阶段 5 | 最终全量验收、卫生检查与状态归档 | 主进程 | 已完成（离线复核） | 后端 919/920、离线矩阵 16 步、渲染器 333/333、文档与卫生检查 0 错误 |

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

## 4. 角色级对话预设实现方案

> 2026-12-02 · 方案已与用户逐项对齐（待同步修订 [161 持续决策记录](../../161-digital-life-direction-decisions.md) 中的 `DL-226` / `DL-210` 后实施）。当前已实现的窗口级预设以 [DL-226 现行契约](../../specs/conversation-performance-and-scene-images.md#35-窗口对话预设dl-226) 为准。
>
> **系统原生兼容红线（本版必保）**：本版实施必须完整做好系统原生能力的向下兼容——内置「系统预设」、现有内置场景账本字段、过场图规划器与世界书联动、既有窗口场景状态与逐轮 `message_scene_snapshots`、以及已有角色迁移包与原 `DL-226` 窗口预设配置均须平滑升级与无损读取。

每个角色选用 **1 份**对话预设，通用于该角色的所有直接对话窗口；各窗口独立维护实时场景状态与逐轮快照。预设内**无返回数据的纯文本条目直接作为提示词生效**，**有返回数据的场景条目由后端拦截并持久化到当前窗口，在对话页的「对话情景」浮层展示**。配置主入口位于「角色配置 → 扩展 → 对话预设」。

### 4.1 角色配置、预设管理与叠加模型

- **单角色 1 份预设 + 自由叠加系统内置能力**：
  - 取消原 `DL-226` 切入导入预设即强制关闭故事模式与场景账本的互斥限制。无论角色选用内置「系统预设」还是自定义／导入预设（例如 RPG 主题预设），均可独立开启或关闭：**「故事模式（详情内含空输入自动推进）」「内置场景分组」**以及**「内置 4 条一致性护栏」**（护栏独立开关，避免与导入酒馆预设自带文风／防复读规则冲突）。
- **三类条目与 B3 混合场景数据模型**：
  1. **普通文本条目（无返回数据）**：文风、规则、世界观约束等，开启后直接作为提示词生效，不出现在对话页「对话情景」页，仅提供启用开关。
  2. **Nowadays 原生结构化场景项（主力、最佳效果）**：
     - **内置场景分组（统一为 7 个固定分组键，消除前文 6/7/8 口径差异）**：`time_and_scene`（时空与场景）、`present_and_spatial`（在场人物与空间关系）、`character_profiles`（人物档案）、`goals`（目标账本）、`relationship_and_tone`（关系与基调）、`user_locked`（用户锁定）、`notes`（便签）。开启后直接联动世界书线索与过场图规划器。
     - **预设自定义结构化场景项**：支持任意主题自定义状态（如 RPG 预设的「当前等级」「拥有装备」「背包」），在预设条目上声明键名、展示标题、值形态（`text` 文本、`kv` 键值表、`list` 列表）与更新说明，统一通过 `[[nd:scene]]` 的 `custom` 动态数据区增量回填与卡片化展示。
  3. **轻量起止标签捕获项（酒馆兼容兜底）**：导入现成酒馆 Chat Completion JSON 时，纯文本条目直接生效；若某条自带状态栏输出指令（如 `<status>...</status>`），可在配置纸笺内为该条目可选配置一对起止标签，由后端流式剥离正文并按块存入窗口状态在「对话情景」页展示（本轮未输出该标签则保留上一轮内容）。
- **全局模板库与应用内编辑（方案 3A）**：
  - 在「角色配置 → 扩展」加入「对话预设」摘要行，显示当前预设名称和已启用的场景项数量；点击整行打开配置书 `Sheet`（草稿守卫、热生效无需停机、关闭后焦点归位）。
  - 纸笺内支持**选用预设、导入 JSON（原生 JSON 向下兼容 v1 并扩展 v2 场景项声明；酒馆 Chat Completion JSON 展示兼容条目、默认启用数与跳过原因）、应用内新建、编辑（增删普通条目／自定义结构化场景项／标签捕获配置／勾选内置场景组）、复制与删除全局预设**。
  - 每条左侧用 `Disclosure` 展开详情，右侧用 `Switch` 独立启停；预设切换器统一复用现有表单控件 `Select`（对齐配置页表单规范，避免 `DropdownMenu` 滚屏自动收起）。场景项的「启用」控制提示词注入、允许回填及（内置组）世界书／过场图联动；「在对话页显示」仅控制对话页情景浮层可见性，放在条目详情内。 [扩展区实现](../../../apps/desktop/renderer/src/components/config/role/RoleEditor.tsx) · [桌面规范](../../specs/frontend-design-system.md)
- **对话页入口与交互（方案 4B + 方案 2A）**：
  - 对话页「演出设置」保留本机播放、自动过场图与隐藏底栏，同时**保留「故事模式／空输入推进」快捷开关**（操作直接同步写回角色预设配置）；顶部展示当前角色预设只读摘要，并提供一键跳转至「角色配置 → 扩展 → 对话预设」。
  - 对话页保留笔记本按钮与「对话情景」浮层：**默认以简洁只读卡片展示**当前窗口中同时满足「已启用」「允许显示」「当前窗口有内容」的场景项（含内置分组、自定义结构化项与标签捕获块，并轻标注本轮刚变化的字段）；浮层内提供**一键切入就地编辑与确认清空**（回复生成中自动禁用，复用乐观锁 409 冲突刷新与「保留用户锁定规则」确认），不再将窗口场景编辑迁离对话页。 [现有场景编辑器](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx)

### 4.2 持久化、快照归属、热生效与兼容迁移

| 数据 | 归属与更新规则 |
| --- | --- |
| 全局预设模板库 | 复用 `app.sqlite` 的 `dialogue_presets`。保存预设定义（原生 v1/v2 与酒馆导入转换结果）、条目顺序、默认开关、场景项元数据与跳过清单；支持新建、导入、编辑、删除。 |
| 角色预设配置 | 写入角色业务库。角色选用并保存时固化该预设的**定义快照副本**，连同故事模式、自动推进、4 条护栏开关、内置场景组开关／显示及自定义条目覆盖一并保存；每次有效保存递增可追溯版本并按版本校验并发写入。修改或删除全局模板不影响已选角色，角色侧可按需显式点「同步模板更新」。 |
| 热生效写入策略 | 角色级预设保存接口登记至 [config-writes.ts](../../../apps/backend/src/http/config-writes.ts) 的 `ROLE_HOT_CONFIG_WRITES`（与 `worldbooks` 同级），运行中可直接保存，无需停机。 |
| 执行版本固化 | 创建执行时固化所用角色预设版本快照。普通发送、空输入续写与工具续轮读取同一份版本；进行中的执行不受新保存影响，新配置从下一次新执行生效。 |
| 窗口场景与迁移 | 沿用按窗口保存的 `window_scene_states`（JSON 向下兼容扩展 `custom` 自定义结构化区与 `capturedBlocks` 标签捕获区）和按回复保存的 `message_scene_snapshots`。单角色迁移包自包含角色预设快照版本、执行引用与窗口账本，目标机无需预先导入全局模板即可完整恢复。 |

- **系统原生与旧数据平滑升级**：
  - 升级时以角色默认主窗口当前保存的 `dialogue_mode`、`story_auto_continue`、`scene_ledger_enabled` 与原 `DL-226` `dialogue_preset_json` 初始化角色级预设配置；同角色其他子窗口原先若存在不同预设，配置纸笺给出一次性提示说明迁移采用了主窗口配置。
  - 原 `PATCH /v1/roles/:roleId/windows/:windowId/settings` 中升为角色级的预设字段（`dialoguePresetId`、`dialoguePresetToggle`、`dialogueMode`、`storyAutoContinue`、`sceneLedgerEnabled`）统一收口到角色级预设接口（过渡期按明确兼容策略处理，不静默丢数据）。
  - 旧窗口场景状态、旧 `message_scene_snapshots` 与旧执行记录（缺预设版本时保留已记录 `dialogue_mode`，其余按当前角色配置解析）均保持 100% 向下兼容读取。
- **末轮回退与重生成**：末轮删除／重生成沿用原轮预设版本并执行既有场景回退（覆盖内置组、自定义区与标签块，始终保留当前窗口 `userLocked`）；新发一轮采用角色最新保存版本。续写资格、执行领取及对话页快照统一解析角色配置。 [窗口设置存储](../../../apps/backend/src/storage/role/role-store.ts) · [执行领取](../../../apps/backend/src/storage/conversation/conversation-store.ts) · [对话服务](../../../apps/backend/src/application/conversation/conversation-service.ts) · [迁移投影](../../../apps/backend/src/application/transfer/role-transfer-data.ts)

### 4.3 上下文分层、增量回填、下游过滤与事务刷新

1. **提示词分层（方案 5A 前缀缓存优化）**：
   - **Layer 2（周期稳定区，仅直接对话）**：将本轮预设版本中已启用且无返回数据的**静态文本条目**按预设顺序放入 Layer 2，复用 `DL-202` 周期前缀缓存，避免长酒馆／RPG 预设每轮重复计费或在 `optional` 预算紧张时被静默截断；自主活动与后台反思不加载对话预设，不污染 `Layer 1`。
   - **Layer 4（本轮可变区）**：从当前窗口读取最新账本，依据同一份启用场景项清单仅注入**最新 1 份**已启用场景数据（内置 7 组中已启用项 + 已启用 `custom` 结构化项 + 已启用 `capturedBlocks` 最新值）、可选的内置 4 条一致性护栏以及当前允许模型回填的字段／标签格式说明。若无任何允许模型更新的场景项，完全省略补丁输出指令。
2. **流式剥离与无歧义局部增量回填**：
   - 沿用 `InlineSceneTagParser` 先于 `InlinePerformanceTagParser` 剥离 `[[nd:scene]]...[[/nd:scene]]`，并在配置了 B3 标签捕获项时串联可选的自定义起止标签剥离器（同样在流式出口拦截，未闭合断流绝不外泄到聊天正文）。
   - **消除局部更新与整组替换的字段歧义**：在 [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 补丁契约中新增显式局部合并字段 `upsertPresent` / `upsertGoals`（按 `name` / `title` 局部更新、缺席保留）以及自定义结构化区 `custom`（按自定义项 key 增量更新、显式 `removeCustomKeys` 才删）；原 `present` / `goals` 整组替换语义保持向下兼容，不破坏既有测试与历史提示。`userLocked` 继续严格只读。
3. **同事务持久化、零竞态刷新与下游一致过滤**：
   - 按本轮预设版本白名单过滤允许更新的内置组、自定义键与捕获标签后再校验合并，并将**回复提交、窗口场景账本与该轮场景快照纳入同一数据库事务**（或在落库完成后推送独立 `scene_state_updated` SSE 事件），彻底消除现有代码中先推 `message_completed` 后写账本引发的前端读旧版本竞态。
   - 模型补丁格式有误、缺块或生成中断时，窗口保留上次确认状态（并保留快照格式告警），不影响有效回复正常展示。
   - **世界书与过场图一致过滤**：世界书线索提取与 [model-planner.ts](../../../apps/backend/src/scene/model-planner.ts) 均按本轮启用的内置场景分组过滤场景状态，防止停用期间过时的地点／配角数据误触发世界书或误导过场图构图；自定义结构化项与标签捕获块默认不注入过场图 `sceneSnapshot`。
   - 停用期间有新对话的场景项重新开启后，情景浮层先标「上次记录」，收到该项新的有效更新后恢复正常展示。 [提示词构建](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) · [场景合并](../../../apps/backend/src/domain/scene-ledger.ts) · [执行提交](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts)

例如书房里有两位在场人物，模型只报告 A 摔倒在地、咖啡洒在身上且手机掉落；后端经 `upsertPresent` 局部更新 A 的位置、动作、手持物、临时外观与情绪，另一位在场人物、书房固定样貌与未变化的 RPG 等级／装备自动保留，聊天正文继续流畅呈现，情景浮层在落库后即时原位刷新。

### 4.4 实施顺序与验收

| 阶段 | 交付 | 验收 |
| --- | --- | --- |
| 1 | 角色预设版本与快照副本、全局模板增删改查、热生效登记、旧窗迁移与执行固化 | 同一角色两窗共用预设、账本各自独立；原有系统预设与旧窗口／旧快照无损升级；修改或删除全局模板不影响已选角色；重启及角色包迁移自包含恢复。 |
| 2 | Layer 2 静态预设缓存、B3 双轨回填（`upsertPresent`/`upsertGoals`/`custom` + 标签剥离）、同事务落库刷新、世界书与过场图一致过滤 | 关闭组的提示、回填、世界书与过场图一致；局部更新单个人物或 RPG 某字段时其余记录完好保留；标签捕获不漏正文；覆盖无变化、格式失败、中断、生成中切预设、末轮删改回退与 Layer 2 缓存稳定。 |
| 3 | 角色配置纸笺（3A 新建/导入/编辑/删除与 B3 配置）、演出设置快捷开关（4B）及对话页只读+就地编辑浮层（2A） | 覆盖导入原生/酒馆 JSON、新建 RPG 预设、叠加故事模式与护栏开关、只读卡片与就地编辑保存/清空、409 冲突刷新；检查白昼／晚风、`720×540` 最小窗口、`Select` 与 Esc、焦点归位及减少动效。 |

后端扩充现有故事续写、窗口场景账本、过场图联动、上下文前缀缓存及角色迁移用例；桌面跑渲染器检查、单测、构建及 Electron 定向回归，实施后单独登记独立复核结果。 [故事续写测试](../../../apps/backend/tests/integration/story-continue.test.ts) · [窗口场景账本测试](../../../apps/backend/tests/integration/window-scene-ledger.test.ts) · [Electron 对话用例](../../../apps/desktop/tests/e2e/dialogue-layout.e2e.cjs)

### 4.5 实施与离线自验记录（2026-12-02）

- **已完成实施范围（待独立复核与真实模型联调）**：
  - **后端域模型与存储（V40）**：重构 [dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts)（B3 三类条目、7 组统一内置场景键、原生 v1/v2 与 SillyTavern 导入含 `skippedDetails`、手动建模与自由叠加解析）、新增 [inline-capture-tags.ts](../../../apps/backend/src/domain/inline-capture-tags.ts) 流式自定义起止标签提取，扩展 [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) 支持 `upsertPresent` / `upsertGoals` / `custom` (`text`/`kv`/`list`) / `removeCustomKeys` / `capturedBlocks` / 预设白名单过滤与 `extractChangedSectionKeys`；角色业务库升至 `BUSINESS_SCHEMA_VERSION = 40`（`role_dialogue_presets`、`role_dialogue_preset_versions`、`executions.dialogue_preset_version`、`window_scene_states.section_meta_json` 及 V38/V39 回填迁移，含 `migratedFromMixedWindows` 提示），新增 [role-dialogue-preset-store.ts](../../../apps/backend/src/storage/role/role-dialogue-preset-store.ts) 与全局模板 CRUD [dialogue-preset-store.ts](../../../apps/backend/src/storage/conversation/dialogue-preset-store.ts)，单角色迁移包扩展快照版本与账本往返兼容。
  - **HTTP 与执行运行链路**：`PUT /v1/roles/:roleId/dialogue-preset` 与 `POST .../sync` 登记为热生效写入；`GET/POST/PATCH/DELETE` 全局模板与复制接口就绪；`beginExecution` / `beginStoryContinuation` / `beginTaskContinuation` 固化 `dialogue_preset_version`；直聊静态 `prompt` 进入 Layer 2（[conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts)），Layer 4 按启用清单与 `guardrailsEnabled` 注入最新场景、可选 4 条护栏与增量补丁/捕获指令；[agent-graph.ts](../../../apps/backend/src/application/conversation/agent-graph.ts) 串联 `InlineSceneTagParser -> InlineCaptureTagParser -> InlinePerformanceTagParser`；[conversation-execution-runner.ts](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 与 [conversation-store.ts](../../../apps/backend/src/storage/conversation/conversation-store.ts) 在同一提交事务内落库场景变更并在 `message_completed` 前发出 `scene_state_updated`；世界书与 [scene-image-service.ts](../../../apps/backend/src/application/media/scene-image-service.ts) 仅消费已启用内置场景分组。
  - **桌面前端（3A / 4B / 2A）**：新增 [DialoguePresetPanel.tsx](../../../apps/desktop/renderer/src/components/config/role/DialoguePresetPanel.tsx) 与纯辅助模块接入 `RoleEditor` 扩展区（模板新建/导入/编辑/复制/删除、7 组与条目启停、4 条护栏、故事模式与同步更新）；重构 [DialoguePresetSettings.tsx](../../../apps/desktop/renderer/src/conversation/DialoguePresetSettings.tsx) 为只读预设摘要 + 去配置跳链 + 故事模式快捷同步；重构 [SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx) 为 2A 默认只读卡片视图（「本轮更新」/「上次记录」标记）+ 一键切换行内编辑、KV/List/捕获块编辑及保留锁定区清空。
- **离线自验结果（仓库 `.tools/node-v24`，`realServiceCalls = 0`）**：
  - **后端**：`npm run typecheck` 通过；10 组定向单测与集成测试 `75/75` 通过（覆盖 `dialogue-preset`、`inline-capture-tags`、`scene-ledger-domain`、`scene-ledger-store`、`storage-schema`、`role-transfer-package`、`story-continue`、`window-scene-ledger`、`scene-image-ledger`、`role-dialogue-presets`）；`accept-offline.mjs` 21 步中 `typecheck`、`delivery-tests`（5/5）、`process-smoke` 与 16 项 P2～P5 场景全通过（全量单测 `939/940`，唯一失败为既有 `workspace-and-transfer-http.test.ts:252` `state: "stopping"` 409；`review-typecheck` 为既有 `src/model/outbound-fetch.ts(24,5)`）。
  - **桌面端**：渲染器 `npm run check`（`tokens:check`、`lint:styles` 46 CSS 违规 0、`tsc --noEmit`）、`npm test`（`339/339`）、`npm run build` 全通过；桌面壳单测 `40/40` 全通过；Electron E2E `dialogue-layout.e2e.cjs`、`cross-page-share.e2e.cjs`、`settings-real-backend.e2e.cjs`、`settings-workspace.e2e.cjs` 均通过（`errors: []`）。
  - **待收口边界**：真实 LLM 提示词遵从度（多字段 `custom` + `tag_capture` + `upsertPresent`）、长对话缓存命中收益及独立复核待后续真实服务环境完成。

### 4.6 界面交互精简与单一开关修补（2026-12-02）

- **更名与单一真实文案源**：将「内置 4 条一致性守则」改为「防穿帮与防复读约束」，并将 [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) 的故事模式与 4 条约束原文收口到 [dialogue-preset.ts](../../../apps/backend/src/domain/dialogue-preset.ts) 单一导出，经 [role-dialogue-preset-store.ts](../../../apps/backend/src/storage/role/role-dialogue-preset-store.ts) 随 `systemDetails` 下发至前端；同时从扩展外层摘要行、「演出设置」和「对话情景」弹窗移除「4 条守则」「普通对话」与内部版本号标签。
- **单开关 + 点击小窗查看 + 去冗余开关文字**：[DialoguePresetPanel.tsx](../../../apps/desktop/renderer/src/components/config/role/DialoguePresetPanel.tsx)、[dialogue-preset-helpers.ts](../../../apps/desktop/renderer/src/components/config/role/dialogue-preset-helpers.ts)、[DialoguePresetSettings.tsx](../../../apps/desktop/renderer/src/conversation/DialoguePresetSettings.tsx) 与 [SceneStateModal.tsx](../../../apps/desktop/renderer/src/conversation/SceneStateModal.tsx) 将场景分组、自定义场景及模板条目收敛为单一启用开关（启用即允许在情景页展示，兼容后端已有 `showInDialogue` 字段）；系统能力、内置分组与预设条目统一样式为 `.config-toggle-row` 纯滑块行（[switch.tsx](../../../apps/desktop/renderer/src/ui/switch.tsx) 补齐 `hideValue` 彻底去除冗余「已开启/已关闭」），点击左侧行触发按钮即弹出 `Modal` 展示真实指令、4 条原文、字段示例或标签定义；系统预设下隐藏不适用「编辑模板/删除模板」按钮。
