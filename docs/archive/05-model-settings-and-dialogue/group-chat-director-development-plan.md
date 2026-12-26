# 群聊、导演调度与记忆回流开发方案（DL-246）

> **状态**：设计定稿，房间后端已实施并进入离线验收 · **基准日期**：2026-12-10 · **关联决策**：[DL-246](../../digital-life-direction-decisions.md#dl-246-多角色群聊房间导演调度与记忆回流) · **配套前端**：[传统 AVG 剧场与双布局切换开发方案](../03-appearance-and-performance/avg-dual-layout-development-plan.md)

## 一、设计原则与现状硬约束

本方案在 Nowadays 现有单人对话架构上扩展多角色群聊，核心目标是**完整复用单角色记忆、阶段卡、工具与 RP 表现**，同时避免引入分布式事务、每句双模型复审等过度防御设计。

| 仓库现状（已核实） | 对群聊方案的硬约束 | 对应代码基线 |
| --- | --- | --- |
| `executions.window_id` 外键引用角色库 `windows`；`buildMessages()` 按 `user/assistant` 映射角色历史 | 群聊执行不得把 `roomId` 硬填进 `window_id`，也不能写入 `messages`；需给角色执行补充 `(room_id, room_turn_id, room_turn_revision)` 归属 | [schema-business-base.ts](../../../apps/backend/src/storage/core/schema-business-base.ts) · [conversation-prompt-builder.ts](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) |
| `evidence_records.source_kind` 存在 SQLite `CHECK` 约束；`startBatch()` 按 `(window_id, exchange_session_id)` 分组 | 必须同步迁移 `CHECK`、`MemorySourceKind`、批次按 `room_id` 分组、`loadEvidenceContent()` 与回查联查，否则 `INSERT OR IGNORE` 会静默丢行或走错分支 | [schema-business-migrations-v2.ts](../../../apps/backend/src/storage/core/schema-business-migrations-v2.ts) · [memory-batch-store.ts](../../../apps/backend/src/storage/memory/memory-batch-store.ts) · [memory-store-types.ts](../../../apps/backend/src/storage/memory/memory-store-types.ts) · [dialogue-recall-projection.ts](../../../apps/backend/src/application/conversation/dialogue-recall-projection.ts) |
| `ConversationScheduler` 按 `roleId` 占槽；`RoleActivityGate`、`RoleDeletionService` 与模型维护各有一道运行守卫 | 导演预选后、演员真正领取前必须重查存在、就绪、未删除、活动态与模型维护态；慢工具转后台时释放角色槽并挂起房间待续状态 | [conversation-scheduler.ts](../../../apps/backend/src/application/conversation/conversation-scheduler.ts) · [role-activity-service.ts](../../../apps/backend/src/application/role/role-activity-service.ts) · [role-deletion-service.ts](../../../apps/backend/src/application/role/role-deletion-service.ts) · [model-maintenance.ts](../../../apps/backend/src/application/resources/model-maintenance.ts) |
| `WindowSceneState` 合并 `present[]` 时按 `name` 索引且包含 `subtext`；`window-context-cycle.ts` 直接查询 `messages` | 房间公共账本按稳定 `roleId` 合并且剥离 `subtext`；个人阶段与 `60 + 20` 摘要周期移入 `(room_id, role_id)` 仅覆盖该角色见证过的棒次 | [scene-ledger.ts](../../../apps/backend/src/domain/scene-ledger.ts) · [window-context-cycle.ts](../../../apps/backend/src/application/conversation/window-context-cycle.ts) · [stage-progression-verifier.ts](../../../apps/backend/src/application/conversation/stage-progression-verifier.ts) |
| `latest-turn-capability.ts` 要求本轮含真实用户消息才可重生成；`ComfyUI` 生成器仅传递 `references?.[0]` | 导演自动棒需房间授权锚点支持 DL-204；多人同框在单参考图工作流下优先 `background` + 分层立绘 | [latest-turn-capability.ts](../../../apps/backend/src/application/conversation/latest-turn-capability.ts) · [comfyui-generator.ts](../../../apps/backend/src/scene/comfyui-generator.ts) |

---

## 二、存储边界、跨库协调与恢复收敛

### 1. 全局索引与房间分库

1. **全局库 `app.sqlite`**：新增 `group_rooms`（`room_id`、名称、房间配置 JSON含可选 `directorModelBinding`、创建/更新时间）。仅在需要「按角色反查所在房间」时维护轻量的可重建成员索引，成员与在场唯一真相源落在房间库。
2. **房间库 `<dataDir>/rooms/<roomId>/room.sqlite`**：
   - `room_members`：`role_id`、`present`（`0/1`）、`joined_seq`、`left_seq`；区分「房间成员」与「此刻剧情在场」。
   - `group_turns`：`turn_id`、`seq`（单调不复用）、`revision`、`speaker_kind`（`'user' | 'role' | 'narrator'`）、`speaker_role_id`、`speaker_name_snapshot`、`trigger_kind`（`'user' | 'director' | 'nomination' | 'public_cue' | 'continue'`）、`reply_to_turn_id`、`addressed_to_json`、`beat_intent`、`content`、`status`（`'generating' | 'completed' | 'interrupted' | 'failed'`）、`deleted_at`、`witness_role_ids_json`、`sealed_at`、`delivery_pending`（`0/1`）、`created_at`。
   - `group_turn_segments`：`segment_id`、`turn_id`、`revision`、`ordinal`、`kind`（`'speech' | 'narration'`）、`text`、`start_offset`、`end_offset`、`outfit_id`、`sprite_asset_id`、`home_asset_id`、`voice_emotion`、`background_json`。
   - `room_scene_state` & `room_scene_snapshots`：公共账本最新版本与按 `(turn_id, revision)` 固化的发言前快照（仅存公共时空、地点、光照、按 `roleId` / 临时 NPC 标识合并的在场位置/可见动作/外观变化、可见物件摘要与 `userLocked`）。
   - `room_role_states`：按 `(room_id, role_id)` 保存私域剧情态——四态 `role_attire_json`、`subtext`、房间内独立的 `current_stage_id` / `stage_locked` / `card_revision` / `stage_entered_after_seq`，以及**该角色个人的房间滚动摘要**（`last_summarized_seq`、`summary_text`）。角色首次入场时从本人当前有效阶段与穿搭复制起点快照。
   - `room_scheduler_state`：单一调度行——`auto_turns_used`、`last_user_seq`、`scheduling_version`（每次改点/发消息递增，淘汰晚到候选）、`presented_turn_id`、`presented_revision`、`presented_segment_id`、`pending_nomination_json`（`{ roleId, source: 'player' | 'director', basedOnTurnId, basedOnRevision, schedulingVersion }`）、`active_execution_json`（`{ turnId, revision, roleId, executionId, taskId }`）。
   - `room_stream_events` & `room_scene_images`：群聊房间 SSE 事件流与房间过场图任务/资产索引。

### 2. 角色生命周期、模型绑定与崩溃恢复（简明收敛）

1. **角色执行绑定与 `input-state`**：
   - 角色库 `executions` 新增可选 `room_id`、`room_turn_id`、`room_turn_revision` 字段（允许群聊执行的 `window_id` 为 `NULL`），沿用既有节点检查点、工具回执和任务链规则；
   - 同一角色在 1v1 与各房间间**共用 `ConversationScheduler` 单一运行槽**。真实来信优先于未领取的自动候选，同级按受理顺序排队；房间等忙碌演员期间仍接受玩家改点与发送；
   - 房间输入态按 `(roomId, clientId)` 维护，沿用 IME 组合与停输 1 秒规则（DL-80～82）；仅当房间真实受理一条新的用户消息（非 `submissionId` 重传）时执行打断。
2. **停用、删除与模型维护**：
   - 预选候选与正式领取演员前均须复核：`role_id` 存在且 `initStatus === 'ready'`、未处于删除流程、`RoleActivityGate.canStart(roleId)` 为真；停用期间角色不可发言也不再自动作为房间见证者，停止请求在图节点边界停机并纳入 `dispose`；
   - **删除收敛**：任一成员角色执行删除后，房间保留其已发言的公共 `group_turns` 原文与 `speaker_name_snapshot`（将其席位标为不可点名/已离场），立即将其从房间所有未完成的 `delivery_pending` 见证者目标中结清移除，避免单名被删角色把整棒卡死在待投递状态；
   - **导演模型解析**：导演绑定优先读取房间级 `directorModelBinding`（纳入全局资源引用与删除/维护检查），未指定时回退到系统第一个可用已启用对话模型绑定，按真实 `resourceId/modelName` 登记 `model_calls` 与在途等待；全部不可用或单次超时则优雅降级为规则轮转或 `yieldToPlayer`。
3. **慢工具转后台（`tool_backgrounded`）与启动恢复**：
   - 当演员 A 在群聊发言期间触发慢工具转后台时：释放 A 的角色运行槽（允许 A 处理其他紧急私聊或由玩家打断），**房间保持 A 的该棒为待续状态并暴露等待原因，暂停自动交棒 B**，同时仍允许玩家改点其他人或发送新消息；只有工具结算回来且 `turnId` 与 `revision` 仍有效时，才由原任务沿用原额度续写；
   - 启动恢复 `recoverOnStartup()` 协同扫描房间与角色库，收敛三类断点：**房间已占槽或扣数但角色 `execution` 未建**（回退该棒预约并归还额度）、**工具已派发但结果未知**（沿用现有 `unknown` 语义，不重派有副作用工具）、**角色已提交正文但房间棒仍 `generating`**（按角色最终结果对齐提交或标中断），随后再恢复 `delivery_pending` 证据补投。

### 3. `group_turn` 记忆回流完整链路（解决静默丢行与串房）

1. **不可逆封存时点**：仅当**后继棒次被房间持久受理**（或用户触发显式结束场次）时，上一棒才算封存并置 `delivery_pending = 1`；玩家预选、点名、查看 Backlog 与停留在最新一棒期间，该棒仍保留修改/撤回资格，暂不投递记忆。
2. **完整读写管线**：
   - 角色业务库迁移扩展 `evidence_records.source_kind` 的 `CHECK` 约束加入 `'group_turn'`，同步扩展 `MemorySourceKind`；
   - 房间对当棒 `witness_role_ids` 逐个写入只读镜像表 `group_turn_mirrors`（含 `room_id, room_name_snapshot, turn_id, revision, seq, speaker_kind, speaker_role_id, speaker_name, reply_to_turn_id, content, occurred_at`），并在**同一角色库事务**内写入 `evidence_records` 与 `evidence_processing`；冲突仅按 `(role_id, source_kind, source_id)` 明确主键去重（不使用无条件吞错的宽泛 `INSERT OR IGNORE`）；所有有效见证者写完（或目标角色已删结清）后再将房间 `delivery_pending` 置 `0`；
   - `memory-batch-store.ts` 的 `startBatch()` 按 `room_id` 分组（不再让多个房间都落在 `(null, null)` 混批），`loadEvidenceContent()` 按 `perspectiveRoleId` 返回含 `[群聊·房名]` 与原作者的证据正文，`dialogue-recall-projection.ts` 与关系页 [EvidenceRecord.tsx](../../../apps/desktop/renderer/src/relations/EvidenceRecord.tsx) 支持按来源回溯到「在某房间听某人说」，且严禁混入 `SPOKEN_REPLY_SQL` 与 1v1 主窗。

---

## 三、导演调度与「`N` 次上限 + 立绘点名」闭环

### 1. 导演的职责、硬规则与 `publicCue` 口径

- **触发直通（0 延迟不调 LLM 导演）**：
  1. 房间当前在场非玩家角色数 `N === 0`（等待玩家）或 `N === 1` 且未有刚结束的同人连续限制时，先检额度再直通该唯一在场角色；
  2. 玩家 `@` 点名或点击立绘/席签触发 `nominate(roleId)`；
  3. 当前 `auto_turns_used >= N`，额度已满，直接交还玩家。
- **空房开场与续写意图**：
  - 建房需要自动开场时，仅写入一条可幂等恢复的开场意图，按入场顺序选首位可用在场角色，正式领取计 1 格（卡内自带开场白若作为可选开场模板，单独标明出处，不混入真实经历）；
  - 额度耗尽后若玩家手动点击「继续互动」，参照现有 `StoryContinueIntentRecord` 创建一次幂等续写意图，将 `auto_turns_used` 清零并唤醒调度。
- **导演输入与输出（小 JSON，`maxOutputTokens <= 256`）**：
  - 输入仅含：房间公共 `RoomSceneState`、最近 6～10 棒公共发言、在场可用角色公开简档（不含卡全文/私密工具/潜台词）、剩余额度；
  - 每次导演裁决**只能二选一**：要么指定一名 `nextSpeakerRoleId`（附简短 `beatIntent`、从已提交公共棒或账本提取的 `closedActions` 与 `addressedTo`），要么发布一条独立 `publicCue` 公共旁白棒（环境突变等），或者返回 `yieldToPlayer`；**`publicCue` 独立提交时同样消耗 1 格 `N` 额度**，避免绕开上限连续制造环境事件。

### 2. 「已呈现」锚点、预选与点击立绘插队的精确时序

1. **三段分离状态**：
   - `latestCommittedTurn`（演员是否写完）、`presentedAnchor`（前端确认终态且末段打字机完整揭示后提交的幂等 `presentedThrough(turnId, revision, segmentId)`）、`pendingNomination`（下一棒预约）。
   - 切布局、打开/关闭 Backlog、快进已读段落**绝不连发交棒**。
2. **A 在播放、玩家点 C 的完整时序**：
   - A 完成提交且仍有自动额度时，导演可在后台计算一次无副作用的候选（带 `schedulingVersion`），**绝不提前启动 B 的模型和工具**；
   - 玩家点击 C 立绘/席签发送 `POST /v1/rooms/:roomId/nominate`（携带 `basedOnTurnId / basedOnRevision / idempotencyKey`）：原子递增 `scheduling_version` 并将 `pending_nomination` 覆盖为 `{ roleId: C, source: 'player' }`。连点 C 合并，改点 D 覆盖 C，迟到的旧导演结果因 `schedulingVersion` 过期直接丢弃；
   - **点名不截断 A 的文字和语音**；若此时恰好已有另一角色 B 正在流式生成，C 自动锁定紧随 B 之后的首个空位；若 C 正忙于其他会话或停用，房间返回真实 `waitReason` 让玩家选择等待或改点；
   - 仅**导演自动棒**（包含 `N=1` 直通与 `publicCue`）在正式领取时计 `auto_turns_used += 1`；玩家点击立绘点名**不扣 `N` 也不重置 `auto_turns_used`**。

---

## 四、单人底座投影、末棒 DL-204 与群聊过场图

### 1. 见证范围贯穿四层提示词与阶段推进
- **Layer 1（BP1）**：角色激活阶段卡核 + 本人稳定工具面 + Skill，房间信息与点名结果不进入 BP1；
- **Layer 2（BP2）**：沿用本人现场文风与标签约定，追加群聊边界（只控制自己行动、不替他人说话动作、公共旁白另有出口）；
- **Layer 3（BP3 / BP4）**：从 `room_role_states` 读取该角色自己的 `summary_text`（按该角色实际见证过的棒次走 `60 + 20` 周期），BP4 只投影该角色为见证者的已封存棒次（本人为 `assistant`，其余人为署名只读文本；仅触发本轮的真实玩家消息携带 `currentUserRequest`，导演调度棒参考 `currentAppRequest`）；
- **Layer 4**：房间公共状态 + 本棒 `beatIntent` / `closedActions` + 本人 `(roomId, roleId)` 四态着装与 `subtext` + 个人记忆/世界书召回；
- **个人阶段补判**：`StageProgressionVerifier` 仅读取本人在此房间见证过的发言与状态变化；旧卡修订或旧棒撤回时自动作废在途补判。

### 2. 末棒 DL-204 与过场图协同
- **末棒撤回与重生成**：仅最新一棒未封存前可执行。重生成固定原 `speakerRoleId`、`replyToTurnId`、`addressedTo`、`beatIntent` 与发言前公共/个人快照，不重复扣 `N`；撤回保留墓碑，不让前棒恢复可改。
- **群聊过场图与房间背景**：房间确定地点背景所属角色及条目版本，不因发言人切换乱换背景路径；手动与自动过场图任务由房间预检工作流是否支持多参考图后再决定默认 `background`（保多人立绘）或 `full_scene`（并同步提示可用图层与原因）。

---

## 五、分阶段开发与验收顺序（先核心闭环，后扩展）

1. **第一阶段（双人最小可玩闭环，先跑通硬契约）**：建立 `group_rooms`、`room.sqlite`、角色库 `executions` 房间归属与 `group_turn` 迁移 → 跑通「1 条玩家消息 → A 回复 → 阅读中点 B 立绘 → B 只领一次 → 重启恢复 → 2 份见证镜像各 1 条」，再覆盖「B 在 1v1 忙碌」「工具结果 `unknown`」「成员离场再入场」与「末棒撤回防入记忆」四项回归。
2. **第二阶段（LLM 导演、`N` 预算与过场图）**：接入规则+LLM 导演、`publicCue`、`StageProgressionVerifier` 房间见证过滤与房间过场图预检。
3. **第三阶段（真实模型 RP 盲测）**：用至少三名已有角色跑设计好的因果陷阱剧本（例如“A 开门、B 持票、C 离场期间 A 透露目的地、B 问玩家上车与否”），分项统计导演耗时、首个稳定句 P50/P95、缓存命中率、以及抢答/复读/全知泄漏次数。

## 六、实施与离线验收

房间独立保存在 `rooms/<roomId>/room.sqlite`。索引和可选导演模型绑定保存在全局库，房间角色在本人业务库与执行库运行节点和检查点。每个新棒持久受理后封存上一棒，按当时见证名单写入角色库的只读镜像和记忆证据。重开房间保留已呈现位置、末棒和点名预约。角色的历史消息表继续只记录窗口发言。

离线专项使用两个有独立模型绑定的角色，从 HTTP 创建房间，核对用户消息和点名重传、已读前零交棒、读完后的唯一领取、重演和撤回、重启、离场期间的见证隔离。导演并发测试延迟第一次裁决，核对玩家预约优先、旁白计费与私聊占槽。桌面专项使用同一真实后端启动 Electron，从页面建房，经过书页、剧场、过场图、回看和点名完成一轮接力。

场景补丁沿用角色已启用的预设分组。公共地点、可见动作和位置随棒次保存，同名角色用不同的角色编号定位。演员的潜台词只进入本人的提示词，HTTP 快照、导演和下一位演员只收到公共状态。专项测试覆盖了场景交接与撤回还原，也验证了真实离线 MCP 慢工具释放角色运行槽、其间处理私聊、返回后原执行仅续写一次，以及角色库暂时不可写后的见证补投。

2026-12-11 最终离线门禁通过 11/11 项，耗时 494.5 秒。后端验收 21/21 项通过，1,098 个测试全部通过，源文件摘要在验收前后一致，外部真实服务调用为零。Electron 串行运行全部 35 项并通过，包括群聊、单人舞台、跨页分享及扩展界面。后端报告目录为 `test-results/backend-acceptance/p5-2026-12-10T17-02-13-894Z-bed72e42`，桌面报告目录为 `test-results/desktop-e2e/e2e-2026-12-10T17-04-38-042Z-54b18fd6`。

实施方证据保存在仓库根目录的 `test-results/room-phase2-electron.log`、`test-results/room-phase2-fast.log`、`test-results/room-phase2-playback.log`、`test-results/room-phase2-outfit.log` 和 `test-results/room-phase2-release-gate.log`。独立复核、真实模型角色扮演盲测及实际声音服务联调另行记录。

## 七、受话人与接续原话

2026-12-11，导演从候选席选择发言人，从在场席和玩家选择受话人。上一位演员仍可被回应。公开历史提供最近八棒的发言编号、原话与受话人。指定的接话目标须由发言者见证，目标缺失或无效时回到最近见证的一棒。受话名单按顺序去重，排除本人和离场成员。显式空名单表示面向全场。点名及导演回退时按接续对象确定受话人。

演员上下文用姓名标明本棒对象，同名时附席位编号。接续的原话保留在原发言人的消息里，已滚入摘要时单独补回。重演沿用受话人、接话编号和意图。离线用例覆盖了跨棒回应玩家、向上一位演员提问、同名成员、无效编号、重演及点名回退。[调度用例](../../../apps/backend/tests/integration/room-director.test.ts) · [房间 HTTP 用例](../../../apps/backend/tests/integration/group-rooms.test.ts)

在 720 × 540 的四人房间里，第一席阿澄向第四席远山说话，两人同时出现在画面里。玩家从席签点名第二席晓枫，读完后交棒。晓枫回复中夹有店员台词和招牌文字。书页与剧场都显示店员署名，招牌留在旁白，房间语音接口对这两段均返回 404。两位演员本人的台词分别返回其离线样例音频。[Electron 验收](../../../apps/desktop/tests/e2e/group-rooms.e2e.cjs)

兼容性用例让独立的旧格式房间重新打开，核对店员、纸条和角色三者的旧语音标注。配角和纸面文字的语气标注已清除，角色本人的语气、所有旧句段编号都能保留。切回书页时招牌这一段显示为旁白。

专项日志保存在本机 `test-results/rp-dialogue-reading/` 的 `backend-target.log`、`renderer-target.log` 和 `group-electron.log`。两张角色卡的单人盲读另见[现场台词归属与双角色盲读](./dialogue-context-staged-cards-and-presets-plan.md#1212-现场台词归属与双角色盲读)。

2026-12-11 最终代码通过实施方完整离线门禁 11/11，耗时 509.3 秒。后端 21/21 项、1,103/1,103 个测试通过，验收前后源码摘要相同，门禁内真实服务调用为零。Electron 串行运行 35/35 项通过。定向复测包括 49 个后端用例和 30 个窗口映射用例。独立复核待进行。

- 完整门禁日志 `test-results/rp-dialogue-reading/gate-final.log`
- 后端报告 `test-results/backend-acceptance/p5-2026-12-11T02-59-21-981Z-2db4f36a/summary.json`
- 桌面报告 `test-results/desktop-e2e/e2e-2026-12-11T03-01-54-839Z-66070ef0/gates.json`
