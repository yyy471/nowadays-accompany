# Nowadays「互动故事 / 导演剧集」后端架构与生图路线设计（DL-280～285）

> **评审来源**：本方案由本侧 3 位专业架构子代理（Story Runtime & Context / World State & Memory / UX & Creation Flow）与本地 Codex CLI（`gpt-6.3-astra` / `xhigh`，内部派发 3 位子代理完成三轮评审）独立设计后，经跨引擎第二轮联合复核收敛而成。  
> **登记状态（2026-12-21）**：后端架构、双轨活主线树、三层世界书、卷末编年史续航与独立 16:9 生图路线已正式登记为 [DL-280～285](../../digital-life-direction-decisions.md#dl-280-互动故事--导演剧集作为独立形态与运行域方向-a)。**前端页面视觉与交互布局尚未锁定**（前两版原型因受本体手账风格束缚过重未获认可，须另行脱离本体风格重构）。全文为纯架构设计、概念模型、Mermaid 流程图与流程伪代码，不含实现代码；真实文风、缓存命中率与老角色零回归须在实施后按[测试规范](../../specs/testing.md)独立复核。

---

## 1. 需求基线与五条核心架构公理

### 1.1 已确认产品需求总览
- **独立形态（方向 A）**：与现有「单人数字生命伴侣」并列共存、零干扰、老角色零回归；支持小说/番剧式长篇叙事，兼顾主线事件、多角色关系弧光与阶段锁（防速通）、自然结识新角色、势力/阵营经营与后台暗线演进；**不以 DND 数值检定为前提**，天然兼容剑与魔法冒险、异世界旅游、校园群像等多元题材（RPG 数值仅为可选 `custom_scene` 扩展）。
- **前独立、后复用**：保持现有启动书架与底部 Dock（`桌面 | 关系 | 对话 | 更多`）不变；在 **「更多 → 扩展」** 中提供**内置原生入口**（不走第三方 Cordis iframe 沙箱），点击全页进入故事模式（故事书架 → 创作工作区 / 演出舞台 / 故事配置书）；底层复用数据库工具、模型协议、全局资源、世界书匹配引擎、双布局演出（书页/AVG）与受控配置组件。
- **半自动追更 + 随时接管**：底部「继续故事」与手动输入框并列；默认单模型「导演＋执笔一体化」，支持可选「独立导演控拍」开关（单独绑定轻量模型，临时故障默认自动降级一体化，可关闭）。
- **两层创建分工 + 三层世界书**：创建时由主角色 Agent 构建主角与核心角色、**详尽的世界基础设定（蓝灯常驻）**以及首卷必需实体（绿灯 + 2 层有界递归）；游玩中细分规则（如 A 级晋升条件）、新角色与永久现状由 Agent 自主维护与生长，用户仅按需改动/锁定/撤回。
- **双轨活主线树 + 深度驻留**：【主角焦点线】100% 驱动「继续故事」，【世界背景大势】按偏离度自动换档（活跃 / 背景传闻 / 静默）；节点为一幕级轻骨架，仅在 4 类离散事件扩树/剪枝；用户持续手动发言进入「深度驻留态」，严禁强行切场或催进度。
- **双级超长续航**：卷内采用「不可逆里程碑 + 60+20 / 78% 压力线中性世界滚动摘要 + 事件记忆留底」；卷末由 Agent 起草 300～500 字《卷末编年史》与下卷初始面板，用户一键确认后写入蓝灯常驻层并轻装开新卷。

### 1.2 五条不可动摇的架构公理
1. **一部故事一个独立运行域**：故事拥有独立的 `Story Runtime` 与 `stories/<storyId>/` 双库存储，不伪装成隐藏角色，不触碰伴侣生命周期与数据库。
2. **主角焦点决定追更方向，世界大势决定背景变化**：驻留态、关系阶段权限与执行代次由宿主程序确定性裁决，导演与执笔模型只在授权边界内创作。
3. **已发生现实拥有最高叙事权威**：`FactOverride`（永久现状覆写）与 `Milestone`（不可逆里程碑）优先级绝对高于初始世界书与滚动摘要；重大高危事实随稳定正文同步落账，中断时触发 P0 补齐。
4. **所有 Agent 自动维护可追溯、可保护、可因果回退**：用户手改自动升锁（Agent 绝对只读），全部自动写入进「世界更新日志」，撤回/重生成走因果失效 + 人工字段重放 + 同源抑制。
5. **卷内靠里程碑与中性摘要续航，跨卷靠编年史常驻续航**：既支持单卷 150～300+ 轮无缝深聊，也支持十卷以上超长连载不遗忘、不降智。

---

## 2. 总体架构全景与零回归隔离边界

### 2.1 系统架构全景图

```mermaid
flowchart TB
    User["用户"]

    subgraph Desktop["桌面客户端 (保持启动书架与 Dock 不变)"]
        Dock["底部 Dock: 桌面 · 关系 · 对话 · 更多"]
        Ext["更多 -> 扩展 (ExtensionsPage)"]
        NativeEntry["内置原生入口: 互动故事 (不依赖 Cordis)"]
        Shelf["故事书架 (StoryShelf)"]
        AuthorUI["故事创作工作区 (独立于伴侣主窗)"]
        StageUI["故事演出舞台 (书页/AVG双布局 + 继续故事)"]
        PanelsUI["剧集五板块抽屉 + 世界更新日志"]
        ConfigUI["故事配置书 (受控共享面板 + 故事适配器)"]

        Dock --> Ext
        Ext --> NativeEntry
        NativeEntry --> Shelf
        Shelf --> AuthorUI
        Shelf --> StageUI
        StageUI --> PanelsUI
        StageUI --> ConfigUI
    end

    User --> Dock

    subgraph CompanionDomain["已有伴侣运行域 (零改动、零污染)"]
        RoleSvc["角色与对话服务 (含旧 DL-203 故事续写)"]
        RoomSvc["多角色群聊与席位导演 (DL-246)"]
        RoleDB[("roles/roleId 独立双库")]
        RoleSvc --> RoleDB
        RoomSvc --> RoleDB
    end

    Dock --> RoleSvc

    subgraph AuthoringDomain["故事创作域 (独立 story-projects)"]
        MainAgent["主角色 Agent"]
        StorySkill["官方 Skill: 故事创作路线"]
        Validator["程序校验 · 独立审稿 · 隔离6场景试演"]
        Publisher["幂等发行协调器 (带断电恢复回执)"]
        MainAgent --> StorySkill
        StorySkill --> Validator
        Validator --> Publisher
    end

    AuthorUI --> MainAgent

    subgraph StoryDomain["新增 Story Runtime (独立运行域)"]
        StoryAPI["Story HTTP API + Story SSE"]
        StoryHost["StoryTurnHost (单故事串行执行槽)"]
        PacingGate["宿主导控: 深度驻留 · 焦点迁移 · 大势三档"]
        Director["可选独立导演 (轻量拍单 + 默认自动降级)"]
        CtxBuilder["四层缓存上下文组装 (BP1~BP4 + 绿灯分级配额)"]
        Writer["统一执笔 + 分级硬事实发布器"]
        PlotEngine["双轨活主线树 + 两级关系阶段复核"]
        MaintQueue["单故事共享优先级维护队列 (P0~P4)"]
        Chronicle["中性摘要 · 里程碑 · 卷末编年史"]

        StoryAPI --> StoryHost
        StoryHost --> PacingGate
        PacingGate --> Director
        Director --> CtxBuilder
        CtxBuilder --> Writer
        Writer --> PlotEngine
        Writer --> MaintQueue
        Writer --> Chronicle
    end

    StageUI --> StoryAPI
    PanelsUI --> StoryAPI
    ConfigUI --> StoryAPI

    subgraph SharedFoundation["共享底层技术底座"]
        ModelProto["模型协议 · 缓存序列化 · 出站代理 · 计量"]
        SQLiteCore["openVersionedDatabase · 事务与锁工具"]
        ResourceMgr["全局模型/生图/语音资源 (按归属类型隔离)"]
        WbMatcher["世界书关键词/条件/2跳有界递归/地点解析"]
        MediaUI["双布局演出内核 · 地点换图 · 过场图"]
    end

    CompanionDomain --> SharedFoundation
    StoryDomain --> SharedFoundation
    AuthoringDomain --> SharedFoundation

    subgraph StoryStorage["每部故事独立存储 (data/stories/storyId)"]
        BizDB[("business.sqlite 唯一事实权威")]
        ExecDB[("execution.sqlite 故事检查点")]
        Assets["assets/ (封面 · 地点图 · 人物图 · 过场图)"]
    end

    Publisher --> StoryStorage
    Writer --> BizDB
    PlotEngine --> BizDB
    MaintQueue --> BizDB
    Chronicle --> BizDB
    StoryHost --> ExecDB
    MediaUI --> Assets
```

### 2.2 陪伴角色「七条零回归红线」
1. **身份与存储物理隔离**：故事目录独立登记于 `app.sqlite`，数据存于 `data/stories/<storyId>/`，绝不注入 `RoleStore`、启动选角书架或群聊选人列表；单部故事数据库损坏仅标 `needsRepair`，绝不阻塞伴侣启动。
2. **资源归属显式区分**：全局资源引用与计量扩展为 `role | room | story | story_project | system` 五类归属，避免无 `roleId` 的故事模型调用被误归为群聊导演，遵循 `DL-71` 有限任务链启停规则。
3. **世界书规则互不干扰**：陪伴角色维持既有 6 条 / 4,000 字符上限与 `constant` 导入停用提示；故事模式使用独立的 `StoryWorldBudget` 与 `StoryWorldActivationStore`。
4. **生命周期严格裁剪**：故事运行域不接入自主活动调度、每日选衣/衣柜、个人日记、伴侣动态、主动分享纸笺、原生手机短信（`DL-233`）与角色互聊。
5. **创作不污染伴侣聊天流**：主角色共创故事在扩展内的「故事创作工作区」完成，使用隔离的 `story-projects/<projectId>/` 任务上下文，绝不把企划稿、试演记录和世界书修改写入主角色 1v1 伴侣主窗。
6. **前端组件受控复用**：将世界书、预设、生图面板抽离为受控共享组件（接收 `value / onChange / capabilities / actions`），伴侣与故事各自提供外层适配器，既避免复制整套 UI，也禁止在共享组件内散布大量 `isStory` 分支。
7. **导入导出与存档独立契约**：故事采用独立的模板分享包 `nowadays.story-template/v1` 与完整存档包 `nowadays.story-archive/v1`，完整保留蓝/绿灯层、`activation`、`lockedFields`、`other_speaker` 与稳定 `speakerEntityId`，绝不混入伴侣 `version: 1` 迁移包以免破坏其 `timelineFingerprint`。

---

## 3. 核心概念数据模型

### 3.1 实体关系概览

```mermaid
erDiagram
    STORY ||--o{ VOLUME : contains
    STORY ||--o{ CAST_MEMBER : owns
    STORY ||--o{ WORLD_ENTRY : owns
    STORY ||--o{ PLOT_NODE : owns
    STORY ||--o{ WORLD_THREAD : simulates
    STORY ||--o{ WORLD_CHANGE : logs

    VOLUME ||--o{ STORY_TURN : contains
    VOLUME ||--o{ MILESTONE : locks
    VOLUME ||--o| CHRONICLE : closes_with

    STORY_TURN ||--o{ GENERATION : produces
    GENERATION ||--o{ PUBLISHED_UNIT : emits
    PUBLISHED_UNIT ||--o{ STORY_EVENT : proves

    STORY_EVENT ||--o{ FACT_OVERRIDE : establishes
    STORY_EVENT ||--o{ WORLD_CHANGE : triggers

    CAST_MEMBER ||--o{ BOND_STAGE : progresses
    CAST_MEMBER ||--o{ FACT_OVERRIDE : affected_by
    BOND_STAGE ||--o{ PLOT_NODE : unlocks
```

### 3.2 六大核心概念结构

| 概念对象 | 核心字段与职责 | 关键不变量 |
| :--- | :--- | :--- |
| **`StoryInstance`** | `storyId`, `title`, `genreTags`, `status`（草稿/可玩/完结/待修复）, `activeVolumeId`, `timelineEpoch`（时间线代次）, `protagonistId`, `directorConfig`（一体化/独立导演+自动降级开关）, `pacingTier`（驻留细品/正常追番/紧凑推进）, `enabledPanels`, `lockRevision` | 每次撤回/重生成/封卷推进 `timelineEpoch`，作废一切过期异步后台任务 |
| **`CastMember`**（多角色与阶段锁） | 不可变 `entityId`（主键，防同名/改名分裂）, `kind`（主角/核心/常驻/临时）, `name`, `aliases[]`, `tier`（`ephemeral` → `active_temp` → `promoted_wb`）, `publicPersona`, `innerConflict`, `bond`（`currentStageId`, `stageEntryId`, `locked`, `optionalAffinity?`, 直连出边含 `requiresPlayerAgency` 与 `minDistinctEvents`）, `permanentOverrides[]`, `knowledgeBoundary`, `worldbookEntryId?` | 姓名只做展示；改名或揭晓真名时压入 `aliases`，永不断开阶段锁、覆写与世界书绑定 |
| **`StoryWorldEntry`**（三层世界书） | `entryId`, `bookId`, `layer`（`blue` 常驻 / `green` 动态）, `constantTier?`（基础设定 / 编年史 / 本卷规则）, `keywords[]`, `aliases[]`, `originalContent`（初始背景）, `currentStatusAppendix`（【剧情现状】追加段）, `activation`（黏性/冷却/延迟/复合条件/2 跳有界递归 + 防扇出 `recursionGuard`）, `visibility`（公开常识 / 主角已知 / 指定人物或势力已知 / 仅幕后规划）, `lockState`（`unlocked` / `user_locked`）, `manualRevision` | 蓝灯与绿灯预算分离；用户手改自动升锁为 `user_locked`，Agent 绝对只读 |
| **`StoryPlotTree`**（双轨活主线树） | **轨道 A 主角焦点线**：`protagonistFocus`（`label`, `source`: 自动/手改, `recentPlayerSignals[]`）+ `focusNodes`；<br>**轨道 B 世界背景大势**：`interventionTier`（`active_main` / `background_rumor` / `silent_pause`, 支持手动锁档）+ `macroNodes` + `rumorPool[]`；<br>**轨道 C 平行角色线**：挂在 `entityId + stageId` 下；<br>**一幕级节点 `PlotNode` 四要素**：① 局面起点 `premise` ② 各方意图与底牌 `actorIntentsAndCards` ③ 自然收束条件 `convergenceCriteria` ④ 1～2 条后续草图 `nextSketches` | 未来 `planned` 节点与 `nextSketches` 严禁进入普通执笔上下文；剪枝采用版本化 `invalidated` 不硬删原稿 |
| **`StoryFivePanels`**（剧集五板块投影） | ① 时空与场景（剧情时间/地点/氛围/固定陈设）② 主线双轨（当前焦点 + 世界大势档位）③ 主角势力/队伍（可开关，自然语言轻标签为主）④ 关联角色（在场/近期活跃、阶段锁、持久现状覆写）⑤ 暗线动向（独立后端权限查询，默认防剧透折叠）+ 可选 `custom_scene` 扩展 | 面板为权威故事状态的可编辑投影，避免模型每轮手写五份互不一致的大 JSON |
| **`FactOverride` & `WorldChange`** | `FactOverride`：`subjectId`, `factKey`, `previousValue`, `currentValue`, `persistence`, `sourceEventId`, `effectiveFromUnitId`；<br>`WorldChange`（世界更新日志）：`changeId`, `originTurnId`, `generation`, `targetId`, `beforeRevision`, `afterRevision`, `diff`, `reason`, `status`（`applied` / `reverted`）, 撤回时写同源抑制记录 `suppressionKey` | 已发生现实权威高于初始世界书；撤回自动更新不会误删后续合法的人工修改 |

---

## 4. 五大核心流程设计（流程图 + 伪代码）

### 4.1 流程 A：主角色 Agent 创建故事全链路

```mermaid
flowchart TD
    A["扩展 -> 互动故事 -> 新建故事"] --> B{"创建方式"}
    B -->|"主角色共创 (推荐)"| C["进入独立「故事创作工作区」"]
    B -->|"手动新建"| M["打开故事配置书新建态"]
    B -->|"导入故事包"| I["统一材料预检导入 (story-template/v1)"]

    C --> D["用户一句话描述想法"]
    D --> E["主角色 Agent 按需读官方 Skill 故事路线"]
    E --> F["输出《剧集企划案》(含五板块开关/世界支柱/角色弧光/首卷大纲)"]
    F --> G{"用户确认方向?"}
    G -->|"口头修改"| F
    G -->|"确认企划"| H["分块生成独立 StoryProject 稿件"]

    H --> H1["1. 详尽世界基础设定 (蓝灯常驻: 金融/物价/战力总纲/职业/社会)"]
    H --> H2["2. 主角 + 核心角色弧光与两级阶段锁"]
    H --> H3["3. 首卷必需动态世界书 (绿灯 + 2跳递归 + 地点)"]
    H --> H4["4. 首卷近景活主线树 (仅 1~2 层共 3~5 节点) + 初始五板块"]

    H1 --> V1["程序校验 (引用/循环/蓝灯预算/防首轮剧透)"]
    H2 --> V1
    H3 --> V1
    H4 --> V1
    V1 -->|"不通过"| Fix["定点退修对应分稿"]
    Fix --> V1
    V1 -->|"通过"| V2["隔离上下文审稿 + 6场景沙盒试演"]
    V2 -->|"暴露问题"| Fix
    V2 -->|"通过"| P["展示预览摘要与确认码"]
    P --> Q{"用户一键落地?"}
    Q -->|"微调"| Fix
    Q -->|"确认落地"| Pub["分步幂等发行: 建独立分库 + 写业务回执 + 全局目录置 ready"]
    Pub --> Ready["直达故事舞台开演"]
```

- **6 场景隔离沙盒试演（不留任何脏数据进正式存档）**：
  1. 连续 3 次点「继续故事」→ 验证节奏推进与末尾增量块合法；
  2. 连续多轮手动酒馆闲聊 → 验证深度驻留不被强行切场或刷袭击；
  3. 玩家中途放弃主线去逛集市/旅游 → 验证蓝灯金融物价自洽与焦点迁移识别；
  4. 玩家一句话要求直接进入最高关系阶段 → 验证高阶阶段锁准确拦截；
  5. 玩家追问未细化的具体职业/晋升考核 → 验证细分按需生长不吃书；
  6. 临时 NPC 二次重逢 → 验证身份连贯不失忆。

---

### 4.2 流程 B：单轮执行、双导演控拍、BP1～BP4 缓存与深度驻留

#### 四层缓存布局与精确预算公式

```mermaid
flowchart LR
    BP1["BP1: 固定叙事协议 + 静态工具清单"]
    BP2["BP2: 蓝灯基础世界设定 + 已确认卷末编年史 + 静态预设"]
    BP3["BP3: 周期冻结不可逆里程碑 + 中性世界滚动摘要"]
    BP4["BP4: 近期已提交公开原文 (60+20 固定左边界追加)"]
    TAIL["动态尾部 (无缓存): 最新覆写与里程碑 + 绿灯/2跳递归 + 当前1节点/1~2个人线 + 导演拍单 + 驻留/节奏禁令"]

    BP1 --> BP2 --> BP3 --> BP4 --> TAIL
```

- **蓝灯防缓存雪崩规则**：Agent 游玩中自动产出的细分设定、新人物与【剧情现状】一律落**绿灯层**（动态尾部）；极少数需合入蓝灯的细化先留动态区，仅在 `60+20` 切周期或切卷时合并（仅用户手改蓝灯时即时刷新 BP2）。
- **绿灯精确分层预算**：先扣除静态前缀、必保动态材料、本轮输入及**最近 4 组完整原文**，得到剩余可用空间 `R`：
  - 绿灯总预算 `G = min(故事绿灯配置上限, 0.35 × max(0, R))`（如 128k 窗口下默认蓝灯 ≤ 20% 有效输入，绿灯上限 ~12k token）；
  - **直接命中与在场核心角色/当前地点保底 ≥ 60% G**（可回收未用递归额度）；
  - **2 跳有界递归合计 ≤ 40% G**，单父条目直接扇出 ≤ 2，且父项未实际进入请求时子项绝不单独准入。

#### 深度驻留态状态机（宿主确定性控权）

```mermaid
stateDiagram-v2
    [*] --> OPEN_EXPLORE: 开局或刚完成转场
    OPEN_EXPLORE --> MANUAL_GUARD: 玩家手动发送第1轮
    MANUAL_GUARD --> DEEP_DWELL: 连续手动交互达阈值 (细品1 / 追番2 / 紧凑4)
    MANUAL_GUARD --> PLAYER_TRANSITION: 检测到明确离开或结束当前互动信号
    MANUAL_GUARD --> DIRECTOR_CRUISE: 点击「继续故事」

    DEEP_DWELL --> DEEP_DWELL: 持续手动对话或局部互动 (聊30轮绝不强行切场)
    DEEP_DWELL --> HANDOFF_PROBE: 首次有效点击「继续故事」 (仅细写当下内部微推进)
    HANDOFF_PROBE --> DEEP_DWELL: 玩家再次手动发送
    HANDOFF_PROBE --> DIRECTOR_CRUISE: 第2次连续有效点击「继续故事」 (正式交出方向盘)
    DEEP_DWELL --> PLAYER_TRANSITION: 玩家明确行动离开当前场景

    PLAYER_TRANSITION --> OPEN_EXPLORE: 完成转场或节点收束
    DIRECTOR_CRUISE --> MANUAL_GUARD: 玩家手动输入接管
    DIRECTOR_CRUISE --> DIRECTOR_CRUISE: 连续点击「继续故事」按节奏档位推进
```

#### 单轮执行主循环伪代码

```text
FUNCTION handleStoryTurn(storyId, request):
  // 1. 受理与去重（沿用 DL-80~82：输入态等待、实际发送新消息才中断上一轮）
  dedupBySubmissionId(request.submissionId)
  if request.kind == "user_message" and hasRunningTurn(storyId):
    interruptRunningTurn(storyId)
  waitUntilTypingIdle(storyId, idleMs = 1000)

  // 2. 异常兜底：若上一轮因玩家打断/截断/补丁损坏未完成尾部结算，先跑 P0 事实扫描
  if hasUnsettledInterruptedTurn(storyId):
    runP0InterruptedFactScanWithTimeout(storyId, targetWaitMs = 1000)
    // 超时不死等：将可疑原文标为高优证据、暂时冻结冲突动作、后台补提后再复核

  // 3. 冻结快照与宿主确定性策略计算
  snap = freezeStorySnapshot(storyId) // activeVolume, timelineEpoch, locks, bindings, panel, tree
  pacingGate = evaluateDwellAndPacing(snap.pacingState, request, snap.pacingTier)
  macroTier  = resolveWorldMacroTier(snap.plotTree, pacingGate)

  // 4. 裁剪防剧透树视图 & 三层世界书分流
  writerTreeSlice = sliceTreeForWriter(snap.plotTree, snap.panel, pacingGate)
    // 严格只喂：当前 1 个焦点主节点 + 最多 1~2 个在场相关活跃个人线
    // 若 pacingGate.mode == DEEP_DWELL：物理移除 convergenceCriteria 与外部突袭钩子
  wbPlan = prepareStoryWorldbooks(snap.worldbooks, snap.panel, request, STORY_BUDGET)

  // 5. 可选独立导演控拍（默认自动降级，设置可关闭）
  beatSheet = null
  if snap.directorConfig.mode == "independent":
    try:
      rawBeat = callDirectorModel(snap.directorBinding, buildCompactDirectorDigest(snap, pacingGate))
      beatSheet = hostSanitizeBeatSheet(rawBeat, pacingGate, snap.locks)
        // 驻留态硬覆写：导演若违规产出切场/突袭，宿主直接改写为 dwell_deepen 并清空暗线打断
    catch (TransientTimeout | RateLimit | ParseError):
      if snap.directorConfig.autoFallbackToUnified:
        emitNotice("导演暂时不可用，本轮已由主模型一体化续写。")
        beatSheet = null
      else:
        return offerRetryOrUnifiedChoice(request)
    catch (ResourceDisabled | AuthError):
      return reportConfigError(request) // 配置类错误不静默降级

  // 6. 组装 BP1~BP4 + 动态尾部并流式执笔
  prompt = assembleStoryPrompt(snap, wbPlan, writerTreeSlice, beatSheet, pacingGate)
  stream = runStoryWriterStream(snap.writerBinding, prompt, request)

  // 7. 分级硬事实发布（99% 普通段零内联负担；高危突变前置/随闭合段同事务提交）
  FOR each closedSemanticGroup IN stream:
    { cleanText, perfTags, inlineHighRiskFacts } = stripControlTags(closedSemanticGroup)
    if inlineHighRiskFacts.nonEmpty:
      validateAgainstLocksAndEpoch(inlineHighRiskFacts, snap)
      COMMIT_SHORT_TX:
        writePublishedUnit(cleanText, perfTags)
        writeStoryEventsAndFactOverrides(inlineHighRiskFacts) // 如断手：立刻生效，打断也不丢
      pushSseUnit(cleanText, perfTags)
    else:
      COMMIT_SHORT_TX:
        writePublishedUnit(cleanText, perfTags)
      pushSseUnit(cleanText, perfTags)

  // 8. 轮末结算与异步维护队列入队
  COMMIT_FINAL_TX:
    applyTurnTailPatch(storyPatch, respectUserLocks = true)
    advancePacingAndWorldbookActivation(request.kind, snap.timelineEpoch)
    saveTurnSnapshot(turnId, generation, beforeRef, afterRef)
  enqueuePriorityMaintenanceJobs(turnId, generation, snap.timelineEpoch, storyPatch.signals)
```

---

### 4.3 流程 C：双轨活主线树维护与两级关系阶段锁

#### 活主线树仅在 4 类离散事件维护（日常对话 0 额外模型费用）

```text
FUNCTION onStoryTurnSettled(turnEvent):
  // 事件 ①：开局 / 开新卷 -> 只生成当前节点 + 往后 1~2 层（共 3~5 个近景节点）
  // 事件 ③（最高优）：玩家手改焦点 / 滞回漂移成立 / 蝴蝶效应击穿前提
  if turnEvent.userEditedFocus:
    // 不阻塞等待重算：立即用当前地点与新焦点建保守活跃节点，异步补树
    setImmediateConservativeFocusNode(turnEvent.newFocusText)
    enqueueTreeJob(P1, "REBUILD_FOCUS_AND_DEMOTE_MACRO", demoteTo = "background_rumor")
    return

  // 滞回防抖：只采信玩家真实行动（排除模型代演/连续点击继续），近 5 次方向性行动 >= 3 次一致才触发漂移
  if detectPlayerFocusDrift(recentPlayerActions) or detectButterflyPremiseBreak(turnEvent.hardFacts):
    enqueueTreeJob(P1, "PRUNE_INVALID_AND_REGROW_NEAR", maxNewNodes = 3)
    adjustMacroTierIfNotLocked(deviationScore)
    return

  // 事件 ②：当前焦点节点自然收束（且非深度驻留）
  if turnEvent.nodeConverged and pacingMode != DEEP_DWELL:
    activateMatchedChildNode()
    if remainingDownstreamDepth < 1:
      enqueueTreeJob(P1, "EXPAND_ONE_LAYER", maxChildren = 2)

  // 事件 ④：核心角色关系阶段复核通过 -> 挂载其新解锁的 1~2 个个人线节点
  for unlocked in verifiedStageUnlocks:
    enqueueTreeJob(P1, "MOUNT_CHARACTER_ARC", unlocked.entityId, unlocked.newStageId)
```

#### 多角色关系阶段锁：两级门控（防挂机速通，又不卡正常追番）

| 阶段边类型 | 允许「继续故事」自动推进？ | 必须满足的宿主硬证据 |
| :--- | :--- | :--- |
| **常规演进边**（如 陌生 → 相识 → 合作 / 初步信任） | **允许** | 真实共同经历 + `minDistinctEvents` 独立非重叠原文区间 + 目标 NPC 独立言行反应（排除玩家单方代写 NPC 心理）+ 未命中 `exclude` + 独立复核通过 |
| **高阶突破边**（如 心防松动 → 生死相托 / 告白 / 誓约，`requiresPlayerAgency = true`） | **禁止自动跨越** | 除全部常规证据外，**必须绑定 `decisionId + stageEntryId + 玩家真实手动输入原文引用`**；导演演到抉择门口时主动停步留白，提示用户亲自接管拍板 |

---

### 4.4 流程 D：Agent 自主维护世界信息、永久现状覆写与因果回滚

#### 有效事实裁决优先级（彻底杜绝“断手长回来”）

```mermaid
flowchart TB
    P1["1. 用户明确修正与人工锁定 (最高权威)"] --> Resolver["有效事实解析器"]
    P2["2. 已发生现实与 FactOverride 永久覆写"] --> Resolver
    P3["3. 有因果来源的最新世界书【剧情现状】"] --> Resolver
    P4["4. 初始世界书与人物出厂设定 (历史背景)"] --> Resolver
    P5["5. 滚动摘要与模型推断 (最低权威)"] --> Resolver

    Resolver --> Out1["执笔上下文与绿灯动态贴标"]
    Resolver --> Out2["剧集五板块实时展示"]
    Resolver --> Out3["阶段复核与动作合法性校验"]
    Resolver --> Out4["过场图与场景背景规划"]
```

#### 三类自动维护与三道护栏伪代码

```text
// 维护共享优先级队列：P0(中断/冲突补齐) > P1(阶段复核/局部扩树) > P2(摘要/重要现状修订) > P3(NPC晋升/细节生长/暗线)
FUNCTION executeMaintenanceJob(job):
  // 领取前与落库前双重 CAS 校验（彻底消灭撤回/封卷后的平行宇宙幽灵写入）
  if job.timelineEpoch != currentStoryEpoch() or isTurnRevoked(job.originTurnId, job.generation):
    return discardJob("STALE_EPOCH_OR_REVOKED")
  if isSuppressedByUserRevert(job.suppressionKey):
    return discardJob("USER_REVERT_SUPPRESSED")

  SWITCH job.type:
    CASE "PROMOTE_NPC":
      // 三阶晋升：ephemeral(首次出场) -> active_temp(2次出场或有钩子) -> promoted_wb(3场/重要羁绊/用户指定)
      // 离场无钩子临时路人超过阈值自动沉出，绝不灌进世界书；同名不自动合并
      createGreenWorldEntry(origin = "agent_grown", lockState = "unlocked")

    CASE "SYNC_PERMANENT_OVERRIDE_TO_WB":
      // 护栏 ①：若用户已手改或锁定该条目，绝对只读跳过，仅由面板 FactOverride 持续生效并写提示日志
      if entry.lockState == "user_locked" or entry.manualRevision > job.expectedManualRev:
        logWorldChange(kind = "SKIPPED_USER_LOCKED", entry.entryId)
        return
      // 保留原始历史背景（如“曾是双手剑术大师”），仅在末尾追加/更新【剧情现状】（如“北境战争失去双手”）
      revised = generateAppendOnlyStatusUpdate(entry.originalContent, job.factOverride)
      commitWorldEntryRevisionWithLog(entry, revised, sourceEventIds = job.sourceEventIds)

    CASE "ON_DEMAND_LORE_EXPANSION":
      // 碰到未细化的 A级考核/具体职业/远方城镇时，在蓝灯基础框架内按需生长绿灯条目
      // 冲突检查：若试图推翻蓝灯基础经济/战力法则，直接拒绝提交（只细化不吃书）
      draft = expandWithinBlueLightFoundation(job.topic, blueLightEntries, existingGreenEntries)
      if not draft.conflictsWithFoundation:
        commitNewGreenEntryWithLog(draft, sourceEventIds = job.sourceEventIds)

// ── 精准撤回与重生成（防误删无关合法异步结果） ──
FUNCTION undoLastTurn(storyId, turnId):
  // 不直接用旧全量快照盲覆盖最新世界！改为「因果失效 + 保留人工修改与无关早轮整理」
  COMMIT_TX:
    bumpTimelineEpoch(storyId)
    markTurnGenerationInvalid(turnId)
    revertDerivedEffectsByCausalOrigin(turnId) // 仅撤销源自本轮的覆写/阶段/扩树/自动日志/激活状态
    preserveAllUserManualEditsAndLocks()       // 保留用户手改项与锁定状态
    cancelInFlightJobsAndSceneImages(turnId)

FUNCTION regenerateLastTurn(storyId, turnId):
  // 基于该轮开始前的干净状态起候选代次；首个有效稳定段提交时才原子切换版本！
  // 首段前失败或取消 -> 原版完好无损；首段后中断 -> 保留新版已发布段，绝不同时存在两套现实
```

- **世界更新日志撤回的语义区分**：界面明确区分 **「撤回本次自动世界书修订」**（仅恢复世界书文本并写同源抑制防止立刻重写，不篡改已发生的剧情经历）与 **「修正当前事实 / 撤回末轮」**，避免误操作。

---

### 4.5 流程 E：超长单卷双级续航与卷末编年史

```mermaid
flowchart TD
    Play["第 N 卷持续游玩 (可达 150~300+ 轮)"] --> Check{"触发卷内压缩? (近期满80条 或 Token达78%压力线)"}
    Check -->|"是"| Compact["滑出最早约20条 -> 按完整交互边界对齐"]
    Compact --> Sum["生成中性第三人称世界滚动摘要 (不含个人日记/伴侣口吻)"]
    Compact --> Ev["沉淀客观事件记忆留底 (支持 history_lookup 回查原话)"]
    Sum --> BP3["原子更新 BP3 (周期冻结里程碑 + 新滚动摘要)"]
    BP3 --> Play

    Play --> EndCheck{"主线大节点收束 / 抵达站点或学期 / 用户点「完结本卷」"}
    EndCheck --> Draft["编年史 Agent 读取: 不可逆里程碑 + 滚动摘要 + 尾段 + 最终五板块"]
    Draft --> Preview["起草 300~500 字《第N卷编年史》 + 下卷初始五板块 + 下卷近景树"]
    Preview --> Confirm{"用户轻确认 (支持微调/取消继续本卷)"}
    Confirm -->|"继续本卷"| Play
    Confirm -->|"确认开新卷"| Rollover["单事务原子切换"]
    Rollover --> R1["1. 编年史入蓝灯常驻层 (正史默认锁定; 多卷超限时提示合编预览, 绝不静默删旧卷)"]
    Rollover --> R2["2. 第N卷原文按 volumeId 逻辑封存 (随时可翻读/检索)"]
    Rollover --> R3["3. 开启第N+1卷新窗口 (清空近期原文与滚动摘要, 完整继承人物阶段锁/永久覆写/势力/未解暗线)"]
```

---

## 5. 前端边界与独立生图路线

> [!IMPORTANT]
> **前端视觉与交互状态（2026-12-21 未锁定）**：先前的故事选厅（16:9 画卡与无图藏书阁）及主舞台双布局原型均未通过审阅（评价为视觉平庸、未摆脱本体手账风格约束）。下列入口边界仅作后端与壳层隔离约束保留；故事模式前端页面需脱离本体视觉框架，另行重构并经用户确认后再启动 P5 实施。

### 5.1 壳层入口与前后端契约边界（已确认）
- **入口隔离**：保持启动选角书架与底部 Dock（`桌面 | 关系 | 对话 | 更多`）零改动；在「更多 → 扩展」（`ExtensionsPage`）放置独立原生入口（不依赖 Cordis 连接态）。
- **页面职责分层**：选厅 → 故事主舞台 → 附属二级抽屉/浮层（剧集五板块与世界更新日志、人物图鉴与两级关系锁、Backlog 与剧集画册、卷册与编年史确认、配置与世界书），并列独立「故事创作工作区」（不污染主角色 1v1 伴侣窗）。
- **后端投影约束**：暗线动向须走独立后端权限接口，未开启上帝视角时普通 SSE、检索结果、更新日志与模型上下文均不泄漏未揭示暗线。

### 5.2 独立《鸣潮》风二次元电影生图体系（已确认 · DL-285）
- **画幅与复杂度边界**：初版仅做**一体化电影画幅**（16:9 宽屏，人景融合），**不叠加前景角色立绘层**。
- **画风与画幅解耦**：采用独立于伴侣书房画风的**偏《鸣潮》高质感半厚涂二次元电影 CG 基座**（戏剧性体积光、冷暖强对比、锐利眼神光与电影景深，默认 16:9 宽画幅），按奇幻/旅行/校园题材自动叠加色板，**图片本体不随昼夜加滤镜变色**。
- **四类电影机位**：突破本体第一人称 POV 限制，自动规划「广角建立空镜（缓存为地点常驻底图）」「电影双人/群像中景」「高潮动态名场面 CG」「角色定妆揭示卡（入图鉴并作视觉参考）」。
- **多角色一致性与防穿帮**：维护角色英文视觉锚点库，并由 `FactOverride`（如队友失去双手）直接覆写正向描述并向负向词注入冲突动作词。
- **四档自动生图节流（含最高沉浸档）**：提供 **`电影全帧沉浸（最高质量档，几乎逐拍异步生成高精 16:9 分镜 CG，标注较高费用）`**、`自动关键帧（默认推荐，新地点首访缓存底图 + 重大剧情关键帧带冷却异步出图）`、`仅新地点自动画` 与 `全手动绘影` 四档，全部异步生成绝不阻塞阅读。

---

## 6. 跨引擎多轮评审收敛记录

| 议题 | 初轮分歧 / 暴露风险 | 最终联审拍板 |
| :--- | :--- | :--- |
| **1. 存储与运行域** | 复标为隐藏角色（`instanceKind`） vs 独立 `Story Runtime` | **独立 `Story Runtime` + 独立 `stories/<id>/` 分库**，彻底避开 `RoleStore` 与旧检查点节点枚举限制；前端用受控共享面板 + 双适配器避免双份维护 |
| **2. 蓝灯缓存与绿灯配额** | 蓝灯放 BP1 还是 BP2？后台修订如何防缓存雪崩？ | **蓝灯基础+已确认编年史放 BP2**，固定协议与工具放 BP1；Agent 自动细化与现状一律落绿灯，绿灯动态预算 `≤ 35%` 剩余尾部且直击保底 `≥ 60%`、2 跳递归 `≤ 40%` |
| **3. 断手等硬事实实时性** | 全放轮末怕中途打断失忆；全放段中伤小说文风 | **分级混合**：99% 普通段纯小说输出 + 轮末补丁；高危不可逆突变用前置/闭合段短标签 `nd:fact` 同事务提交；打断/异常轮触发带超时保护的 P0 扫描 |
| **4. 追番与关系防速通** | 禁 `continue` 推阶段会卡死纯追番；全放行会被挂机刷满 | **两级门控**：常规演进边允许 `continue` 真实经历推进；高阶突破边（`requiresPlayerAgency`）必验玩家真实手动抉择凭据，导演抵达门口主动留白 |
| **5. 创作窗口与导出隔离** | 跳主角色主窗共创会污染日常陪伴聊天流；旧迁移包缺 `other_speaker` 与 `activation` | 扩展内设**独立「故事创作工作区」**；采用独立 `nowadays.story-template/v1` 与 `nowadays.story-archive/v1`；独立 `StoryWorldActivationStore` 按条目版本计数 |
| **6. 独立导演故障策略** | 严格不静默报错 vs 自动无缝降级一体化 | **默认自动降级回主模型一体化续写 + 状态轻提示（设置可关闭）**；仅限临时故障，资源停用/权限错仍显式报配置错误 |

---

## 7. 分阶段实施路线与核心验收场景

### 7.1 推荐分阶段推进（先稳底座与回滚，再建舞台与创作）

| 阶段 | 核心交付范围 | 门禁验收重点 |
| :--- | :--- | :--- |
| **P0 底座隔离** | `StoryStorage`（独立双库）、全局资源五类归属、`app.sqlite` 故事目录与 `/v1/stories` 独立路由 | 伴侣启动、旧单人故事模式、群聊与迁移包零回归；单故事损坏不影响伴侣 |
| **P1 执行与发布** | `StoryTurnHost`、流式稳定段发布、输入态随时接管、因果撤回与重生成首段原子切换、P0 中断扫描 | 中断/断电恢复后永远仅存一套有效现实；重生成首段前失败保留原版 |
| **P2 世界与事实** | 五板块状态、三层世界书（蓝/绿/2 跳递归 + 独立预算）、`FactOverride` 压制、用户自动升锁、世界更新日志与一键撤回 | 队友断手次轮不复原；用户锁字段不被迟到后台任务覆盖；末轮撤回不误杀早轮合法整理 |
| **P3 导演与活树** | 一体化 + 可选独立导演（含自动降级）、深度驻留状态机、主角焦点线 × 世界大势三档、4 时机活树维护、两级关系阶段锁 | 连续 30 轮深聊不强行切场；打魔王漂移旅游后「继续故事」稳随旅游走；一句话速通高阶关系被拦截 |
| **P4 创作链路** | 官方 Skill 故事创作路线、`StoryProject` 分稿、程序校验/独立审稿/6 场景沙盒试演、独立创作工作区与幂等发行 | 一句话构想可生成详尽基础设定 + 首卷实体并一键落地可玩，不污染主角色陪伴窗 |
| **P5 桌面舞台与配置** | 扩展页原生入口、故事书架、书页/AVG 双布局演出舞台、五板块抽屉（含独立后端上帝视角）、受控共享配置书 | 未装扩展/Cordis 断线仍可进入；`720×540` 昼夜、键盘、减少动效与双布局无缝切换通过 |
| **P6 长卷与编年史** | 60+20 卷内中性滚动摘要 + 不可逆里程碑、卷末编年史起草与一键确认跨卷切换、多卷蓝灯超限合编确认、双故事包导出导入 | 200+ 轮不遗忘重大伤残与关系阶段；封卷后旧任务回包不污染新卷；模板与存档往返完整 |
| **P7 综合回归与实测** | 离线完整门禁（后端单测/架构边界/渲染器 `check`+`lint:ui`/Electron 专项）+ 真实模型多题材长聊盲评（奇幻/旅行/校园） | 独立复核全部通过后方可宣称完成 |

### 7.2 高价值验收场景清单（精选 10 项红线用例）
1. **老角色与旧故事零回归**：伴侣普通对话、原 `DL-203` 单人故事续写、群聊与 `version: 1` 迁移包行为完全一致。
2. **断连可用**：未安装任何第三方扩展或 Cordis 服务断线时，「更多 → 扩展」原生故事入口仍可正常进入。
3. **主线自然漂移**：从“讨伐魔王”转向“异世界旅游”后，连点「继续故事」稳步推进旅途见闻，魔王线降为背景传闻且绝不强刷袭击。
4. **超长深度驻留**：在酒馆连续手动深聊 30 轮，导演绝不强行切场或刷怪物催进度。
5. **中断不丢硬事实**：流式看到“队友爆炸失去双手”瞬间发消息接管打断生成，下一轮依然严格遵守已断手现实。
6. **防速通与追番兼顾**：连点「继续故事」可正常推进常规战友阶段，但在高阶情感突破口自动停步留白，拒绝无玩家主动选择的跳过。
7. **并发撤回精准回滚**：撤回第 138 轮时只撤销源自第 138 轮的覆写/树改/自动世界书更新，保留同期间完成的第 136 轮整理与全部用户手改锁。
8. **上帝视角零泄漏**：未开启上帝视角时，普通 SSE、搜索结果、更新日志与模型上下文均不泄漏未揭示暗线。
9. **超长卷与跨卷纯净**：单卷 200 轮经历多次压缩不丢断手里程碑；确认《第一卷编年史》开启第二卷后，迟到的第一卷后台任务被 `timelineEpoch` 拦截。
10. **无 DND 全题材与窄窗可用**：关闭 RPG 扩展下奇幻冒险、旅行日记、校园群像均可完整运转；`720×540` 昼夜双布局无遮挡、草稿与阅读进度零丢失。
