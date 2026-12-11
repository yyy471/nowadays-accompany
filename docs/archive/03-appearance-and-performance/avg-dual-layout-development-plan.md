# 传统 AVG 剧场与双布局切换开发方案（DL-247）

> **状态**：单人和多人现场均已接入，已进入离线自验 · **基准日期**：2026-12-10 · **关联决策**：[DL-247](../../digital-life-direction-decisions.md#dl-247-共用书页对白-传统-avg-剧场双布局演出补充-dl-138dl-147dl-206dl-228) · **配套后端**：[群聊、导演调度与记忆回流开发方案](../05-model-settings-and-dialogue/group-chat-director-development-plan.md)

## 一、目标与现有代码基线核查

在严格遵循 [前端设计规范](../../specs/frontend-design-system.md)（`--nd-*` 语义令牌、`tokens.json` 唯一源、`ui/` 基础组件、`useMotionPolicy()` 与 `lint:styles` 检查）的基础上，为**单人现场（`scene`）与多角色群聊**提供共用的「**书页对白 ↔ 传统 AVG 剧场**」双布局切换。

| 仓库现状（已核实） | 对双布局落地的硬约束 | 对应代码基线 |
| --- | --- | --- |
| `Conversation.tsx` 混合会话快照、首句 `shown=1` 推进与单人 `currentId` 素材解析 | 播放控制器只持有无法从快照推导的状态，切布局共享同一会话、SSE 与播放器；「已呈现」须以末段打字机完整揭示为准 | [Conversation.tsx](../../../apps/desktop/renderer/src/pages/Conversation.tsx) · [use-window-session.ts](../../../apps/desktop/renderer/src/conversation/use-window-session.ts) · [session-snapshot.ts](../../../apps/desktop/renderer/src/conversation/session-snapshot.ts) |
| `use-segment-voice.ts` 按当前窗口作用域切换时会 `releaseAll()` 截断音频，后端 `VoiceService` 从单角色库查询 `windowId + segmentId` | 群聊共用房间级单一音频播放器避免换人断尾音；后端新增房间语音接口按棒修订校验发言人并取该角色音色 | [use-segment-voice.ts](../../../apps/desktop/renderer/src/conversation/use-segment-voice.ts) · [voice-service.ts](../../../apps/backend/src/application/media/voice-service.ts) |
| `BustPortrait.tsx` 的 `bustFrame()` 用 `Math.max(..., frameWidth / figureWidth)` 铺满画框；`stage-frame.ts` 与 `spriteForRow()` 未按 `speakerRoleId` 隔离 | AVG 新增剧场半身取景，按剩余安全高度、目标头高与肩宽缩放；差分继承与 `stageFrameTargets` 严格按 `speakerRoleId` 隔离并共用 200 ms 截止时间 | [BustPortrait.tsx](../../../apps/desktop/renderer/src/components/BustPortrait.tsx) · [stage-frame.ts](../../../apps/desktop/renderer/src/conversation/stage-frame.ts) · [stage-reveal.ts](../../../apps/desktop/renderer/src/conversation/stage-reveal.ts) · [window-model.ts](../../../apps/desktop/renderer/src/conversation/window-model.ts) |
| `HistoryPanel.tsx` 将所有助手行显示为同一 `roleName`；`conversation.css` 在 `720×540` 同时触发宽高断点 | Backlog 改为按行取真实发言人名；窄屏舞台严格按扣除顶底栏、席签与输入区后的剩余高度取景 | [HistoryPanel.tsx](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx) · [conversation.css](../../../apps/desktop/renderer/src/styles/conversation.css) |

---

## 二、精简播放控制器与无损双布局切换

1. **只存非派生状态**：
   - 前端播放控制器仅持有：`layoutMode`（`'split' | 'avg'`，存于 `localStorage`，与 `chat | story` 正交）、阅读锚点（`turnId / revision / segmentId / charOffset / isLive`）、各角色最近已揭示帧、以及房间/单窗播放器引用。
   - 当前发言名牌、可推进状态、`latestTurn` 操作资格、可见过场图（`visibleScene`）全部继续从快照与阅读锚点实时推导，不维护第二份镜像副本。
2. **切换与汇报铁律**：
   - 右上角「演出设置」面板切换 `split ↔ avg` 时，不断开 SSE、不重播在播语音、打字中切布局保持已显字符进度；
   - **「已呈现」定义**：只有消息达到终态（`completed / interrupted`）且末段最后一个可见字符完成揭示后，才允许向群聊房间上报一次幂等 `presentedThrough(turnId, revision, segmentId)`；切布局、打开或关闭 Backlog、快进已读段落均不得连发交棒；
   - **渠道边界**：双布局仅用于面对面现场（单人 `scene` 与群聊房间），手机渠道继续使用 [PhoneChat.tsx](../../../apps/desktop/renderer/src/conversation/PhoneChat.tsx)。
3. **书页对白布局（`split`）兼容**：
   - 保留原有左舞台 + 右气泡流；群聊时气泡左上逐棒署名与头像，点击立绘或消息旁点名按钮同样触发 `nominate`。

---

## 三、传统 AVG 剧场视觉、半身取景与多槽位舞台

### 1. 图层叠放与纯享 CG 边界

| 舞台状态 | 画面层与立绘 | 对话框、席签与点击行为 |
| --- | --- | --- |
| **常规 / `background` 过场图** | 全宽地点背景（DL-242）或 `background` 成图铺底；中下部展示半身立绘 | 底部半透明对话框叠在上方；群聊席签与脸肩热区可点击点名 |
| **完整 `full_scene` CG** | CG 覆盖背景与半身立绘层（加载失败回退当前句段地点与立绘） | 保留底部对话框与顶部可用席签；被 CG 遮住的立绘热区退出指针与键盘命中 |
| **纯享 CG（隐藏界面）** | 仅展示完整画面与角落轻量提示（DL-215 可展开大图） | **隐藏并禁用对话框、席签与所有点名热区**；暂停自动推进，**首次点击画面或按 `Esc` 仅恢复界面回到原句** |

> 房间过场图触发前由房间生图预检根据工作流多参考能力决定可选图层与说明（如单参考图工作流优先 `background` + 多层立绘）；单人对话默认策略仍沿用 [scene-options.ts](../../../apps/desktop/renderer/src/conversation/scene-options.ts) 与 DL-228。

### 2. 上半身立绘取景与多人同帧控制

1. **剧场半身模式（`BustPortrait` 新增 `theater` 模式）**：
   - 复用 `portraitMetrics()` 离屏轮廓测量，移除 `frameWidth / figureWidth` 铺满宽度的逻辑；改为基于**对话框上沿（及席签下沿）之间的舞台可用高度**、目标头高占比与脸肩安全宽度计算缩放，人物底边贴齐对话框上沿下方少许裁切掩蔽区；
   - 同套服饰差分共享头部基准；跨服饰切换时将新主页图与目标差分纳入同一次预解码与度量提交，防止切换瞬间人脸上下跳动。
2. **站位参考起点（按实测微调）**：
   - `1 人`：横向 `50%`，目标头高约 `27%～31%`；
   - `2 人`：横向 `30% / 70%`，目标头高约 `24%～28%`，固定左右座次不因轮流说话来回交换位置；
   - `3 人`：横向 `18% / 50% / 82%`，目标头高约 `21%～25%`；
   - `4 人及以上` 或 `720×540` 窄窗：同屏固定至多 `2～3` 个半身位（窄窗先固定 `2` 个槽位），优先保留当前说话人与最近互动者，其余在场成员以舞台顶部可滚动/可点名的**在场姓名席签**承接，点名或轮到发言时换入舞台。
3. **多人首帧同步（200 ms 截止时间）与防闪烁**：
   - 扩展 [stage-reveal.ts](../../../apps/desktop/renderer/src/conversation/stage-reveal.ts) 与 `stageFrameTargets`：按 `speakerRoleId` 检索并隔离预解码帧（不在跨角色或跨服饰间向前继承差分）；
   - 当前说话人的主页图、目标差分、取景度量和地点背景共用一个 **200 ms** 截止时间（听者只做后台预热不阻塞切句），到点后名牌、正文和可用画面同帧切换；换人、换装或重演后迟到的旧解码直接丢弃；
   - 说话人由名牌、槽位前移（`z-index`）突出；静默听者保持自然亮度与最后已揭示表情，不每句反复压暗闪亮；减少动效下瞬时落位。

---

## 四、对话框、语音、点击仲裁与配套层

### 1. 底部对话框与单一房间语音播放器

* **样式与小屏底线**：对话框使用 `--nd-semantic-color-surface` 与 `tokens.json` 语义令牌（新增剧场令牌须先改 `tokens.json` 再运行 `npm run tokens` 生成），中文行宽约 `36～42` 字，`720×540` 下按扣除顶栏、Dock、席签与展开输入区后的剩余高度做 `clamp()` 约束，确保人物面部、焦点环与发送按钮不被遮挡。
* **流式打字机**：仅消费稳定 `message_segments`；单句段内按字符揭示（减少动效整句直出），`speech` 与 `narration` 保留现有对白高亮与动作格式，右上显示「下一位：`角色名`」预约角标。
* **单一音频播放器**：单窗或整座房间共用一个 `<audio>` 播放协调器（缓存键为 `speakerRoleId + voiceVersion + turnId + revision + segmentId`），**切说话人不触发 `releaseAll()`**；保留 220 ms 自动防抖、旁白取消待播而不掐断上一句尾音、新音频触发 `onplaying` 后才停掉旧音频；某人语音停用或失败只静默跳过该角色。

### 2. 点击仲裁与配套阅读层

| 操作位置 | 单人现场（`avg`） | 多角色群聊（`avg`） |
| --- | --- | --- |
| **立绘脸肩区域 / 名牌** | 显全本句 / 推进下一句 | 独立 `button[data-no-advance]`，**仅触发 `nominate(roleId)`**，不推进也不截断语音 |
| **角色间空白背景 / 对话框正文** | 显全本句 / 推进下一句 | **显全本句 / 推进下一句**（立绘外透明边框不得吞掉空白背景点击） |
| **顶部「在场席签」** | — | 立即点名该角色并准备换入舞台 |
| **键盘 `Space` / `Enter`** | 非交互区推进；输入框输入 | 焦点在点名按钮时点名，在正文/舞台区时推进 |

* **Backlog、DL-189 长文档与 DL-204**：
  - 打开 Backlog（基于 [HistoryPanel.tsx](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx) 改造为按行显示真实 `speakerName`）冻结实时舞台与自动交棒，保留旧句语音点播与末轮操作入口；
  - 长文档直接复用 `replyFormat` 判定：对话框展示文档标题与展开按钮，点击弹出独立滚动阅读层并暂停逐字与自动语音；
  - 区分「全部展开本棒已有内容」与「跳过已读」，快进遇未读句、点名或玩家选择立即停下。

---

## 五、分阶段开发与验收焦点

1. **阶段 1（单人现场双布局，不依赖后端群聊）**：抽离精简播放控制器，完成 `BustPortrait` 剧场半身取景、`split ↔ avg` 无损切换、底部对话框、Backlog、纯享 CG 与 DL-189 阅读层；在 `1440×840`、`1280×800`、`720×540` 与减少动效下完成布局与焦点环验收（不能仅依赖 `npm run check` 静态检查）。
2. **阶段 2（多角色舞台、语音与点名联调）**：接入按 `speakerRoleId` 隔离的 `stageFrameTargets`、房间语音接口、席签与 `button[data-no-advance]` 点名热区；重点核查「打字半句切布局」「四人同名差分 + 半句换装 + 200 ms 超时」「A 播尾音时 B 接话」「纯享 CG 点击恢复」。

## 六、单人现场实施记录

演出设置保存本机布局偏好。书页和剧场使用同一个现场窗口、事件流、语音播放器和草稿输入区。剧场按已到达的稳定句段逐字显示，点击可显全当前句，减少动效时整句显示。历史位置按窗口内的展示行定位，文档和文件交付沿用对应消息行。

Electron 专项使用本地 HTTP 与 SSE 夹具，覆盖三档窗口、草稿保留、末句逐字期间往返切换、连接保持和显全后恢复输入。当前证据为实施方自验。

## 七、多人房间演出实施记录

从对话页的「群聊房间」可创建或重开房间。书页和剧场共用房间 SSE、席位、段落阅读位置、草稿和播放器。四人以上或可用宽度不超过 720 像素时展示当前演员及最近互动者，其余成员可通过席签点名。房间语音按发言、修订和段号取回发言人的配置，下一段开始实际播放时才释放上段播放器。

Electron 专项从界面建房并发送消息，在第一位演员发言期间生成背景图，进入纯享模式，首次点击回到原句。随后在回看和布局切换之间点名第二位演员，核对了真实房间库只增加一棒及自动额度。四名角色各自使用名为「微笑」的素材。第一位演员在同一棒的第二句换装，专项将雨衣「微笑」差分延迟 850 ms。断言正文揭示时已使用雨衣主页图，迟到的差分不会在本句补切。房间用例还记录 Chromium 的实际 `playing` 和 `pause` 事件，断言后一句开始播放后才停止上一句，并通过两个本地音色回包标记核对发言人。后台流程与全量门禁见[群聊专项](../05-model-settings-and-dialogue/group-chat-director-development-plan.md#六实施与离线验收)。

## 八、剧场构图修复

2026-12-11 对照 AnimaVN 实机画面调整剧场。两种现场共用全幅背景上的底部字幕、说话人名和推进指示，旁白省略名牌。整句在打字前占好位置，输入按需展开，草稿跨布局保留。人物按舞台高度取景，衣摆可延伸到字幕后方。多人房间把席签置于顶部，回看与设置位于右上，重演、撤回与过场图从本句操作进入。

离线 Electron 专项分别保存 `test-results/avg-solo-1440.png` 和 `test-results/avg-room-720.png`，核对单人逐字基线、输入与切换，以及四人点名、换装、过场图和语音衔接。

本次离线自验中，快速门禁 7/7、后端验收 1,098/1,098、渲染器测试 367/367 通过。完整门禁一次运行通过 10/11 项，其中 Electron 通过 34/35 个用例。角色配置页取消删除后的焦点恢复用例超时，单独复测通过。完整运行和复测日志分别为 `test-results/avg-repair-gate.log` 和 `test-results/avg-repair-focus-rerun.log`。
