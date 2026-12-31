# 对话演出、输入状态、SSE 与过场图规范

> 按需查阅对话演出、输入状态、窗口快照、SSE 重连和过场图生命周期。核对上下游时可查[存储与恢复](./storage-memory-and-autonomy.md)和[语音与生图](./tts-and-image-services.md)。保留现有交互和数据保障，按[本次风险](./testing.md)选择测试。

---

## 1. 范围、上游决策与依赖边界

### 1.1 涵盖子系统

1. **窗口与消息快照协议**：按 `roleId + windowId` 隔离的窗口创建／列表、消息分页（默认最新一页、`before` 向前翻页、`after` 增量同步），与单事务一致的 SSE 游标及 `activeReply`。
2. **正在输入状态与打断调度**：按 `(roleId, windowId, clientId)` 维护内存态输入状态、1 秒固定过期与续期、断开清理、新消息打断未完成回复而打字不打断、以及消息提交去重与等待原因回执（`waitReason`）。
3. **句段切分与异步表情标注**：单条助手消息持久化，按自然句段切分为 `speech` / `narration`、流式部分句段与终态重对账、异步差分标注、历史服饰与主页立绘回退链。
4. **SSE 事件流与前端会话同步**：`execution` 事件流（13 种 `ConversationStreamType`）、`after` 与 `Last-Event-ID` 游标协商、15 秒注释心跳、请求期事件暂存与重连恢复。
5. **桌面对话演出与语音协同**：点击／`Enter`／`Space` 逐句推进、输入框隐藏与恢复、旁白跳过语音与在播台词切段不早停、按句合成消费与预取、历史定位与舞台冻结、`237～239` 布局与换光现状。
6. **过场图任务与受管素材（含自动触发与文生图／图生图）**：已保存助手消息上的手动与回复后自动过场图创建、幂等复用、模型／固定画面规划（`draw` 开关决策）、`background` 与 `full_scene` 图层与参考图隔离约束、服饰图生图参考与历史锚点、受管落盘与读取、启动恢复与未知结算。

### 1.2 边界分工（不在此处重复）

- **角色活动三态、配置写入守卫、生图/语音全局服务管理、草稿探测与 `292-R07` 预览服饰归属**：归属 [角色配置、全局资源与活动守卫规范](./role-config-and-activity.md)。
- **桌面视觉令牌、`lint:styles`、主题变体与 Reduced Motion 策略**：归属 [前端设计规范](./frontend-design-system.md)。
- **TTS 服务协议、IndexTTS 桥接、ComfyUI workflow 节点打补丁、凭据与生图参数校验**：见 [TTS 与生图服务接入规范](./tts-and-image-services.md)。
- **首次配置引导（`278 §4`）、分库存储、记忆整理与自主活动调度主体**：见 [存储、记忆与自主执行规范](./storage-memory-and-autonomy.md)。

### 1.3 上游决策依据（[161 持续决策记录](../digital-life-direction-decisions.md)）

| 决策编号 | 约束要点 |
| --- | --- |
| `DL-80`～`DL-83` | 结合正在输入状态启动回复；停止输入 1 秒后退出且不配置开关；仅实际发送新消息才中断未完成回复；输入态属实时交互状态无需落库恢复，前端断连／切换时按窗口游标与去重提交恢复 |
| `DL-121`～`DL-122` | 后端同时提供进程内异步调用与本机 HTTP + SSE 实时流；消息提交通过 `submissionId` 幂等去重，防网络抖动与重复发送 |
| `DL-136`～`DL-140` | 对话共用角色衣柜与每日穿搭素材；单轮助手回复保存一条消息并按自然句段切分展示；差分与表情保持可选；支持按句调用统一 TTS 直接返回音频 |
| `DL-141` | 桌面对话点击或快捷键按句推进；生成或待展示期间隐藏输入框并在末句出现后恢复；旁白只展现动作／神态不调用 TTS，且不主动打断正在播放的上一句台词 |
| `DL-142`～`DL-143`、`DL-189`、`DL-228` | 过场图支持手动与自动触发。背景图保留立绘，人物场景图覆盖双层。迟到的图保留在原回复。生成、查看与重画入口位于回复末尾，交互细节见 §3.4。 |
| `DL-144`～`DL-146` | 精简对话页独立顶栏，演出设置与历史入口并入对话栏右上角；性能设置内提供本地偏好的「隐藏底部导航栏」；模型服务失败或未配置等状态明确可见 |
| `DL-203`、`DL-204`、`DL-206`（待落地） | 演出设置增加故事模式和仅在该模式可用的空输入续写。最后一轮文字通过消息编号操作和重试，普通发送沿用提交编号去重。句段在揭示前预解码差分，包括首句。见 [开发方案](../archive/02-desktop-ui-and-relations/demo-dialogue-settings-development-plan.md)。 |
| `DL-207`（待落地） | 过场图模型规划输出上限提高到 16k，规划与成图分别验收。见 [专项排查与实施记录](../archive/05-model-settings-and-dialogue/vertex-scene-failure-investigation.md)。 |
| `DL-208`（待落地） | 角色已发送的直接对话消息关联动态待回复。动态详情与对话共用答复提交，成功后同步用户消息并结算本次等待。进度在动态页查看。见 [开发方案](../archive/02-desktop-ui-and-relations/demo-dialogue-settings-development-plan.md)。 |

---

## 2. 正常入口、输入输出、数据归属与状态码

### 2.1 对话、输入状态、SSE 与语音消费接口

以下路由均由 [routes.ts](../../apps/backend/src/http/routes.ts#L224-L405) 与 [voice-routes.ts](../../apps/backend/src/http/voice-routes.ts#L231-L252) 注册。

| 方法与路径 | 输入 / 查询参数 | 成功响应 | 主要校验与错误码 |
| --- | --- | --- | --- |
| `POST /v1/roles/:roleId/windows` | JSON：`windowSchema` | `201` 创建新窗口 | 按 [routes.ts](../../apps/backend/src/http/routes.ts#L224-L240) 写入窗口记录 |
| `GET /v1/roles/:roleId/windows` | — | `200 { items }` | 角色目录与 `initStatus` 校验（`RoleAccess`） |
| `POST /v1/roles/:roleId/windows/:windowId/messages` | JSON：`{ content, submissionId, source }` | `201` 新消息 / `200` 重复提交；均含 `{ message, duplicate, decisionScheduled, waitReason }` | 先执行 `findSubmittedMessage`，**之后**才检查 `activity.assertCanStart(roleId)`；同 `submissionId` 不同内容返回 `409 SUBMISSION_CONFLICT`；未入库新消息遇到角色停用返回 `409 ROLE_ACTIVITY_STOPPED` |
| `POST /v1/roles/:roleId/windows/:windowId/messages/:messageId/retry` | JSON：`{ executionId }` | `200` 与 `POST .../messages` 同结构提交结果 | 仅重派当前 `getFailedReply(windowId)` 指向的最新失败尝试，沿用原 `submissionId` 且不复制用户消息、不重派已保存回复对应的既有工具；状态过期返回 `409 REPLY_RETRY_STALE` |
| `GET /v1/roles/:roleId/windows/:windowId/messages` | `after` 或 `before`（互斥），`limit`（`1..200`，默认 `50`），可选 `clientId` | 同一读事务返回消息、句段、回复状态、过场图、数值 `cursor` 和 `streamCursor: { streamEpoch, eventId }` | `cursor` 等于 `eventId`。V61 活动回复提供 `activeReply.outputEpoch`。传入客户端标识时，同时返回这次输出的 `presentationAck`，尚无确认时为 `null`。分页参数冲突或越界返回 `400 INVALID_QUERY` |
| `POST /v1/roles/:roleId/windows/:windowId/presentation-ack` | JSON 含 `clientId`、`executionId`、`outputEpoch`、`throughOrdinal`，可选 `lastAudioOrdinal` | `200` 返回该客户端在该窗口和输出代际的最新记录。阅读和实播序号分别取最大值 | 序号从 1 开始，0 表示尚未推进。实播不得超过阅读，阅读不得超过已发布位置。参数错误返回 `400 PRESENTATION_ACK_INVALID`，越界或归属不匹配返回 `400 PRESENTATION_ACK_OUT_OF_RANGE` |
| `GET /v1/roles/:roleId/windows/:windowId/messages/:messageId` | — | `200 { message, segments, sceneImages }` | 窗口与消息归属不匹配返回 `404 WINDOW_NOT_FOUND` / `404 MESSAGE_NOT_FOUND` |
| `POST /v1/roles/:roleId/windows/:windowId/input-state` | JSON：`{ clientId, typing }` | `200` 输入态或清空确认 | 请求体结构校验失败（空或空白 `clientId`、非布尔 `typing`、缺少 `typing` 或多余字段，[schemas.ts](../../apps/backend/src/http/schemas.ts#L130-L135)）返回 `400 INVALID_REQUEST`；省略 `clientId` 或空白路径标识触发输入态业务校验（`InputStateInvalidError`，[input-state.ts](../../apps/backend/src/application/conversation/input-state.ts#L144-L154)）返回 `400 INPUT_STATE_INVALID`；更新内存态并在 `typing=false` 时顺带触发 `schedule` |
| `DELETE /v1/roles/:roleId/windows/:windowId/input-state` | `?clientId=`（必填） | `200 { cleared: true }` | `clientId` 缺失或为空返回 `400 INPUT_STATE_INVALID`；清理指定客户端状态并触发 `schedule` |
| `GET /v1/roles/:roleId/windows/:windowId/events` | V1 使用数值 `after`。V2 使用 `protocol=2&streamEpoch=…&after=…`。均支持 `Last-Event-ID` 和 `clientId` | `200 text/event-stream` | 非法游标返回 `400 SSE_CURSOR_INVALID`。V2 代际变化或游标过期时按 §2.4 重建快照 |
| `GET /v1/share-events` | `?after=` 或 `Last-Event-ID`，以角色编号为键的 JSON 游标 | `ready` 给出各默认窗口当前游标，`share` 携带角色、窗口、渠道、消息编号和安全摘要 | DL-264 桌面唯一主动来信订阅。首次连接跳过存量，重连续读。实时和补读均校验已提交的主动分享事件和未删除的已完成角色消息。手机只给出「收到新短信」。 |
| `GET /v1/roles/:roleId/share-events` | `?after=` 或 `Last-Event-ID` | 主角色分享 SSE，`ready` 给出起始游标，`share` 携带消息编号、来源、窗口、摘要与可用立绘编号 | 独立订阅正式 `autonomy_share` 完成事件。首次连接从当前游标起，重连按游标重放，断开仅释放订阅资源。普通角色返回 `404 ADMIN_SEAT_REQUIRED` |
| `GET /v1/roles/:roleId/executions/:executionId` | — | `200` 执行详情 | 不存在返回 `404 EXECUTION_NOT_FOUND` |
| `POST /v1/roles/:roleId/windows/:windowId/segments/:segmentId/speech` | 可选 JSON：`{ emotion? }` | `200` 音频字节流（`cache-control: no-store`） | 旁白及配角台词 `400 VOICE_SEGMENT_NOT_SPEAKABLE`，空文本 `400 VOICE_SEGMENT_EMPTY`；角色语音停用 `409 VOICE_DISABLED`；未找到句段 `404 MESSAGE_SEGMENT_NOT_FOUND`；缺省 `emotion` 时等待并消费 `segment.voice_emotion`（至多 `1800ms`）；上游异常 `409 TTS_VOICE_UNAVAILABLE` / `502 TTS_SYNTHESIS_FAILED` / `503 TTS_SERVICE_UNAVAILABLE` / `504 TTS_TIMEOUT` |

### 2.2 过场图任务与受管素材接口

以下路由由 [scene-image-routes.ts](../../apps/backend/src/http/scene-image-routes.ts#L14-L64) 注册，请求体由 [schemas.ts](../../apps/backend/src/http/schemas.ts) 与路由校验约束：

| 方法与路径 | 输入 | 成功响应 | 主要校验与错误码 |
| --- | --- | --- | --- |
| `POST /v1/roles/:roleId/windows/:windowId/messages/:messageId/scene-images` | `{ idempotencyKey, layerMode? }` | `201` 新任务 / `200` 同一幂等键复用；均含 `{ task, duplicate }` | 角色删除中 `409 ROLE_DELETING`；非助手消息／缺少执行归属／消息仍 `generating` 返回 `409 SCENE_IMAGE_ANCHOR_INVALID`；消息无句段返回 `409 SCENE_IMAGE_SEGMENTS_MISSING` |
| `GET /v1/roles/:roleId/windows/:windowId/scene-images/:taskId` | — | `200 { task }` | 跨窗口或不存在返回 `404 SCENE_IMAGE_TASK_NOT_FOUND` |
| `GET /v1/roles/:roleId/scene-images/assets/:assetId` | — | `200` 原始图片字节（`cache-control: private, max-age=31536000, immutable`） | 记录缺失 `404 SCENE_IMAGE_ASSET_NOT_FOUND`；文件丢失 `404 SCENE_IMAGE_ASSET_FILE_MISSING`；格式／长度不符 `500 SCENE_IMAGE_ASSET_CORRUPT` |

### 2.3 数据归属与持久/内存分布

| 存储层级 | 具体载体 | 归属与生命周期说明 |
| --- | --- | --- |
| **每角色业务库**（`BUSINESS_SCHEMA_VERSION = 28`，见 [schema.ts](../../apps/backend/src/storage/core/schema.ts)） | `windows`、`messages`、`executions`、`message_segments`、`execution_stream_events`、`scene_image_tasks`、`scene_image_assets`、`role_scene_references`、`model_calls` | 一轮回复在 `messages` 保持一条；`message_segments` 记录 `segment_id`、`ordinal`、`kind`（`speech` / `narration`）、字符起止偏移、`outfit_id`、`home_asset_id`、`sprite_asset_id`、`voice_emotion`（V19 新增，仅 `speech` 句段写入）、`annotated_at`；`scene_image_tasks` 记录锚点消息／执行、`trigger_source`（`manual` / `auto`，`idx_scene_image_auto_attempt` 约束同消息至多一条自动单号）、`layer_mode`、`start_segment_id`～`end_segment_id`、`attempt_no`、`config_json`（固定服务、自动配置与锚点快照）；`scene_image_assets` 按 `task_id` 唯一索引约束每任务最多一张成图；`role_scene_references`（V27）保存 `img2img` 每套服饰专属参考图元数据 |
| **每角色文件系统** | `<roleDir>/scene-images/<assetId>.<ext>`、`<roleDir>/appearance/<assetId>.<ext>` | 过场图成图仅通过 `readAsset(roleId, assetId)` 校验路径与魔数读取，相对路径不通过 HTTP 暴露；`img2img` 服饰参考图存放于 `<roleDir>/appearance/<assetId>.<ext>` 并通过受管路由存取 |
| **后端进程内存态** | `InputStateRegistry`（[input-state.ts](../../apps/backend/src/application/conversation/input-state.ts#L12)）与 `blockedWindows` | 输入状态 1 秒自动过期，重启动清空，不持久化；执行异常写入 `blockedWindows`（同时排除因进程中断 `PROCESS_INTERRUPTED` 结算的历史异常），直到该窗口收到新消息或用户显式重试（`retryFailedReply`） |
| **桌面渲染器内存与本地存储** | `useWindowSession` 会话状态与 `drafts`；`localStorage` | `drafts` 按 `${roleId}:${windowId}` 分键隔离；失败回复保留 `failedReply`（结合 SSE `execution_failed.failedMessageId` 与快照 `failedReply`/`awaitingReply`）在 `ChatPane` 渲染原地重试入口；`nowadays-dialogue-voice` / `nowadays-dialogue-scene` 与 `nowadays-dialogue-dock`（见 [Conversation.tsx](../../apps/desktop/renderer/src/pages/Conversation.tsx#L22-L27)）记录演出本地偏好；音频缓存（`MAX_CACHE = 48`）通过 `URL.createObjectURL` 驻留并在切换角色／窗口／卸载时释放 |

### 2.4 SSE 事件类型与消息接收等待原因

工程、动态和扩展事件流每 15 秒发送注释心跳。响应结束、连接关闭或写入失败时释放订阅和计时器，工程订阅者的异常由宿主隔离。[事件流写入](../../apps/backend/src/http/sse.ts)

1. **SSE 数据帧与心跳**（[路由解析](../../apps/backend/src/http/routes.ts)、[重放校验](../../apps/backend/src/storage/conversation/stream-replay.ts)、[窗口订阅](../../apps/backend/src/application/conversation/conversation-stream-hub.ts)）
   - V1 的 `execution` 帧沿用数值 ID。查询参数 `after` 与请求头 `Last-Event-ID` 取较大值，非零游标必须命中本角色、本窗口的事件行。
   - V2 的 `execution` 帧使用 `id: <streamEpoch>:<streamEventId>`，载荷同时提供这两个字段。URL 与请求头分别校验，同代有效游标才取较大位置。格式错误、负数、超过窗口高水位或保留区内无法精确匹配的编号均返回 400。
   - 窗口换代发送 `reset_required`，原因为 `EPOCH_CHANGED`。同代正游标低于保留线时原因为 `CURSOR_EXPIRED`。控制帧携带当前 `streamEpoch`，无 ID，不入库，发送后结束连接。等待可写后与每次补读前均复核边界。V61 只提供按窗口分批推进逻辑保留线的入口，默认保留历史事件。
   - 空闲连接每 `15_000` ms 输出 `: heartbeat\n\n`；客户端断连或 `closeStreams(roleId)` 时立即清理对应的 `clientId` 输入态并尝试恢复队列调度。
2. **现行 16 种 `ConversationStreamType`**（[conversation.ts](../../apps/backend/src/domain/conversation.ts#L9-L25)）：
   - `execution_started`、`message_delta`、`tool_started`、`tool_backgrounded`、`tool_result_saved`、`message_segments`（支持流式 `partial: true` 与终态正式段）、`segment_annotations`、`scene_image_task`、`scene_state_updated`、`message_completed`、`message_interrupted`、`execution_superseded`、`execution_paused`、`execution_failed`、`task_cancelled`、`turn_mutated`。
3. **消息接收等待原因 `ConversationWaitReason`**（[conversation.ts](../../apps/backend/src/domain/conversation.ts#L25-L30) 与 [conversation-scheduler.ts](../../apps/backend/src/application/conversation/conversation-scheduler.ts)）：
   - `ROLE_STOPPED`：角色处于停止／暂停态。
   - `MODEL_MISSING`：未配置或缺失可用对话模型。
   - `BUSY`：角色其他执行仍在运行（含后台任务／主动执行占槽）。
   - `WINDOW_BLOCKED`：当前窗口因上轮失败被加入 `blockedWindows`。
   - `QUEUE_PENDING`：无上述阻断但排队尚未轮到当前消息。

---

## 3. 状态流转、并发切换、失败恢复与前后端边界

**直聊事件。** 前后端共用[事件类型与帧校验](../../apps/backend/src/domain/conversation-stream.ts)。写入返回背压时，当前帧已进入响应缓冲区，等到可写再从下一帧继续。断开和停止均释放等待与角色库借用。通用 SSE 对可替换的快照只保留最新构造函数，增量队列超限时断开并由客户端重新同步。

**房间同步。** 群聊首次订阅及重新连接读取最近 40 棒。连续版本合并增量，跨版本以最新快照恢复。历史按 `before` 游标向前读取，每页最多 80 棒。改名与导演设置推进 `metadataRevision`，独立于演出版本。旧响应不能覆盖已知的新元数据。修改导演须携带读取时的修订号。

**群聊发布与接棒。** 房间库 V3 在同一事务内追加稳定句段、更新生成中的棒次并推进 `version`，提交后唤醒订阅。桌面遇到 `baseVersion` 缺口时主动读取完整快照，合并在途请求并对失败或落后的快照退避重试。生成中可以阅读和配音。桌面向 `POST /v1/rooms/:roomId/presented` 提交 `clientId`、`turnId`、`revision`、从零开始的 `throughOrdinal` 和 `expectedVersion`。普通确认只单调更新阅读位置。正式完成且末段已揭示后另带 `finalSegmentId`，只在同一调度版本接受交棒，领取前复核输入等待和点名。旧客户端的 `segmentId` 仍只用于确认已完成的末段。

**单房恢复。** 房间库按见证者和棒次补投，成功者无需等待其他角色。演员已提交角色库 `room_result_json` 时，重启核对房间已发布前缀并补交尾段、席位和公共账本，不重复调用演员。真实玩家消息受理后只保留已发布部分，作废未封存候选。中断棒封存后仅向见证者投递闭合原话和明确发生的可见动作，标记 `interrupted`，不作为阶段证据。加载已有房间禁止新建空库。损坏、缺失或版本不支持时仅隔离该房间，恢复原文件后可从列表重试。不得将受损房间的任务改投直聊。

**房间过场图。** `POST /v1/rooms/:roomId/scene` 持久受理后返回 202 和房间快照，图片状态通过独立的 `mediaVersion` 同步。任务锁定房间、棒次、修订、图层和输入哈希。跨棒完成只回填有效历史，撤回和重演使原引用失效。多人见证时只开放背景。绘图和图片解码均不暂停阅读、语音或交棒。重启后遗留的活跃任务标为失败，避免自动重复发单。

### 现场声音和后台来信

DL-263 的直聊和群聊共用本机环境音档位。首次进入和损坏值按关闭处理。仅在可见的对话现场加载内置昼夜 OGG 循环。以音频时钟完成淡入、淡出和暂停续播，切换主题时先停旧音源，已作废的解码结果不得启动播放。角色语音真实播放时降低环境音，语音结束、停止和出错后恢复。手机、历史定位、回看和隐藏窗口停止环境音，返回现场续播。离开页面取消后续启动并释放音频资源。

DL-264 的来信只认默认窗口 `message_completed` 中已提交的 `autonomy_share`。角色主窗口的常规对话流仍负责实际消息与未读。新旧事件只要消息或事件标明手机，就不能从提醒取出短信原文。系统通知只传角色显示名及定位字段。应用内纸笺和系统通知共用定位流程，原窗口最小化或隐藏也能收到该窗口的来信。主进程校验可信主帧、开关和原生可见性，按消息编号去重。点击恢复窗口，保留离开配置的草稿确认，按原角色、窗口及消息编号回读渠道和原文。停用通知不停止订阅、落库或后台角色活动。

### 3.1 输入状态、消息提交去重与打断语义

直聊、群聊、工程进度与分享流在浏览器终止连接后重新解析后端地址并退避重建。直聊和分享按游标补读，群聊和工程取新快照。用户在直聊工具栏重试时保留草稿与阅读位置。托管后端意外退出时桌面撤下旧地址，重新通过健康检查后恢复同源代理和扩展资源。

直聊、手机短信和群聊使用同一回车规则。Enter 发送，Shift+Enter 换行，输入法选词与长按重复键不提交。短信选择、拖放和粘贴共用单文件 32 MiB 预检、暂存与移除流程。引用附件保留消息、附件及选段定位。搜索覆盖当前窗口的短信正文、附件名称与引用摘要，按需加载更早的匹配记录。

群聊列表成功返回空列表时直接展示建房表单。勾选成员自动拟名，手动输入后保留自定义名称。新建房间可在高级选项指定导演模型，留空时沿用自动选择。改名接口 `POST /v1/rooms/:roomId/rename` 更新房间索引与快照名称，保留成员、历史和发言版本。过场图与地点背景优先，无指定场景时舞台跟随昼夜切换。

群聊的自动展示只控制已有图片。自动生成由后端在角色发言完成时检查该角色的生图开关、可用服务、图层和房间上次自动受理时间。未授权或冷却中不会自动提交。手动生成独立处理，不改自动冷却。桌面确认封存时随幂等键提交所见发言的 `turnId` 和 `revision`，房间内原子核对末次发言。若已改变，提示重新核对，旧版仅传幂等键的调用仍可用。

桌面会话按房间保留消息草稿、在途状态和重试键。回执只清除本次发送的原文。群聊输入按客户端串行同步，组词中持续续期，离开后清除。隐藏或最小化窗口会暂停逐字显示、语音和末段确认。导演选角与意图随当前棒保留，角色忙碌时只检查可用性。新消息、重新点名、席位或轮次改变使旧选择失效。调度异常按房间记录并指数退避，最长 60 秒。过场图使用任务领取时的生图服务超时，未配置时默认 180 秒。

- **输入态保活与 1 秒退出**（[typing-state.ts](../../apps/desktop/renderer/src/conversation/typing-state.ts#L2-L51)、[input-state.ts](../../apps/backend/src/application/conversation/input-state.ts#L10-L96)）：
  - 前端 `createTypingState` 串行泵送更新并维护 `delay = 1000` ms 定时器；持续键入只刷新过期时间，停输 1 秒后发送 `typing: false`；切换窗口／卸载调用 `close()` 在最后一次请求完成后调用 `DELETE .../input-state?clientId=`；打字本身**不会**中断正在生成的回复（`DL-81`）。
- **提交与活动停止态的判定先后**（[280 §2](../archive/06-workflow-simplification/progress-role-workspace-dialogue-receipt.md#L15-L45)、[routes.ts](../../apps/backend/src/http/routes.ts#L251-L280)、[conversation-service.ts](../../apps/backend/src/application/conversation/conversation-service.ts#L264-L296)）：
  - `POST .../messages` 先查 `findSubmittedMessage`：已存在的 `submissionId` 跳过「禁止新建」门槛，重新清理 `blockedWindows` 并重新评估调度与 `waitReason` 返回 `200`；真正的新提交才触发 `activity.assertCanStart(roleId)`，角色停止时拒绝入库并返回 `409 ROLE_ACTIVITY_STOPPED`。
  - 当返回 `decisionScheduled: false` 且 `waitReason` 为 `ROLE_STOPPED`、`MODEL_MISSING` 或 `WINDOW_BLOCKED` 时，桌面端释放待机输入区并保留原 `submissionId`，显示对应的就地动作（「恢复活动」／「配置对话模型」／「重试」）。
  - 并发竞争保护（`283 §5 R02`）：若 POST 响应尚未返回时 SSE `execution_started` 已经到达并点名 `messageIds` 包含刚入库的用户消息，前端先在 `awaitingSubmission` 期将事件缓存在 `bufferedEvents`，拿到响应后优先以 SSE 为准进入正常演出，避免误跌入 `wait` 提示。
- **打断与暂停节点收敛**（[conversation-execution-runner.ts](../../apps/backend/src/application/conversation/conversation-execution-runner.ts)）：
  - **新消息抢占（`supersedeWindow`）**：同窗口运行中（或他窗口正在自主运行）的执行被标为 `superseded` 并中止控制器；若已有 `partialText`，落库为 `status = 'interrupted'`、生成正式句段并发送 `message_segments` -> `message_interrupted` -> `execution_superseded`；若尚无文字，则清理占位生成的空 `generating` 记录。
  - **角色请求停止（`ROLE_STOP_REQUESTED`）**：只在图节点边界检查（`checkStopBoundary`），不在模型流吐字半途强切；执行与任务记为 `paused`，用户消息保持 claimed 状态等待恢复后续行；若没有后台记忆等在途收尾工作则立即确认停止。
  - **慢工具转后台（`TOOL_BACKGROUNDED`）**：放弃当前执行槽位并保留用户消息领取态，待工具完成后续行。

工具已有成功回执而最后的模型请求中断时，后端在原窗口自动补答一次（DL-191）。补答只读取原回执，禁用工具派发。补答失败或模型明确拒绝请求时，后端将系统回执附在原用户消息下并结束该消息的处理。桌面通过实时事件和历史消息读取相同的回执，已交付的操作不会随下一条消息重新执行。普通聊天未取得工具回执时仍可原地重试。

### 3.2 句段切分、异步标注与舞台立绘回退

直聊和群聊共用[段落演出计算](../../apps/backend/src/domain/segment-performance.ts)、[逐轮模型参数](../../apps/backend/src/application/conversation/turn-model.ts)和[世界书选择](../../apps/backend/src/application/conversation/turn-worldbook.ts)。场景状态、发言身份和消息提交按各自渠道隔离。群聊发言保留房间来源、发言编号与回复目标，摘要只回查实际引用的房间发言。读取房间图片时核对当前有效版本。语音合成在请求前后都校验来源，撤回或换版后旧引用失效。

- **现场回复格式（DL-238）**。普通和故事模式共享客观白描指引，台词用中文双引号，动作和环境用单星号。启用在场状态写入时，潜台词存入场景账本。切分时剥去成对台词引号及句外动作符号，原消息照常保存。句段偏移始终可截回原消息中的净文本。行内重音沿用句段演出，块级文档按原文展示。桌面使用随内容收缩的气泡与框外动作侧线，同轮末行显示时间。配音合成前清理重音标记、旧引号和多余空白。

- **剧情着装（DL-237）**。日常对话以窗口账本中的实际着装为准，衣柜通过 `wardrobe_list` 按需读取。套装切换用 `[[nd:outfit=...]]`，换装前后的句段各自保存立绘与差分。局部穿脱、临时衣物与无衣物状态使用 `roleAttire` 的在身最终态，随消息快照保存和回退。后台日常选衣更新角色穿搭及适用的实时窗口，剧情时钟和未完结的特殊着装继续沿用窗口自己的状态。过场图规划读取目标轮快照，定格区间的套装以实际句段为准。

- **句段切分规则**（[message-segments.ts](../../apps/backend/src/domain/message-segments.ts)）：
  - 整行 `*...*`、`旁白：`、`【旁白】` 划为 `narration`；显式旁白内若出现引号台词或 `台词：` / `对白：` 再切出 `speech`；行内 `*动作*` 与台词拆分保留原文起止偏移；短句合并门槛为 `SHORT_SEGMENT_CHARS = 8`、`MAX_MERGED_CHARS = 30`。
  - 故事模式以执行开始时记录的模式切分，默认正文是旁白，成对的中文引号及显式台词标记用于识别对白。对话区试用强调色与较重字形标记引号对白，旁白使用正文色（DL-212）。
  - 现场正文里的纸面文字、招牌等带明确引用线索的内容连同引号保留在原句旁白中。同一行前后的普通口语按各自句子处理。明确署名的台词如 `店员：「请进。」` 保留为 `speech`，以 `otherSpeaker` 标记配角。与当前角色同名的署名沿用本角色。相邻引号和句中换装沿用该段归属。书页、剧场与回看展示署名，配角台词跳过本角色的语音标注、预取、播放和手动合成。旧记录按原文范围校正归属，保留句段编号和偏移。
  - 流式增量期间 `insertMessageSegments` 为已稳定段落提前发出 `message_segments`（`partial: true`）并保持 `segmentId`；终态提交或打断时对齐／替换未稳定末段。前端 `reconcileFinalSegments` 同步修正 `shown` 进度：若被缩短或末尾段已露出，则立即恢复输入框（`FE-R01` 闭环）。
- **直接对话的内联差分（DL-206）**：换装补丁经 `state_update` 接受后，工具续轮的模型提示与差分解析使用待提交服饰。流式句段按当次模型调用的服饰取图，正式保存时按提交的服饰复核差分归属。标记支持素材 ID 和当前服饰内唯一的完整差分名称，名称解析后仍以素材 ID 保存。重名或未知名称视为无效标记，沿用现有演出回退。
- **表情与语气联动、立绘微动作（DL-248）**
  - 在「角色配置 → 外观 → 编辑服饰」按差分素材 ID 保存可选的语气和动作。语气最多 100 字，留空沿用模型给出的台词语气。动作可选微微凑近、向后轻缩、轻轻点头、轻快一跳或轻颤。原有未配置的差分沿用静态展示。替换差分保留配置，主动清空后重启也保留清空结果。
  - 直接对话和房间均沿用原有选图与语气标记，按换装、表情或语气标记分开相邻短句。角色本人对白优先使用所选差分的语气。配角跳过本角色的声音和微动作，旁白跳过声音。句段保存当时的语气和动作，后续修改配置不改写已保存句段。语气随原语音合成请求传递，实际表现取决于引擎。联动本身不发起额外模型请求。
  - 书页与剧场在对应角色的目标差分就绪时播放一次微动作。重复同图、回看、跳过、布局切换、全屏过场图遮挡及超时回退不补播。减少动效时停用动作和预览，表情切换与语气照常生效。动作不改变原有首帧等待、点击热区或交棒时机。
- **异步表情与语音情绪标注与计量边界**（[segment-annotation-service.ts](../../apps/backend/src/application/conversation/segment-annotation-service.ts)）：
  - 回复正式提交（或主动分享写入）之后异步派发；不再以「存在服饰或 `sprites`」为前提，只要存在未标注句段且需立绘标注或存在 `speech` 台词段即启动标注：无当前服饰／无可用差分时仍基于角色人设、前置对话历史（`listRecentContextBefore` 包含 `sender = 'user'` 的已接收消息及已结束／被打断助手消息）、当前引擎提示（`ttsEngine`）与相邻 `narration`/`speech` 语境生成精炼语音情绪指令 `voiceEmotion`；存在有效差分时在同一调用中联合输出 `spriteAssetId` 与 `voiceEmotion`。
  - 经 `resolveClaimedModelBinding` 协调模型维护窗口与在途占用，并**在扣点与 `model_calls` 登记前先完成适配器及凭据初始化**；因此 `file:` 凭据缺失或格式错误时 `model_calls` 与自主点数均不递增（`216 R03` 终版闭环）。
  - 仅在模型调用返回合法 JSON 后按白名单校验 `spriteAssetId` 并清洗 `voiceEmotion`（非 `speech` 句段强制置 `null`）写回 `message_segments`，同时推送包含 `items[].voiceEmotion` 的 `segment_annotations` SSE 事件；任何解析异常或调用失败都只记录调用结局，**不影响已保存正文与句段展示**。
- **立绘渲染与跨服饰回退链**（[ConversationStage.tsx](../../apps/desktop/renderer/src/conversation/ConversationStage.tsx#L88-L115) 与 [270 §1](../archive/05-model-settings-and-dialogue/progress-dialogue-model-picker.md#L5-L12)）：
  - 对话首帧等待窗口快照与已有差分的有界解码结果。选定完整过场图后从加载阶段接管基础立绘与背景，读取失败时回到基础舞台。
  - 「人物与背景」成图就绪后覆盖基础背景与角色立绘，图片透明部分使用舞台底色。「只换背景」保留角色层。展开期间固定正在查看的过场图，收回后继续在舞台查看（DL-215）。
  - 首次选装前，舞台的基础角色图预览衣柜中第一套可用主页立绘。预览不提交服饰状态，实际服饰与句段演出由角色选装和后端落库确定（DL-213）。
  - 差分选取由 `spriteForRow` 按 `spriteAssetId` 应用，不强制要求句段携带 `outfitId`；同一轮无标注句段沿用同轮前一个有效差分；每一段在提交时同时固化当轮 `outfitId` 与 `homeAssetId`。
  - 舞台角色图按严格降级链取首个未触发解码错误（`failedSources`）的源：`spriteAssetId` 差分图 -> 句段当轮快照 `segmentHomeUrl`（`homeAssetId`） -> 角色当前服饰主页图 `outfitUrl` -> 主题角色底图 `themeUrl`。双缓冲 `CrossfadeLayer` 仅在新图解码完成后切槽淡入。

### 3.3 桌面对话交互、按句语音与对象切换隔离

同一桌面用本地保存的 `clientId` 读取快照、订阅事件与上报演出进度。收到重置帧后立即关闭旧流，撤销待揭示和待播候选，已开始的声音可自然结束。重新读取快照后用新游标订阅。快照失败或连续重置按 1、2、4 秒递增退避，最多 30 秒。切窗或卸载取消在途恢复。

同一输出按客户端确认和本地已揭示位置恢复，首次打开没有确认时只显示首句，快照不自动播音。句段揭示和语音实际触发 `onplaying` 后异步合并上报。预取、排队与失败的播放请求不计入实播。确认失败不阻塞阅读。依据 DL-270，角色说过的内容仍由宿主持久发布的单元决定。

- **逐句推进与等待反馈**（[ChatPane.tsx](../../apps/desktop/renderer/src/conversation/ChatPane.tsx#L177-L335)、[advance.ts](../../apps/desktop/renderer/src/conversation/advance.ts)）：
  - 用户发送后立即清除当前 `wait` 与错误、聚焦消息滚动容器并隐藏输入框；收到首个可用句段即自动推进显示第一句；之后用户在消息区域点击（`shouldAdvanceFromClick`，避开按钮／链接／输入框／已选中文本）或按键 `Enter` / `Space`（`shouldAdvanceFromKey`，且已处理 `Shift+Enter` 换行与 IME `isComposing`/`keyCode === 229`）推进下一段；未到下一段时显示「正在组织回复…」或「下一句还在准备…」（`271 MR-05`）。
  - 一旦终态到达且末段展示完毕（含单句或失败空回复），立即还原输入框并归还草稿焦点（非历史查看态时）。
- **语音播放、情绪联动与停用处理**（[use-segment-voice.ts](../../apps/desktop/renderer/src/conversation/use-segment-voice.ts) · [voice-service.ts](../../apps/backend/src/application/media/voice-service.ts)）：
  - 前端随 `segment_annotations`（及快照）同步每句的 `voiceEmotion`；自动播报存在 **220 ms** 防抖，后端 `VoiceService` 在收到缺省 `emotion` 的 `/speech` 请求时对同轮在途异步标注额外等待有界障栅（至多 **1800 ms**），确保首句在标注未落盘前到达时仍可拿到 `voice_emotion`，超时则安全退回无情绪直合。
  - 仅自动播放已开启且当前处于实时跟随且历史面板未打开时的 `speech`（非 `action`）段；遇到 `action`（旁白）只取消 220 ms 自动播放防抖（`cancelPending`），**保留已经在播的上一句音频直到自然结束或遇到新台词**；新音频切换在 `onplaying` 触发后才停掉旧 `<audio>`（`FE-R02`）。
  - 预取 `current` 及后续最多 2 个可播句段；若后端返回 `409 VOICE_DISABLED`，自动播放与预取即刻静默跳过以省去重复报错，唯有用户手动点击小喇叭会清除停用标记并向服务端重查及 toast 提示。
- **对象切换、恢复草稿与历史隔离**（[use-window-session.ts](../../apps/desktop/renderer/src/conversation/use-window-session.ts)、[Conversation.tsx](../../apps/desktop/renderer/src/pages/Conversation.tsx)）：
  - 每次切换 `roleId` 或 `windowId` 递增 `generation`，关闭旧 `EventSource`、释放全部语音对象 URL 并重置 `CacheGeneration` 与阅读跟随状态；各窗口未发送草稿独立记忆在 `drafts` Map；仅当快照确认了之前因异常恢复且**未被用户编辑过**（`shouldClearRecoveredDraft`）的草稿时才自动清空，避免吞掉用户续写内容（`283 §9 R02`）。
  - 打开 `HistoryPanel`、向上滚动离开底部跟随或定位历史消息时，`stageLive` 变为 `false`，舞台冻结在进入回看前的 `frozenScene` 与 `stageRow`；新到过场图与背景切换不打断当前回看，点击「回到最新」后才按实时进度更新（`FE-R04`）。
  - 首屏读取最近 40 条现场消息，另带最近两条短信以恢复发送和生成状态。未打开短信页时不凭这些消息推进已读。现场与历史面板共用已加载的记录和分页游标，向上滚动或点击「加载更早消息」时只补一页，并保留原文在视口中的位置。关闭历史面板可取消面板发起的请求。短信单独分页，旧窗口按选择逐个读取。
  - 历史面板默认跨日连续阅读，按日期和时段合并同一条消息的句段。时间轴按已显示的记录生成。关键词及附件筛选先匹配已加载的记录，再从当前游标向前按页检索整个窗口，展示命中的文件名及引用摘要。点击结果直接定位原句。搜索和连续翻阅使用独立游标，短信、旧记录和群聊回看按当前窗口或房间隔离。跨页引用优先单独读取原文并标记缺少的上下文，按需补齐中间记录。
  - 长列表按实测高度分块，视口之外的记录用等高占位，键盘焦点和定位目标保持可见。
  - 场景记录按预设启用的可见分组编辑，历史隐藏值随原稿保留。切换或锁定角色卡阶段即时生效，其他字段统一保存。群聊回看支持按渠道、日期、发言人和关键词组合筛选。

- **窗口场景账本格式反馈（DL-210）**：Layer 4 含可通过现有校验器的 JSON 示例，强调对象、对象数组和字段类型。格式有误的场景块仍从流式正文剥离，由消息快照保存失败标记。状态面板只提示当前账本锚点所关联的失败，随末轮回退、重置或新补丁刷新。

**现场地点背景（DL-242）**。启用时空分组的现场对话在实际抵达地点的句段前给出地点标记。后端剥离标记，将对应背景绑定到句段；提及地点和约定出行期间仍显示当下场所。同轮多次换场按阅读顺序生效。优先采用可唯一定位的世界书地点图，再按类别显示通用背景。完整过场图覆盖舞台期间仍保留句段地点，离开过场图区间后恢复当时的基础背景。[开发与验收记录](../archive/05-model-settings-and-dialogue/worldbook-location-backgrounds.md)

### 3.4 过场图任务状态机、配置锁定与图层语义

- **状态流转**：`queued` -> `planning` -> `generating` -> 终态（`succeeded` / `skipped` / `failed`）。每次状态变化写入 `scene_image_task` 流事件并在重连时按游标补全。
- **接收时配置锁定与跨站点保护**（[scene-image-service.ts](../../apps/backend/src/application/media/scene-image-service.ts#L121-L162)、[comfyui-generator.ts](../../apps/backend/src/scene/comfyui-generator.ts#L215-L250)）：
  - 任务创建当刻调用 `generator.lock(roleId)` 将当前服务协议、基地址、超时期限、角色生图设置与服饰锚点序列化进 `config_json`；规划期间用户在设置页修改配置或锚点不影响已在途的旧任务（`CG-R03`）。
  - 进入 ComfyUI 生成前核对快照站点标识与当前服务记录站点标识：若跨站点／改地址，直接结算失败 `409 SCENE_IMAGE_SERVICE_CHANGED`（避免将新站点令牌发往旧地址 `CG-R05`）；同站点更新路径或轮换令牌则继续沿用快照地址与新令牌完成生成。
- **规划输入与图层约束**（[scene-image-service.ts](../../apps/backend/src/application/media/scene-image-service.ts#L335-L450)、[scene-image-store.ts](../../apps/backend/src/storage/media/scene-image-store.ts#L154-L200)）：
  - 文生图规划读取目标回复、之前最多 16 条窗口消息和该回复之前最近一幅成功人物图的出镜记录。按消息顺序定位，重画旧回复时同样只用当时及以前的剧情。图生图上下文上限为 4 条。`outfitForMessage` 只读取目标轮句段固化的 `outfit_id`。
  - 默认注入 `ModelSceneImagePlanner`（以 `FixedSceneImagePlanner` 为缺绑定兜底）：无对话模型时，手动任务回退固定规划（首段到末段 + 请求图层）；有模型但模型调用失败、登记 `model_calls` 失败或返回非法／与手动冲突的图层模式时直接以 `SCENE_IMAGE_PLAN_FAILED` / `SCENE_IMAGE_PLAN_INVALID` / `SCENE_IMAGE_PLAN_UNAVAILABLE` 失败，不回退掩盖错误（`227 R02/R03`）。
  - `CG-03` **回复后自动过场图**：角色开启 `autoGenerateEnabled` 时，仅正式回复提交触发自动任务捕获与单窗口顺序调度（`dispatchAutomatic`），无可用服务时按 `SCENE_IMAGE_AUTO_NO_SERVICE` 结算为 `skipped`；同一窗口处于 `autoCooldownMinutes` 冷却期时按 `SCENE_IMAGE_AUTO_COOLDOWN` 结算为 `skipped`；`ModelSceneImagePlanner` 对自动任务可输出 `draw: false` 并以 `SCENE_IMAGE_AUTO_NOT_SELECTED`（`skipped`）跳过而不产生图片；自动图生图会固定读取对应服饰的 `role_scene_references` 参考图，且生成纯 `background` 时按工作流分支隔离参考图输入。
  - `text2img` 只传文字。背景图沿用[角色画风](./tts-and-image-services.md)与环境镜头，整幅图按实际出镜者加入外貌和穿着。`img2img` 的整幅图读取对应 `role_scene_references` 上传至 ComfyUI `/upload/image` 并注入 `LoadImage`/`ImageScale` 分支（校验 `<= 8 MiB`）。图生图的背景图隔离角色参考，非内置 MOSS 工作流缺少独立背景输出时返回 `422 SCENE_BACKGROUND_WORKFLOW_REQUIRED`。
- **超时竞争、中断清理与启动恢复**：
  - 使用服务侧外层超时（`generator` 固定超时期限或默认 180 秒）+ `AbortSignal` 与 `raceWithSignal` 双重竞争，范围同时覆盖生图请求**与图片像素校验解码**，落盘前再次复查取消状态；ComfyUI 轮询遇到中止时会请求一次 `/queue` 清理远端排队（`CG-R04`）。
  - 写入受管文件采用排他打开 `fs.openSync(..., "wx")` 并立即登记清理路径；中途 `ENOSPC` 等失败会删去半写入文件，即使清理被 `EPERM` 拒绝仍按原失败原因持久化任务终态与 SSE 通知并打警告日志（`227 R05/R06`）。
  - 进程启动执行 `recoverOnStartup()`：`auto` 且尚处于 `queued` 的待触发任务保留队列并恢复调度；`auto` 且处于 `generating` 的任务结算为 `failed`（`SCENE_IMAGE_GENERATION_OUTCOME_UNKNOWN`）；其余未结束任务统一结算为 `failed`（`SCENE_IMAGE_INTERRUPTED`）。
- **前端展示与晚到归属**：
  - 消息区顶部 16px 羽化只在实际滚动偏移大于零时出现，回顶即撤下。最新一条已完成且能发起生成的角色回复常驻「生成过场图」，其他可生成轮在悬停该条消息或焦点进入后显现。
  - 点击推进下一句覆盖右侧消息滚动区、底部推进／输入外围区域（`.dialogue-zone`）与左侧立绘／舞台区域（避开可交互控件、正在编辑的表单、工具栏与文本选中）；键盘聚焦非交互区时按空格键或 `Enter` 也可推进（DL-228）。
  - 过场图交互与分层进度（DL-228 修订 DL-189）：回复末尾统一使用小图标表示生成、查看与重画；点击「生成过场图」默认直接请求 `full_scene`（「人物与背景」，不可用时自动回退 `background`）；生成与重画期间在回复末尾分阶段展示「排队中… → 调用模型规划场景… → 正在绘制过场图… → 显影准备中…」；点击查看图标打开后再次点击可收起，左侧场景图右上角仅保留「展开画面」按钮；「重新生成过场图」弹窗提供基于上次完整正向提示词手动修改直出与重新调用模型规划两种重绘分支。
  - 重画提示词（DL-229）：弹窗同时预填最终正向词与任务快照负向词。缺少负向词快照的旧任务从角色生图配置取值。手改直出使用两栏当前文本，重新调用模型时重新规划正向词并使用当前负向栏。负向栏支持编辑和清空，覆盖范围限本次任务。
  - 在场与空间（DL-230）按人物以 `appearanceDelta` 保存仍有效的发型、服饰等差异，用 `action` 记录当下动作。更新该字符串时写全剩余差异；省略时沿用，全部还原时显式写空串。重列在场名单时按姓名和身份沿用仍在场者的造型。
  - 结构化回复（DL-189）以一条阅读块展示。Markdown 支持标题、列表、引用、代码块和表格，JSON、XML 与可识别的 YAML 保留原文。历史消息从保存的正文重建。阅读块跳过语音预取与播放，普通对白与星号动作沿用逐句演出。

---

### 3.5 角色级对话预设与 B3 扩展场景（DL-226）

面对面单聊与故事续写沿用作者的表达范围。默认节奏下，台词或现场白描都能独立成段。玩家只写动作或场景时，角色可以继续手里的事，也可以开口。系统不据此推断玩家意愿。未说话的段落仍按旁白流式交付、保存并进入后续历史。手机消息与纯台词卡沿用各自的表达规则。

故事的默认篇幅随情节详略变化。续写按实际送达的历史去重，已在原文里的叙述不再另附段首。即使预算裁短了历史，待玩家决定的事和已拒绝、暂缓的选择仍独立保留。重新生成回复要按新旧消息的可见性重新核对这些选择。

现实时间的面对面单聊在窗口压缩后，可根据玩家当下公开提到的具体细节，回看同一窗口、同一频道两次相关的完整往来。只作可省略的原文背景，不写成习惯、承诺或关系结论。人物可以改变做法，也可以不再提及。

已启用场记的窗口区分固定陈设、天气、剧情时刻和轮末仍在的光线与声响。同批玩家来句按发生顺序核对，别人说的话不能结束本人正在做的事。明确空手或换持时，只收掉对旧物件的直接持握动作。其他活动可继续，已写明的新动作优先。

故事窗口的预设、角色卡和本轮提示共用剧情时刻。玩家明示的场记优先，缺少的日期或钟点留空，不用设备时间补齐。现实跨日、谈及约定和自动续写都不单独触发换日。手机私聊仍使用现实时间。同日再次报时可以接着演。明确换日后，短场记写明的新地点可以直接用于首镜，配角保留档案，是否随行以新一幕为准。

跨月或跨年重逢时，以玩家实际写明的换幕和本窗快照接续当时可见的近期原话。时隔多久不能证明其间的行动已经完成。手动调整时钟、编辑或撤回会使不再可靠的衔接失效。对跨窗、工具回查和跨端认知不开放额外权限。

旁人可以交谈、忙自己的事或先走。署名给旁人的问句留在演出和回放里，不自动加入玩家的待选项。续写允许玩家暂时不参与。角色重问不会解除玩家的拒绝，玩家明确改口后按新的决定接续。

- **单角色统一配置与全局模板库（3A）**：全局 `dialogue_presets`（`app.sqlite`）支持原生 JSON v1/v2、SillyTavern Chat Completion JSON 导入（仅启用支持项并保留 `skippedDetails` 跳过原因）及应用内新建、编辑、复制、删除（`system` 不可删；选定系统预设时界面隐藏不适用编辑与删除按钮）。角色级配置位于角色业务库 V40（`role_dialogue_presets`、`role_dialogue_preset_versions`）并纳入 [config-writes.ts](../../apps/backend/src/http/config-writes.ts) 热生效写入，绑定某模板后保存独立定义快照副本与递增版本号，供该角色全部直接对话窗口共用，修改或删除全局模板不影响已选角色，角色侧支持显式「同步模板更新」；`GET /v1/roles/:roleId/dialogue-preset` 一并下发 `systemDetails`（与提示词构建共享真实指令与字段原文）。
- 角色可独立调节五条守则、叙述视角、内心描写、回复长短和思考标签清洗。`prompt` 影响文风，`recency` 在本轮末尾提醒，按角色覆盖和渠道筛选后合计最多 400 字。`custom_scene` 声明允许回填的字段，`tag_capture` 声明可以捕获的标签。系统提供日常陪伴、沉浸故事和冒险与跑团三套可复制模板。
- 执行开始时冻结预设版本。现场按作者分类与原序载入当前阶段的全部示例，手机读取当前卡核及口吻。角色的可选采样只进入直接对话和故事续写。稳定文本进入可缓存前缀，带动态时刻的指令和临场提醒在本轮展开。角色已知的世界书条目按关键词与实际请求预算整条准入，对应模型调用留存条目编号。流式出口依次清理思考、场景、捕获和演出标记，再保存正文与句段快照。
- 主动查阅期间，各次模型请求沿用原演出阶段、示例顺序及预设。既有台词已流出时，查阅结束后从该句接着说。历史发言保留现场或短信来源；手机回复采用卡内口语。角色依据真实回执演出已完成的操作，失败或结果未知时保留相应措辞。立绘与语音按正式消息的句段编号读取。[角色主动行动验收](../archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#128-主动查阅履约与桌面验收2026-12-09)
- **桌面对话端入口与交互（4B + 2A）**：对话页「演出设置」展示精简只读预设名称、前往「角色配置 → 预设」跳链及无冗余「已开启/已关闭」文字的故事模式／空输入推进快捷开关，并保留本地播报、过场图与隐藏底栏；「对话情景」弹窗默认呈现简洁只读卡片，仅展示「已启用 + 非空」条目（标注「本轮更新」与「上次记录」），并支持一键切入行内编辑、乐观锁 409 重载与「保留用户锁定区」清空。

### 3.6 面对面与手机的消息展示（DL-233）

无来信触发的主动分享优先遵循相处状态。明确面对面时投递现场，明确分开时投递短信。相处状态未知或缺失时默认发短信，已按面对面建立的待投递分享保留现场渠道。打开、关闭手机和切换焦点不改变相处状态。

相处状态未知且已授权本主窗的手机在线时，电脑离开优先发短信。否则参考主窗最近 24 条有效消息中的最后一次用户输入。刚在现场发言的 5 分钟内优先现场，随后 10 分钟内若手机在前台或最近 5 分钟内曾在前台，优先发短信，其余情况仍在现场接续。最近通过短信发言、没有有效输入或现场已静默 15 分钟时走短信。手机离线或无法读取状态时沿用默认规则，消息仍在电脑正式保存。设备状态只用于投递前判断，不写入剧情、记忆或消息正文。输入、通话、停止提醒及分享来源校验仍按原规则处理。

直接对话按窗口内的来信顺序调度。每轮只领取队首连续的同渠道来信，回复绑定该轮渠道。排在其他渠道之后的来信留待后续轮次，即使与队首渠道相同。实际发送新消息对已开始回复的打断仍按 DL-82 执行。

每条消息按其发送渠道展示正文与附件。实时流、通知预览、引用预览、历史搜索和重连回放均须遵守该归属。手机收起时，现场入口可以显示未读数。角色可依据同一窗口上下文作答，两端各自在本渠道呈现新回复。

手机主动来信在桌面纸笺与动态只提示「收到新短信」，点击定位对应角色和消息。首次进入窗口不初始化为已读。手机打开、窗口可见、未搜索或定位历史且列表抵达末尾时，按角色和窗口推进已读序号。收起手机保留草稿和附件，离开当前角色或窗口后按原归属回收未提交附件，包括晚到的上传结果。

业务库 V46 以 `messages.channel` 保存发送渠道，既有消息归入现场。查看窗口消息时可按 `scene` 或 `phone` 筛选。模型历史、滚动摘要及原话回查保留短信来源，以便角色分清当面听见与从手机得知的事。渠道标记只用于模型上下文，用户保存的原话及其检索偏移以消息正文为准。

手机渠道固定使用对话模式。即使面对面启用了故事预设，手机回复也只包含角色实际发出的聊天话语与附件，不能夹带动作段、心理或场景旁白、立绘差分等演出指令。角色可以在短信里自然说「我刚到车站」。用户发送的原文按原样保存。

### 3.7 对话附件与当轮送图（DL-232，第一阶段）

- **上传与提交分离**：`POST /v1/roles/:roleId/attachments`（multipart `files`）只把文件写入角色目录 `attachments/<attachmentId>.<扩展名>` 并登记 `staged` 行，返回附件标识；正式发送由消息接口携带 `attachmentIds`，与消息同一事务提交为 `committed` 并按数组顺序记 `ordinal`。正文与附件至少一项非空，单份 32 MiB、单条 9 份、合计 96 MiB。提交摘要在有附件时并入附件顺序，旧无附件消息仍按原正文哈希识别重复提交。
- **归属与版本**：附件按角色校验归属，读取时解析路径必须仍在 `attachments/` 根下；历史引用指向发送时的受管文件版本，消息视图只暴露标识、顺序、文件名、类型与体积。已发送附件不能单独删除；上传暂存项 24 小时后随下一次上传清理。删除消息不删除附件文件（后续清理专项处理）。
- **模型输入**：待处理消息按 `[附件 N：文件名（类型，媒体类型，大小）]` 追加文字事实，纯附件消息不产生空白轮；本轮图片附件按 12 张 / 64 MiB 上限转为多模态图片随用户消息发送，原图不进入正文、工具回执或检查点。近期历史中的附件只留文字事实，重看历史图片与立绘由后续 `view_image` 工具承担。手机渠道与现场共用该契约，展示边界见 3.6。
- **桌面交互**：输入区支持附件按钮、拖入与粘贴截图，发送前可预览、前后移动、移除与重试；有就绪附件时正文可为空，故事续写只在真正空草稿且无附件时提供。发送成功后清空暂存条；等待重试沿用原提交编号、正文、渠道、回复目标、引用与附件顺序。消息内图片显示缩略图并可查看原图，文档与其他文件显示文件卡，历史检索命中附件文件名。切换窗口时丢弃未发送的暂存项。

- 文本与 CSV 每段最多 8,000 个 UTF-16 代码单元，按实际展示的完整行返回结束位置。单行过长时显示截断提示，保持起始行并将 `nextOffset` 作为下次的 `offset` 续读。PDF 的 Flate 单流解压上限为 8 MiB，文档累计 32 MiB，超限返回 `413 PDF_DECOMPRESSION_LIMIT`。

### 3.8 主对话失败与补答（DL-234）

未显示正文且遇到请求超时或瞬时模型故障时，同一失败链至多自动补答一次。HTTP 404、已显示半句及明确不完整结束保留原消息，等待原位手动重试。补答记录关联上一失败执行，重启后沿用同一限制。工具已派发时，补答只读已保存的事实和结果。

失败后可在消息旁进入对话模型配置，返回后按原消息编号重新回复。已交付的系统回执继续随原来信显示。桌面根据模型事件和工具事件显示等待服务、等待正文、接收回复或执行工具。

## 4. 验证范围与可执行命令

前两阶段新增的目标契约见 [DL-232 与 DL-233 决策记录](../digital-life-direction-decisions.md#dl-232-对话附件与角色读写交付) 和[对话附件与手机聊天开发方案](../archive/05-model-settings-and-dialogue/conversation-attachments-and-phone.md)。以下既有验证范围按各自条目认定。

> 严格区分验证范围与真实服务边界：除显式标注为「待真实联调」的项外，当前全部自动化与独立复核均运行于本地 SQLite、离线脚本模型与本机模拟 HTTP 替身（`realServiceCalls=0`）。

### 4.1 已通过独立复核范围（离线 / 模拟外部服务）

| 范围 | 测试与验证证据 |
| --- | --- |
| 句段切分、流式部分段、异步表情标注与计量、SSE 重连与快照游标 | [conversation-performance.test.ts](../../apps/backend/tests/integration/conversation-performance.test.ts) · [216 独立复核](../archive/03-appearance-and-performance/conversation-performance-independent-review.md#6-217-第-7-节补修独立复验) |
| 手动过场图任务幂等、模型／固定规划、`background` vs `full_scene`、历史服饰、故障写盘与启动恢复 | [scene-image-core.test.ts](../../apps/backend/tests/integration/scene-image-core.test.ts) · [scene-image-planning.test.ts](../../apps/backend/tests/integration/scene-image-planning.test.ts) · [227 独立复核](../archive/03-appearance-and-performance/scene-image-independent-review.md#7-228-第-10-节-r06-独立复验) |
| ComfyUI 过场图适配器、配置锁定、跨站点变更拒绝（`CG-R01～R05`） | [comfyui-client.test.ts](../../apps/backend/tests/integration/comfyui-client.test.ts) · [250 独立复核](../archive/04-role-settings-and-media/comfyui-independent-review.md#251-第-5-节补修独立复验) |
| 消息接收去重、`waitReason` 回执、乱序 SSE 缓冲与恢复确认 | [message-receipt.test.ts](../../apps/backend/tests/integration/message-receipt.test.ts) · [workflow-simplification-fixes.test.ts](../../apps/backend/tests/integration/workflow-simplification-fixes.test.ts) · [workflow-recovery-fixes.test.ts](../../apps/backend/tests/integration/workflow-recovery-fixes.test.ts) · [283 §4～§9](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#4-284-修复独立复验) |
| 桌面对话演化、输入状态 1 秒防抖／清理、窗口会话、立绘降级链、逐句点击与 `FE-R01～R04` / `MR-04～05` | [conversation-advance.test.ts](../../apps/desktop/renderer/tests/conversation-advance.test.ts) · [conversation-typing.test.ts](../../apps/desktop/renderer/tests/conversation-typing.test.ts) · [conversation-window-model.test.ts](../../apps/desktop/renderer/tests/conversation-window-model.test.ts) · [conversation-performance.test.ts](../../apps/desktop/renderer/tests/conversation-performance.test.ts) · [conversation-review-regression.py](../../apps/desktop/tests/live/conversation-review-regression.py) · [231 独立复核](../archive/03-appearance-and-performance/conversation-desktop-independent-review.md#4-232-修复独立复验) · [271 §8](../archive/05-model-settings-and-dialogue/model-settings-and-dialogue-independent-review.md#8-276-补修独立复验) |

### 4.2 实现方自验、待独立复核范围

- 对话与历史面板共用全站羽化遮罩，保持已打开的历史面板与滚动位置，减少动效时直接提交最终主题。[阶段二记录](../archive/02-desktop-ui-and-relations/frontend-refinement-v2.md#阶段二跨页壳层与主题切屏) · [主题门禁](../../apps/desktop/tests/e2e/theme-transition.e2e.cjs)
- [238 对话页顶部精简与布局调整](../archive/02-desktop-ui-and-relations/dialogue-layout-refinement.md) 与 [239 隐藏底部导航栏偏好](../archive/02-desktop-ui-and-relations/dialogue-dock-visibility.md)（对应脚本 [dialogue-layout.e2e.cjs](../../apps/desktop/tests/e2e/dialogue-layout.e2e.cjs)）：右上角图标收纳、窄屏适配与 Dock 持久化偏好。

### 4.3 未实现能力与真实联调缺口

- **已通过独立复核与本机实时媒体联调的增量能力（2026-11-21）**：
  - `CG-03` 自动过场图、ComfyUI `img2img` 服饰参考图上传与纯背景分支隔离、桌面失败回复原地重试（`retryFailedReply`）与分段音频播放切窗清理均已通过独立代码复核、全量离线回归及本机实时 `nowadays-tts-v1`（`cosyvoice`/`indextts`）与 ComfyUI `MOSS-Image`（自动 `background` + 手动 `img2img` `full_scene`）Electron E2E（文本对话使用确定性桩）。
- **剩余能力与真实联调缺口**：
  - 真实多模态 LLM 对话流全栈串联、多语种长句 TTS、ComfyUI 长等待取消清队列／8 MiB 与 32 MiB 实机上限，以及设置页 `img2img`／`OutfitReferences` 专属 UI 交互 E2E 仍待后续补测。
- **生图配置未就绪占位 vs 失败策略**：当前未配置真实生图服务时仍沿用 `FakeSceneImageGenerator` 产出样例图（`248 §10` 指出正式版需收口为明确失败或开关边界）。
- **跨全部历史的日期统计**仍需专门的聚合接口。时间轴按已显示的记录生成，关键词查询已支持按页检索整个窗口。
- **半写入残留自动清扫任务**：当前依赖单次失败删除及管理员／日志定位，`227 §7` 遗留后台清扫尚未实施。
- 指定句段范围出图仍待确认。历史与舞台查看同一张最近成功图，重画期间及失败时保留上一张图，新图成功后替换。
- **尚未真实联调的能力**：真实模型长时间流式断开恢复、真实 TTS / IndexTTS 中文听感与设备输出、真实 ComfyUI + MOSS-Image 显存与耗时（[STATUS.md §2](../STATUS.md#当前待办)）、Windows 打包后整包运行。

### 4.4 可执行验证命令

```powershell
# 1. 后端类型检查、全量单元测试与 21 步统一离线验收（Node 24）
cd apps/backend
npm run typecheck
npm test
npx -y node@24 scripts/verify/accept-offline.mjs

# 定向复验本专题核心测试
npx -y node@24 --import tsx --test tests/integration/conversation-performance.test.ts tests/integration/scene-image-core.test.ts tests/integration/scene-image-planning.test.ts tests/integration/comfyui-client.test.ts tests/integration/message-receipt.test.ts tests/integration/workflow-simplification-fixes.test.ts tests/integration/workflow-recovery-fixes.test.ts

# 2. 桌面渲染层门禁、单测、构建与桌面壳单测
cd ../desktop/renderer
npm run check
npm test
npm run build
cd ..
npx -y node@24 --test tests/unit/*.test.cjs

# 3. 隔离 Electron + 本地后端链路／布局／换光验收脚本（仓库根目录）
cd ../..
npx -y node@24 apps/desktop/tests/e2e/workflow-real-backend-chain.e2e.cjs
npx -y node@24 apps/desktop/tests/e2e/dialogue-layout.e2e.cjs
npx -y node@24 apps/desktop/tests/e2e/theme-transition.e2e.cjs
```

---

## 5. 源文件、已知缺陷与复核追溯

### 5.1 已知缺陷与未决清单

| 编号 / 来源 | 问题摘要 | 当前状态 |
| --- | --- | --- |
| `292-R07`（[283 §28](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#28-292-第-8-节独立复验)） | `POST /v1/roles/:roleId/scene-image/preview` 通过 `AppearanceStore.getOutfit(outfitId)` 核验当前角色未删除服饰归属，异常或不存在返回 `404 OUTFIT_NOT_FOUND` | **已独立复核通过**（[283 §28](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#28-292-第-8-节独立复验)） |
| `237～239`（[STATUS.md](../STATUS.md#当前待办)） | 对话页日落换光、右上角图标收纳及隐藏 Dock 开关已完成实现方自验 | 待独立复核 |
| `223 §2` / `223 §4` / `248 §10` / `231 §1` | `CG-03` 自动触发过场图、`CG-04` 独立复核与真实生图适配、ComfyUI 图生图与服饰锚点图上传（后续能力）、未配置占位图回退策略、服务端历史检索、残留文件清扫 | 待设计／待实施／待复核联调 |
| [STATUS.md §2](../STATUS.md#当前待办) | `278 §4` 首次配置与对话恢复完整联调、真实 TTS／ComfyUI／多模型服务联调 | 待联调 |

### 5.2 核心实现文件清单

- **后端域模型、路由与输入验证**：
  - [conversation.ts](../../apps/backend/src/domain/conversation.ts) · [message-segments.ts](../../apps/backend/src/domain/message-segments.ts) · [scene-image.ts](../../apps/backend/src/domain/scene-image.ts) · [errors.ts](../../apps/backend/src/domain/errors.ts)
  - [routes.ts](../../apps/backend/src/http/routes.ts) · [scene-image-routes.ts](../../apps/backend/src/http/scene-image-routes.ts) · [voice-routes.ts](../../apps/backend/src/http/voice-routes.ts) · [schemas.ts](../../apps/backend/src/http/schemas.ts)
- **后端应用服务与存储**：
  - [conversation-service.ts](../../apps/backend/src/application/conversation/conversation-service.ts) · [message-service.ts](../../apps/backend/src/application/conversation/message-service.ts) · [input-state.ts](../../apps/backend/src/application/conversation/input-state.ts)
  - [segment-annotation-service.ts](../../apps/backend/src/application/conversation/segment-annotation-service.ts) · [scene-image-service.ts](../../apps/backend/src/application/media/scene-image-service.ts) · [voice-service.ts](../../apps/backend/src/application/media/voice-service.ts)
  - [场景模型调用与结算](../../apps/backend/src/application/media/scene-plan-runner.ts) · [model-planner.ts](../../apps/backend/src/scene/model-planner.ts) · [fixed-planner.ts](../../apps/backend/src/scene/fixed-planner.ts) · [comfyui-generator.ts](../../apps/backend/src/scene/comfyui-generator.ts)
  - [conversation-store.ts](../../apps/backend/src/storage/conversation/conversation-store.ts) · [scene-image-store.ts](../../apps/backend/src/storage/media/scene-image-store.ts) · [schema.ts](../../apps/backend/src/storage/core/schema.ts)
- **桌面前端渲染器**：
  - [Conversation.tsx](../../apps/desktop/renderer/src/pages/Conversation.tsx) · [use-window-session.ts](../../apps/desktop/renderer/src/conversation/use-window-session.ts) · [use-segment-voice.ts](../../apps/desktop/renderer/src/conversation/use-segment-voice.ts)
  - [ChatPane.tsx](../../apps/desktop/renderer/src/conversation/ChatPane.tsx) · [ConversationStage.tsx](../../apps/desktop/renderer/src/conversation/ConversationStage.tsx) · [HistoryPanel.tsx](../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx)
  - [typing-state.ts](../../apps/desktop/renderer/src/conversation/typing-state.ts) · [advance.ts](../../apps/desktop/renderer/src/conversation/advance.ts) · [window-model.ts](../../apps/desktop/renderer/src/conversation/window-model.ts) · [history.ts](../../apps/desktop/renderer/src/conversation/history.ts) · [performance.ts](../../apps/desktop/renderer/src/conversation/performance.ts) · [theme-feather.ts](../../apps/desktop/renderer/src/ui/theme-feather.ts)

### 5.3 归档与复核文档追溯

- 契约与方案来源：[174 P2-01 契约 §8](../archive/01-backend-prototype/p2-01-memory-agent-contract.md#8-对话执行输入状态与中断) · [213 对话演出方案](../archive/03-appearance-and-performance/conversation-performance-backend-plan.md) · [223 对话演出开发文档](../archive/03-appearance-and-performance/conversation-performance-development-guide.md) · [225 桌面对话开发文档](../archive/03-appearance-and-performance/conversation-desktop-development-guide.md) · [248 ComfyUI 适配](../archive/04-role-settings-and-media/comfyui-adaptation.md) · [270 §1～§2](../archive/05-model-settings-and-dialogue/progress-dialogue-model-picker.md) · [280 §2](../archive/06-workflow-simplification/progress-role-workspace-dialogue-receipt.md#2-消息接收结果与等待原因)
- 实施与自验记录：[215 句段与标注](../archive/03-appearance-and-performance/conversation-segments-implementation.md) · [224 CG-01](../archive/03-appearance-and-performance/scene-image-cg-01-record.md) · [226 CG-02](../archive/03-appearance-and-performance/scene-image-cg-02-record.md) · [229 FE-01](../archive/03-appearance-and-performance/conversation-desktop-fe-01-record.md) · [230 FE-02](../archive/03-appearance-and-performance/conversation-desktop-fe-02-progress.md) · [237 换光](../archive/02-desktop-ui-and-relations/dialogue-theme-transition.md) · [238 布局](../archive/02-desktop-ui-and-relations/dialogue-layout-refinement.md) · [239 Dock](../archive/02-desktop-ui-and-relations/dialogue-dock-visibility.md)
- 独立复核记录：[216 第一包复核](../archive/03-appearance-and-performance/conversation-performance-independent-review.md#6-217-第-7-节补修独立复验) · [227 过场图复核](../archive/03-appearance-and-performance/scene-image-independent-review.md#7-228-第-10-节-r06-独立复验) · [231 桌面对话复核](../archive/03-appearance-and-performance/conversation-desktop-independent-review.md#4-232-修复独立复验) · [250 ComfyUI 复核](../archive/04-role-settings-and-media/comfyui-independent-review.md#251-第-5-节补修独立复验) · [271 §8](../archive/05-model-settings-and-dialogue/model-settings-and-dialogue-independent-review.md#8-276-补修独立复验) · [283 复核](../archive/06-workflow-simplification/workflow-simplification-independent-review.md)
