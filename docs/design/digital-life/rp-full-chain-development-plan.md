# Nowadays RP 全链路优化详细开发方案

> 文档路径 `docs/design/digital-life/rp-full-chain-development-plan.md`  
> 文档类型　详细开发方案、分批实施清单与验收依据  
> 基线日期　2026-12-16  
> 代码基线　`dev-front`，提交 `8fbe9841e80d`  
> 运行环境　Node.js 24.22.2、TypeScript、SQLite、Electron  
> 当前版本　角色业务库 V60、角色执行库 V2、群聊房间库 V2  
> 产品决策　DL-269～DL-271 已登记于产品决策与变更记录  
> 实施状态　方案待实施，尚未完成代码改造、回归测试及真实模型验收

---

## 1. 开发目标与实施原则

### 1.1 最终目标

让 Nowadays 的角色在长期相处过程中，持续表现出稳定身份、自然文风、可信记忆、独立意愿、合理认知边界，以及低延迟、连续、可恢复的多模态演出。

本专项同时覆盖四条业务链。

| 业务域 | 核心目标 | 重点解决的问题 |
|---|---|---|
| 日常多渠道对话 | 角色始终按照当前身份自然表达 | 文笔受协议压制、上下文冗余、快速追问丢失状态、阶段误判 |
| 多模态演出 | 正文、立绘、语音、背景与过场图连续协作 | 首句等待、异步错位、语音串段、绘图阻塞、重连重复演出 |
| 对话外日常活动 | 角色具有持续的个人生活与兴趣 | 自主活动脱节、机械提醒、记忆污染、反思与日记相互阻塞 |
| 群聊系统 | 多角色拥有独立认知和自然互动节奏 | 全员围绕玩家、未见证信息泄漏、经历回流断点、阶段边界混乱 |

所有新增能力均应允许普通文本卡、简略卡、无辅助模型、无语音、无生图配置的角色直接使用。

### 1.2 产品形态边界

桌面直接对话保持现有两个界面。

| 界面 | 渠道 | 模式 | 数据关系 |
|---|---|---|---|
| 主对话页 | `scene` | `chat` / `story` | 同一角色主窗口 |
| 手机弹窗 | `phone` | 固定 `chat` | 与主窗口共享上下文及长期记忆 |

故事模式和聊天模式属于主对话页内部切换。

书页对白与传统 AVG 剧场属于演出布局选择，与故事模式、聊天模式相互独立。

群聊沿用现有独立房间入口、公共时间线、房间账本与席位状态。

### 1.3 关联产品决策

| 决策 | 本专项约束 |
|---|---|
| DL-04 | 每个角色与用户共用唯一直接对话窗口 |
| DL-71 | 停用资源阻止新任务，既有任务链沿用原授权至结束 |
| DL-78～82 | 中断保留有效部分、连续消息按渠道分轮、输入等待、停止输入 1 秒退出、实际发送才打断 |
| DL-138、141～143 | 自然句段、点击推进、语音与过场图 |
| DL-148、149 | 角色停止与删除边界、当前语音配置 |
| DL-204、206 | 整轮撤回与重生成、差分与句段同帧切换 |
| DL-224～227 | 自主唤醒、晚间回顾、日记、预设与世界书 |
| DL-229～231 | 过场图规划、剧情造型与行为投影 |
| DL-233～242 | 手机表达、阶段整卡、独立复核、每日选衣、上下文缓存与地点切换 |
| DL-243～245 | 导入导出、独立材料、世界书与对话预设入口 |
| DL-246～248 | 群聊导演、记忆回流、双布局演出、立绘与情绪联动 |
| DL-256～262 | 任务执行器、后台工程、依赖方向与近期经历 |
| DL-264、265 | 主动来信、群聊导演模型选择 |
| DL-269～271 | 本专项新增的三项确认决策 |

### 1.4 新增已确认决策

#### DL-269 群聊证据与主线阶段

```ts
export type StageEvidencePolicy =
  | "isolated"
  | "allow_main_review"
  | "allow_main_auto_apply";
```

- `isolated` 为默认值。封存的群聊经历按见证关系回流记忆，房间阶段独立演进。
- `allow_main_review` 允许产生主线阶段建议，交由用户确认，或在直聊再次出现相关证据时独立复核。
- `allow_main_auto_apply` 允许受理符合条件的群聊证据，经主线独立复核后自动推进。
- 所有档位均禁止直接复制房间席位的 `stageId` 覆盖角色个人阶段。
- 记忆可见范围、信息披露权限和阶段推进权限分别判定。
- 用户降低权限后，尚未提交的高权限候选必须重新校验。

#### DL-270 中断回复的事实边界

以宿主已经持久发布的稳定正文单元 `Published` 作为角色确实说过什么的事实边界。

客户端 `PresentationAck` 用于恢复阅读进度、优化投递、防止重复演出，不决定角色是否说过某句话。

未发布的模型草稿在中断时作废。

已发布但未完成的回复保留 `interrupted` 状态，只允许提取语义闭合的言语行为和已明确发生的可见动作。禁止据此推断未完成行动、任务成功或阶段变化。

#### DL-271 后天相处偏好管理

用户能够查看、锁定和删除角色通过共同经历形成的 `LearnedPreferences`。

删除时建立抑制记录，阻止后台反思使用相同经历反复生成已删除偏好。

作者角色卡核心设定 L4 始终保持只读。自动反思、记忆整理、自主活动和辅助模型均不得修改作者设定。

### 1.5 方案与现有实现的关系

本专项沿用现有角色执行循环、角色分库、场景提取队列、阶段独立复核、记忆整理、群聊调度与桌面演出基础设施。

`docs/design/digital-life/roleplay-runtime-plan.md` 作为已有专项依据。涉及当前行为、函数签名、迁移版本及恢复路径时，以本次核对的实际代码为准。

本文中的新增接口、表名、版本安排、阈值及实验参数属于实施规格或建议初值。除已确认产品决策外，可在开发过程中依据测试结果继续讨论调整。

---

## 2. 源码定位与开发总则

### 2.1 路径约定

本文使用以下路径前缀。后文标注的文件均可按此前缀直接定位。

| 前缀 | 实际目录 |
|---|---|
| `B/` | `apps/backend/src/` |
| `C/` | `apps/backend/src/application/conversation/` |
| `R/` | `apps/backend/src/application/conversation/roleplay/` |
| `M/` | `apps/backend/src/application/memory/` |
| `V/` | `apps/backend/src/application/media/` |
| `D/` | `apps/backend/src/domain/` |
| `S/` | `apps/backend/src/storage/` |
| `SC/` | `apps/backend/src/storage/conversation/` |
| `SM/` | `apps/backend/src/storage/memory/` |
| `F/` | `apps/desktop/renderer/src/` |
| `FC/` | `apps/desktop/renderer/src/conversation/` |
| `UT/` | `apps/backend/tests/unit/` |
| `IT/` | `apps/backend/tests/integration/` |
| `FT/` | `apps/desktop/renderer/tests/` |

行号均对应本文代码基线。后续批次合入后，通过函数名与类型名重新定位，禁止依赖固定行号自动修改代码。

### 2.2 当前关键源码基线

| 文件 | 行号 | 当前职责 |
|---|---:|---|
| `S/core/schema-business-base.ts` | 25～35 | 业务库版本 V60、必需表清单 |
| `S/core/schema-business-migrations-v2.ts` | 224～258、1038～1045、1149～1150 | V60 场景提取任务、新建库与增量迁移 |
| `S/core/schema-business-verify.ts` | 3～12、382～390 | 表字段与索引校验 |
| `S/core/schema-verify.ts` | 10 | 执行库版本 V2 |
| `SC/checkpoint-store.ts` | 49～88 | 独立执行检查点 |
| `SC/room-store.ts` | 6～11、49～83 | 独立群房库 V2 与投递表 |
| `C/conversation-execution-runner.ts` | 117～1428 | 单轮执行主流程 |
| `C/conversation-prompt-builder.ts` | 66～109、271～273 | 自动召回与系统提示构造 |
| `C/conversation-service.ts` | 535～553、650～717 | 场景提取装配与消息受理 |
| `C/conversation-stream-hub.ts` | 14～123 | 直聊 SSE 订阅、补读、心跳 |
| `D/inline-think-tags.ts` | 65～184 | 流式思考标签与临时场记过滤 |
| `R/scene-output.ts` | 20～69 | 待提取场景视图与提取路径选择 |
| `C/deferred-scene-extraction.ts` | 29～110、129～234 | 异步提取任务、材料校验、账本补写 |
| `M/memory-query-service.ts` | 301～517、860～956 | 混合召回、向量补算、日记写入 |
| `M/memory-service.ts` | 222～251、513～603 | 整理触发、批处理与窗口进度 |
| `SM/memory-evidence-store.ts` | 410～447 | 待整理消息统计 |
| `C/daily-outfit-coordinator.ts` | 38～248 | 每日选衣、并发、取消与条件提交 |
| `C/room-handlers.ts` | 46～197 | 房间依赖装配、导演、角色执行、经历投递 |
| `C/room-actor.ts` | 122～185、192～453 | 席位复核、提示构造、执行与结果保存 |
| `C/room-ledger.ts` | 28～61、75～136 | 公私场景合并与公共账本投影 |
| `C/group-rooms.ts` | 270～308、401～447、551～789 | 封存投递、玩家消息、演出确认、轮次调度 |
| `FC/use-segment-voice.ts` | 42～55、62～259 | 句段语音预取、缓存、播放与释放 |
| `F/pages/Conversation.tsx` | 59～66、445～458、541～559、842～871 | 主对话页、预取、演出与点击推进 |
| `FC/RoomPage.tsx` | 301～317、336～345、416～448 | 群聊当前棒、暂停条件与语音演出 |
| `FC/session-snapshot.ts` | 45～193、196～261 | 会话投影与快照恢复 |

### 2.3 七条工程不变量

以下七项作为所有批次的 P0 检查表。任何一项失败均阻止对应改动进入默认路径。

#### P0-1 正文与内部协议隔离

- [ ] 思考内容、临时场记、结构化补丁、私密潜台词不得进入用户正文。
- [ ] 内部协议不得污染历史回喂、语音、过场图、检索索引与客户端日志。
- [ ] 任意分片方式下，净正文结果和有效演出指令保持一致。
- [ ] 协议损坏时优先保护信息边界，禁止将未知内部内容重新解释为正文。

#### P0-2 发布事实单调成立

- [ ] `Published` 只增不减，同一输出代际内不可改写已发布前缀。
- [ ] 中断、失败、重启与重新生成均按照 DL-270 结算。
- [ ] 客户端未确认展示不会使已经发布的角色原话消失。
- [ ] 未发布草稿不得进入记忆、场景、阶段、日记与主动分享。

#### P0-3 认知与披露隔离

- [ ] 群聊按实际 `witnesses` 过滤原文、摘要、记忆、工具结果与复核证据。
- [ ] 知道某件事不会自动获得公开这件事的权限。
- [ ] 直聊私密信息、他人席位潜台词、未见证房间内容不得旁路泄漏。
- [ ] 导演、绘图规划器和辅助模型只能取得完成当前任务所需的最小材料。

#### P0-4 身份与阶段权威

- [ ] L4 作者设定只读，未激活阶段正文零泄漏。
- [ ] 阶段切换执行独立判定、证据核验、锁定检查与版本检查。
- [ ] 群聊阶段不得覆盖主线阶段。
- [ ] 用户手动修订、锁定及删除优先于迟到的后台结果。

#### P0-5 幂等与恢复一致性

- [ ] 一次业务提交、一次外部副作用、一次有效计量均有稳定操作标识。
- [ ] 角色业务库、执行库、群房库之间通过持久记录和重放完成对账。
- [ ] 重复回调、重复投递、断线重连与进程重启不得产生重复事实。
- [ ] 未知外部工具结果不得自动重派。

#### P0-6 前台优先与有界资源

- [ ] 真实用户消息优先于尚未领取的自主候选、选衣、群聊自动候选与非必要后台任务。
- [ ] 同一角色保留唯一受控执行槽。
- [ ] 所有等待均有取消、超时、资源释放与迟到结果处理。
- [ ] 辅助模型、语音、生图、长期记忆服务不可用时，基础对话仍可工作。

#### P0-7 架构与兼容性

- [ ] 遵守 DL-261 与后端依赖规范，值依赖图和合并类型图均无循环。
- [ ] 禁止模块级可变业务单例，运行时服务由组合根显式注入。
- [ ] 迁移只追加新版本，保留旧角色、旧房间、旧检查点与旧消息读取能力。
- [ ] 不新增第三个直接对话页面，不要求普通角色完成额外配置。

### 2.4 依赖方向

以 `UT/architecture-boundaries.test.ts:25～50、140～172、212～219` 为强制约束。

| 层 | 允许承担的职责 |
|---|---|
| `domain` | 纯类型、状态机、规则、解析、评分、归一化与证据校验 |
| `storage` | SQL、迁移、事务、版本比较、持久化与查询 |
| `application` | 业务编排、任务调度、生命周期、权限与端口组合 |
| `model` / `infra` | 模型协议和基础设施适配 |
| `bootstrap` | 实例创建、依赖装配、跨服务回调 |
| `http` | 请求校验、协议转换、响应与错误映射 |
| `renderer` | 投影、交互、播放、客户端阅读进度 |

执行图、回合引擎通过窄接口取得所需能力。

禁止为了调用新服务，让执行图反向依赖 `storage`、`turn-host` 或具体业务实现。新增公共类型优先放在满足依赖规则的领域模块。

### 2.5 迭代派发与独立验收

每个工作包采用以下闭环。

1. Antigravity 按本文批次指定范围、依赖、禁止扩展项与验收要求。
2. Codex 核对当前工作区及相关函数，保留其他并行工作的修改。
3. 先补可稳定复现问题的测试，再实施最小闭环。
4. Codex 完成本地定向自验，提交改动文件、验证命令、结果、风险与未覆盖项。
5. 宿主机执行对应的 `verify.mjs`、真实进程恢复测试与必要的桌面检查。
6. Antigravity 独立审查代码、用户体验、异常路径及测试有效性。
7. 不通过时在原工作包内补修并复验，保留首次失败证据。
8. 独立复核通过后更新状态与同一专项验收记录，再进入依赖批次。

建议每个工作包的验收记录包含以下字段。

```ts
interface DeliveryRecord {
  batchId: string;
  baseCommit: string;
  changedFiles: string[];
  migrations: string[];
  reproducedFailures: string[];
  verificationCommands: string[];
  verificationResults: string[];
  uncoveredRisks: string[];
  independentReview: "pending" | "passed" | "rework";
}
```

---

## 3. 开发路线与依赖顺序

| 阶段 | 工作包 | 主要交付物 | 前置条件 |
|---|---|---|---|
| Phase 0 | 0.1～0.3 | 决策登记、基准样本、观测与恢复测试基线 | 当前源码 |
| Phase 1A | 1A.1～1A.4 | 解析、SSE、取消、选衣调度 | Phase 0 |
| Phase 1B | 1B.1～1B.4 | 群聊记忆、跨日场景、缓存前缀、语音缓存 | Phase 0 |
| Phase 2 | 2.1～2.5 | 发布事实、草稿、游标、投递确认、日记恢复 | Phase 1 |
| Phase 3 | 3.1～3.5 | 增量分段、演出时钟、首句并发、群聊流式、投影缓存 | Phase 2 |
| Phase 4 | 4.1～4.4 | 经历引用、记忆消歧、披露权限、字段级场景补写 | Phase 2 |
| Phase 5 | 5.1～5.3 | 轻量输出、提示预算、统一阶段证据与 DL-269 | Phase 3、4 |
| Phase 6 | 6.1～6.7 | 关注线、偏好、故事进度、世界书、自主活动、群聊导演 | Phase 4、5 |
| Phase 7 | 7.1～7.3 | 盲评门禁、真实模型分档、可选高级实验 | Phase 1～6 |

Phase 1A 与 Phase 1B 可以交叉派发。

Phase 3 与 Phase 4 可以分别推进，涉及共享消息模型、数据库版本与恢复逻辑时必须先冻结接口。

Phase 7 的评测工具和基准数据从 Phase 0 开始建设，最终实验结论在 Phase 7 收口。

---

# 4. Phase 0　决策登记、基线与观测

## 4.1 工作包 0.1　正式文档与决策登记

### 修改范围

- `docs/README.md`
- `docs/STATUS.md`
- `docs/digital-life-direction-decisions.md`
- `docs/archive/07-documentation/decision-history.md`
- `docs/design/digital-life/rp-full-chain-development-plan.md`

当前决策文件在 `docs/digital-life-direction-decisions.md:1946～1953` 截止于 DL-268。

按本文第 1.4 节登记 DL-269～271，补充对 DL-78、DL-204、DL-236、DL-246 的关联说明。

既有决策如需改变原有含义，必须单独标记修订内容，禁止将尚未确认的工程参数写成产品硬规则。

在 `docs/README.md` 现有数字生命设计索引中加入指向本文的相对 Markdown 链接，链接目标为 `./design/digital-life/rp-full-chain-development-plan.md`。

保持状态看板只记录当前实施进展。后续测试与补修证据归入同一专项记录。

### 验收

```powershell
node scripts/check-docs.mjs
node scripts/verify.mjs fast
```

当前基线文档巡检结果为 0 错误、0 警告。本文落盘和索引更新后必须重新执行巡检。

## 4.2 工作包 0.2　建立事实与性能基线

新增或扩展离线评测入口，复用现有评测基础设施与 `docs/archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md`。

记录以下时间点。

```ts
interface RpTurnTiming {
  acceptedAt: number;
  executionStartedAt?: number;
  stageReadyAt?: number;
  recallReadyAt?: number;
  toolsReadyAt?: number;
  attachmentsReadyAt?: number;
  modelRequestedAt?: number;
  firstModelDeltaAt?: number;
  firstPublishedAt?: number;
  firstPresentedAt?: number;
  firstAudioStartedAt?: number;
  settledAt?: number;
}
```

另记录以下统计量。

- 实际协议输入、输出、缓存命中与可缓存 token。
- 主模型、辅助模型、Embedding、语音、生图分别产生的调用与成本。
- 每轮 SQLite 写事务数、事件行数、草稿写入次数与新增字节。
- 主动中断至停止派发耗时、后台任务取消耗时。
- SSE 活跃连接数、空读次数、背压次数与重连次数。
- 前端每次投影耗时、历史行重建数、未使用 Blob 数。
- 场景提取积压量、最老任务年龄、失效原因与冲突次数。

时间计量区分单调时钟、UTC 持久时间和剧情时钟。

默认诊断不保存原文、提示词、向量、密钥、内部思考或完整工具参数。

## 4.3 工作包 0.3　建立固定回归样本

冻结以下测试材料。

- 普通文本卡、简略卡、强风格卡、分支阶段卡。
- 手机与现场交替、故事续写、附件输入、用户改口和否定。
- 未闭合场记、跨分片协议、混合引号、长段落、Markdown 和代码。
- 群聊中途加入、离场重返、定向回复、点名插队、公开与私密信息。
- 新消息中断、断网、进程强杀、撤回、重生成、重复投递。
- 无辅助模型、无 Embedding、无语音、无生图的兼容配置。

离线测试使用脚本模型、可控时钟、延迟闸门和临时数据库。

禁止依靠真实秒数休眠验证确定性竞争条件。

---

# 5. Phase 1A　直聊四项 P0 修复

## 5.1 工作包 1A.1　修复临时场记解析越界与跨分片泄漏

### 现存问题

`D/inline-think-tags.ts:65～88` 当前入口为：

```ts
constructor(options: InlineThinkTagOptions = {})
push(chunk: string): InlineThinkChunk
flush(): InlineThinkChunk
```

`D/inline-think-tags.ts:90～184` 使用 `drain(final: boolean)` 处理内部标签。

存在三个相关缺陷。

1. `116～139` 在长度校验前处理闭合及嵌套标签，超长但同分片闭合的块可能绕过检查。
2. `139～146` 使用 `!isRecord` 排除了 `nd-continuity` 的超长检查。
3. `147～153` 仅控制保留尾部长度，无法限制整个未闭合场记的持续吞噬范围。

`C/agent-graph.ts:359～406` 仅消费 `push().text` 与 `flush().text`，未将临时场记截断作为独立失败信号。

`C/conversation-execution-runner.ts:949～953` 最终可能只表现为 `EMPTY_RESPONSE`。

现有 `R/context/evidence.ts:131～144` 对场记的提示要求仅为 80 字，运行时应有独立且严格的协议上限。

### 改动文件

- `D/inline-think-tags.ts`
- `C/agent-graph.ts`
- `C/conversation-execution-runner.ts`
- `R/context/evidence.ts`
- `UT/dialogue-exchanges.test.ts`
- `UT/dialogue-phase1-refactor.test.ts`
- `IT/agent-graph-inline-performance.test.ts`

必要时新增 `UT/inline-think-tags.test.ts`，集中放置分片性质测试。

### 目标接口

```ts
type InlineProtocolFault =
  | "CONTINUITY_BLOCK_TOO_LONG"
  | "CONTINUITY_BLOCK_UNCLOSED"
  | "CONTINUITY_NESTING_EXCEEDED";

interface InlineThinkTagOptions {
  enabled?: boolean;
  maxBlockLength?: number;
  continuity?: boolean;
  maxContinuityLength?: number;
  maxContinuityDepth?: number;
}

interface InlineThinkChunk {
  text: string;
  strippedCount: number;
  truncatedCount: number;
  fault?: InlineProtocolFault;
}
```

建议初值：

- 普通思考块保留当前 `65_536` 上限及兼容行为。
- `maxContinuityLength` 初值 256 个 Unicode 码点。
- `maxContinuityDepth` 初值 4。
- 开闭标签前缀使用有界缓冲，仅保留可能跨分片完成的部分。

### 状态机

| 状态 | 输入 | 行为 |
|---|---|---|
| `visible` | 普通正文 | 输出净正文 |
| `visible` | 场记起始标签 | 转入 `continuity` |
| `continuity` | 普通内容 | 累计长度并丢弃 |
| `continuity` | 嵌套起始标签 | 增加深度并校验 |
| `continuity` | 有效最外层闭合 | 返回 `visible` |
| `continuity` | 长度或深度越界 | 转入 `quarantined` 并返回错误 |
| `continuity` | 流结束未闭合 | 返回未闭合错误 |
| `quarantined` | 后续任意内容 | 不再送入下游正文及指令解析器 |

必须逐段计算实际消费长度，包含同一分片内闭合的情况。嵌套时不得重置总长度。

禁止简单删除 `!isRecord` 后沿用普通思考块超限恢复逻辑。内部场记内容可能在下一个分片中继续出现，并携带场景、语音或演出指令。

### 执行图处理

保持以下顺序。

```text
模型输出
  → 思考与临时场记过滤
  → 场景协议过滤
  → 自定义捕获协议过滤
  → 演出指令过滤
  → 净正文交付
```

在 `C/agent-graph.ts:374～446` 同时检查每次 `push` 和 `flush` 的错误。

将相同规则应用于 `C/agent-graph.ts:1264～1296、1340～1374` 的续轮材料清洗，包括 Gemini、Anthropic、OpenAI Responses。

异常处理规则：

- 已有安全正文时保留可确认部分，按中断或协议失败结算。
- 无有效正文且未产生外部副作用时，允许使用现有重试预算进行一次不要求临时场记的补答。
- 工具已经派发、结果未知、出现有效附件交付或存在已发布正文时，不自动重放整个执行。
- 禁止将错误内容写入原始响应日志或另一个模型请求。
- 重试、失败、取消均需完成实际调用计量。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `continuity_unclosed_is_bounded` | 超长未闭合场记返回明确错误，缓冲有界 |
| `continuity_closed_in_same_chunk_checks_length` | 同分片闭合无法绕过上限 |
| `continuity_overflow_never_leaks_next_chunk` | 超限后的秘密文字和演出标签不可见 |
| `continuity_nested_depth_is_bounded` | 嵌套超过上限后进入隔离状态 |
| `continuity_all_split_points_are_equivalent` | 每个切点及逐字符分片的净正文和错误一致 |
| `continuity_disabled_thinking_still_strips_record` | 禁用普通思考剥离不会关闭场记保护 |
| `continuation_protocols_remove_private_records` | 各模型续轮材料不含内部场记 |
| `continuity_failure_does_not_replay_tools` | 已派发工具不被重复调用 |

增加 CRLF、代理对、空白闭标签、嵌套、超长单分片以及未闭合标签紧邻场景协议样本。

### 验收命令

```powershell
node scripts/verify.mjs fast -- dialogue-exchanges dialogue-phase1-refactor inline-think-tags agent-graph-inline-performance
node scripts/verify.mjs fast -- architecture-boundaries
```

通过条件为任何分片方式均无内部内容泄漏，损坏协议具备可诊断错误，正常长回复无额外截断。

---

## 5.2 工作包 1A.2　直聊 SSE 事务后唤醒

### 现存问题

`C/conversation-stream-hub.ts:26～123` 当前入口为：

```ts
async streamEvents(input: StreamEventsInput): Promise<void>
```

`95～117` 每次读取最多 200 条事件。读取为空时，执行 100ms 定时等待后再次查询 SQLite。

当前群聊已在 `C/group-rooms.ts:53` 使用实例级 `EventEmitter`。

直聊存在不必要的空读和额外推送等待。

`SC/stream-event.ts:5～41` 是统一插入入口。

```ts
appendStreamEvent(
  db: Database.Database,
  roleId: string,
  input: {
    windowId: string | null;
    executionId: string;
    type: ConversationStreamType;
    payload: Record<string, unknown>;
    now: string;
  },
): ConversationStreamEvent
```

该入口可能位于外层事务内。插入结束时立即广播会使订阅者观察到尚未完成的业务提交。

### 改动文件

- `C/conversation-stream-hub.ts`
- `C/conversation-internal-types.ts`
- `C/conversation-service.ts`
- `SC/stream-event.ts`
- `SC/stream-replay.ts`
- `S/core/role-storage.ts`
- `B/application/role/role-access.ts`
- `B/bootstrap/app.ts`
- `UT/conversation-stream-hub.test.ts`

新增候选模块：

- `SC/stream-notification.ts`
- `C/conversation-stream-wake.ts`
- `IT/conversation-stream-commit.test.ts`

### 目标接口

```ts
interface StreamWakeKey {
  roleId: string;
  windowId: string;
}

interface StreamWakePort {
  generation(key: StreamWakeKey): number;

  wait(
    key: StreamWakeKey,
    observedGeneration: number,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<"changed" | "timeout">;

  notify(key: StreamWakeKey): void;
  closeRole(roleId: string): void;
  close(): void;
}
```

实现实例由组合根创建并注入。

存储层只依赖窄通知接口。应用层负责维护等待者、代际、订阅清理和关闭。

### 提交与通知

1. `appendStreamEvent` 成功插入后登记待唤醒窗口。
2. 事务外写入在成功返回后通知。
3. 事务内写入通过连接级提交后通知机制合并同批窗口。
4. 现有同步 SQLite 事务可采用连接级回调加微任务延迟，在真正唤醒前检查连接状态及已提交的事件高水位。
5. 回滚事务不得发布事件内容。允许无害的冗余唤醒，禁止把未提交数据直接送给客户端。
6. 事件通知只传递角色、窗口和变化提示，SSE 正文始终从已提交事件表读取。

连接级通知上下文跟随 `RoleStorage` 生命周期，避免模块级全局 Map。

必须覆盖 `ConversationStore`、`SceneImageStore`、阶段复核、场景补写及工具回执等所有直接事件写入方。

### 防止丢失唤醒

每轮读取遵循以下顺序。

```ts
const generation = wake.generation(key);
const events = replay.listStreamEventsAfter(windowId, cursor, 200);

if (!events.length) {
  await wake.wait(key, generation, signal, remainingHeartbeatMs);
}
```

`wait` 内部在注册等待者时再次校验代际。发生变化时立即返回。

保留 15 秒心跳和心跳时的低频补读，用于处理异常漏通知及独立连接写入。

保留以下既有行为：

- 每批最多 200 条。
- `response.write()` 返回 `false` 时，该帧已经被接收，游标应先推进，再等待 `drain`。
- 批量输出期间让出事件循环。
- 请求关闭、角色停止、服务退出时释放等待者、计时器和数据库租约。
- `windowId === null` 的内部执行事件不广播到主窗口。

### 索引裁决

当前 `S/core/schema-business-base.ts:500～518` 已有按窗口与事件 ID、按执行与事件 ID 的索引。

`SC/stream-replay.ts:31～44、69～83` 分别使用窗口范围与精确事件 ID 校验。

本批不追加 `(role_id, event_type)` 索引，也不删除事件。后续索引新增必须提供实际查询和 `EXPLAIN QUERY PLAN` 证据。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `stream_idle_does_not_poll_every_100ms` | 空闲连接不持续产生高频 SQLite 查询 |
| `stream_wakes_after_committed_transaction` | 外层事务提交后立即补读 |
| `stream_rollback_never_delivers_event` | 回滚事件未被客户端读取 |
| `stream_append_between_read_and_wait_is_not_lost` | 空读与注册等待之间写入不会漏帧 |
| `stream_backpressure_advances_cursor_once` | `write(false)` 后恢复不重发 |
| `stream_slow_subscriber_does_not_block_other_windows` | 慢订阅者不阻塞其他窗口 |
| `stream_close_releases_waiters_and_lease` | 关闭后等待者、租约与定时器归零 |
| `stream_heartbeat_recovers_missing_notification` | 漏唤醒存在低频恢复通道 |

### 验收命令

```powershell
node scripts/verify.mjs fast -- conversation-stream-hub conversation-stream-commit sse-stream
node scripts/verify.mjs fast -- architecture-boundaries
```

本批不修改 SSE 游标协议，不改变现有 `message_delta` 持久化语义。

---

## 5.3 工作包 1A.3　自动召回完整取消传播

### 现存问题

`C/conversation-execution-runner.ts:419～431、618` 存在两处自动召回调用。

`C/room-actor.ts:245` 群聊同样调用自动召回。

`C/conversation-prompt-builder.ts:66～109` 当前签名为：

```ts
async autoRecall(
  roleId: string,
  executionId: string,
  pendingMessages: readonly ClaimedMessage[],
  recent: readonly ConversationMessageView[],
  extraQuery = "",
  storyClock = false,
): Promise<{ briefs: RecallBrief[]; warning: string | null }>
```

`M/memory-query-service.ts:77～80` 的 `SearchContext` 没有取消信号。

`301～338` 查询向量时未透传取消；`409～416` 在线补算显式传递 `undefined`。

底层 `1614～1664` 的 `embedWithTimeout` 已支持外部 `AbortSignal`，具备复用条件。

### 改动文件

- `C/conversation-execution-runner.ts`
- `C/conversation-prompt-builder.ts`
- `C/room-actor.ts`
- `M/memory-query-service.ts`
- `IT/memory-hybrid-search.test.ts`
- `IT/conversation-loop.test.ts`
- `IT/group-rooms.test.ts`

新增 `IT/recall-cancellation.test.ts`。

### 目标接口

```ts
interface SearchContext {
  mode: "auto" | "agent" | "manual";
  executionId?: string | null;
  signal?: AbortSignal;
}

async autoRecall(
  roleId: string,
  executionId: string,
  pendingMessages: readonly ClaimedMessage[],
  recent: readonly ConversationMessageView[],
  extraQuery = "",
  storyClock = false,
  signal?: AbortSignal,
): Promise<{ briefs: RecallBrief[]; warning: string | null }>
```

保留 `searchHybrid` 原有调用方式。

```ts
async searchHybrid(
  roleId: string,
  request: MemorySearchRequest,
  context: SearchContext = { mode: "manual" },
): Promise<MemorySearchOutcome>
```

### 实施要求

1. 直聊主召回与执行步骤补召回均传递 `running.controller.signal`。
2. 群聊传递 `RoomActorInput.signal`。
3. 候选读取前、查询向量完成后、在线补算前后、召回记录落库前检查取消状态。
4. `embedWithTimeout` 与 `embedBatch` 均接收当前请求的取消信号。
5. `autoRecall` 捕获异常时先检查外部取消，取消必须继续向上抛出。
6. `searchHybrid` 的 FTS 降级只处理服务超时、不可用或向量错误。
7. 执行本身已取消时，不再产生普通召回失败警告，不再继续构造主模型请求。
8. 当前调用取消时不新建该调用尚未派发的后台补算任务。

已由其他任务独立领取的共享后台补算，沿用自身生命周期。禁止将某个前台请求的控制器绑定为整个角色的 Embedding 服务控制器。

### 边界条件

- 相同窗口的新消息必须走 `C/conversation-scheduler.ts:1089～1117` 的现有 supersede 路径。
- 用户只开始输入时不得中断运行中的回复。
- 端口不遵守取消时，调用方仍应通过既有竞速机制及时退出，禁止迟到结果写入已失效执行。
- 已成功提交的向量缓存允许保留。
- 删除、停机与维护中的资源释放和计量仍须完整。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `auto_recall_aborts_query_embedding_on_supersede` | 新消息使在途查询向量及时取消 |
| `auto_recall_aborts_online_backfill` | 补算中断后不继续下一批 |
| `aborted_recall_never_falls_back_to_fts` | 用户取消不进入普通降级路径 |
| `embedding_timeout_still_uses_fts` | 服务超时保留原有降级能力 |
| `aborted_recall_does_not_record_delivery` | 已取消召回不登记为本轮使用 |
| `room_actor_abort_cancels_recall` | 群聊被中断时取消对应召回 |
| `typing_does_not_abort_active_recall` | 输入态不触发 DL-82 中断 |
| `late_embedding_result_cannot_resume_execution` | 忽略取消的端口也无法恢复旧执行 |

### 验收命令

```powershell
node scripts/verify.mjs fast -- recall-cancellation memory-hybrid-search conversation-loop group-rooms
node scripts/verify.mjs fast -- architecture-boundaries
```

---

## 5.4 工作包 1A.4　每日选衣让路与角色执行槽解耦

### 现存问题

`C/daily-outfit-coordinator.ts:65～78` 当前提供：

```ts
isBusy(roleId: string): boolean
isPreparing(roleId: string): boolean
cancel(roleId: string): Promise<void>
```

`isPreparing` 同时包含已排队和正在执行的选衣任务。

`C/daily-outfit-coordinator.ts:107～124` 全局最多同时处理两个选衣任务。`171～181` 单次模型调用超时可达 30 秒。

`C/conversation-scheduler.ts:174～179` 在检查真实待处理消息之前直接返回。

还有一项必须同步处理的依赖。

`B/bootstrap/app.ts:537` 当前将两个条件组合在一起。

```ts
isPreparingOutfit: roleId =>
  dailyOutfit.isPreparing(roleId) || roomBusy(roleId)
```

直接移除这项判断会破坏群聊和直聊对角色执行槽的互斥。

### 改动文件

- `C/daily-outfit-coordinator.ts`
- `C/conversation-scheduler.ts`
- `C/conversation-internal-types.ts`
- `C/conversation-service.ts`
- `C/room-handlers.ts`
- `B/bootstrap/app.ts`
- `IT/daily-outfit.test.ts`
- `IT/conversation-startup.test.ts`
- `IT/group-rooms.test.ts`

### 目标接口

```ts
type OutfitPreparationState =
  | "idle"
  | "queued"
  | "running"
  | "yielding";

interface OutfitPreparationPort {
  state(roleId: string): OutfitPreparationState;
  yieldToForeground(roleId: string): void;
  isBusy(roleId: string): boolean;
  cancel(roleId: string): Promise<void>;
}
```

调度上下文拆分为：

```ts
interface ForegroundGuards {
  isRoomBusy(roleId: string): boolean;
  outfitPreparation: OutfitPreparationPort;
}
```

保留 `isPreparing` 兼容方法，待所有调用方迁移完成后删除。

### 调度顺序

1. 检查服务关闭、角色停止、删除、已有执行及群聊实际占槽。
2. 查找已持久受理的真实用户消息。
3. 存在用户消息时，取消尚未开始的选衣排队。
4. 选衣已经发起时，优先接收已就绪的正常结果。超过有界等待后请求取消，将本轮穿搭冻结为当前有效值。
5. 已取消选衣完成资源交接后立即重新调度用户消息。
6. 无真实来信时保留原有任务续行、工程回执、故事意图与自主活动优先关系。
7. 空闲后允许重新检查当天选衣需求。

建议初始前台等待预算为 200ms，通过可控时钟和基准数据调整。

该参数属于 DL-237 冷启动选衣体验的实施优化。保留正常情况下对话前完成选衣的行为，慢服务降级使用当前有效服饰。

### 防止迟到覆盖

在 `C/daily-outfit-coordinator.ts:218～248` 的 `commit` 上保留现有条件：

- `expectedVersion` 一致。
- 本地日期一致。
- 当天尚未完成有效选衣。
- 目标服饰仍存在。
- 故事时钟、特殊着装和已经演出的窗口状态受到保护。

增加选衣尝试代际。

```ts
interface OutfitAttempt {
  roleId: string;
  localDate: string;
  generation: number;
  expectedStateVersion: number;
  controller: AbortController;
}
```

已取消、已让路或代际不匹配的尝试不得再提交穿搭。

取消不得写入当天已完成标记。正常失败仍沿用当天去重与后续策略。

`hasExternalWork` 继续跟踪尚未完全退出的选衣调用，确保角色停止、删除和资源关闭不会提前结束。

### 群聊兼容

`C/room-handlers.ts:91` 的房间忙碌判断同步改造。

- 已排队选衣不能阻塞真实玩家点名。
- 已领取的直接对话与群聊执行仍严格互斥。
- 群聊未经领取的自动候选不得压过已受理的直接来信。
- 群聊自动选角不得无限抢占正在正常完成的每日选衣。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `queued_outfit_never_blocks_foreground_message` | 其他角色占满选衣并发时，本角色来信仍可调度 |
| `slow_outfit_yields_to_direct_message` | 超出预算后选衣让路 |
| `fast_outfit_preserves_cold_start_selection` | 正常快速选衣仍在对话前完成 |
| `cancelled_outfit_cannot_overwrite_manual_change` | 迟到结果不覆盖手动换装 |
| `cancelled_outfit_can_retry_same_day` | 取消不产生当天完成标记 |
| `protected_story_attire_survives_outfit_preemption` | 故事情境和特殊着装保持 |
| `outfit_preemption_keeps_room_exclusive` | 不出现群聊和直聊同时占槽 |
| `outfit_stop_waits_for_call_cleanup` | 停止确认等待实际资源释放 |

保留 `IT/daily-outfit.test.ts:60～154、195～258` 已有冷启动与取消恢复样本。

### 验收命令

```powershell
node scripts/verify.mjs fast -- daily-outfit conversation-startup group-rooms autonomy-scheduling
node scripts/verify.mjs fast -- architecture-boundaries
```

---

# 6. Phase 1B　群聊与演出四项 P0 修复

## 6.1 工作包 1B.1　修复群聊经历进入长期记忆的触发断点

### 现存问题

群聊当前已经具备封存、投递、镜像与证据登记。

`C/group-rooms.ts:270～308`：

```ts
private seal(room: RoomStore)
private deliver(room: RoomStore)
```

`C/room-handlers.ts:184～195` 的 `remember(id, room, turn)` 在角色业务库事务内写入：

- `group_turn_mirrors`
- `source_kind = 'group_turn'` 的证据记录

提交后调用 `deps.kickMemory(id)`。

`M/memory-runtime.ts:267～280` 的 `kick` 仅安排检查。

`SM/memory-evidence-store.ts:410～447`：

```ts
pendingMessageStats(roleId: string): PendingMessageStat[]
```

其 SQL 在第 431 行限制 `source_kind = 'message'`。

`M/memory-service.ts:222～251` 的阈值整理和空闲整理均依赖这个统计。

`M/memory-runtime.ts:789～805` 只有存在待处理触发器或到期重试时才执行 `runPending`。

因此，群聊证据已经落库，仍可能长期等待其他业务触发整理。

现有批处理已经支持群聊归组。`SM/memory-batch-store.ts:201～210、250～254` 通过 `roomId` 区分不同房间。

### 改动文件

- `C/room-handlers.ts`
- `C/group-rooms.ts`
- `M/memory-runtime.ts`
- `M/memory-service.ts`
- `SM/memory-evidence-store.ts`
- `SM/memory-store.ts`
- `SM/memory-batch-store.ts`
- `SM/memory-store-types.ts`
- `B/bootstrap/app.ts`
- `IT/group-rooms.test.ts`
- `IT/memory-formation.test.ts`
- `IT/memory-latest-round-scope.test.ts`

新增 `IT/group-memory-trigger.test.ts`。

### 目标设计

本批复用已存在的群聊镜像和 `evidence_processing` 作为持久待办来源，不增加数据库版本。

新增独立查询。

```ts
interface PendingRoomEvidenceStat {
  roomId: string;
  count: number;
  firstSequence: number;
  lastSequence: number;
  lastOccurredAt: string;
}

pendingRoomEvidenceStats(
  roleId: string,
): PendingRoomEvidenceStat[]
```

查询条件：

```sql
SELECT mirror.roomId AS room_id,
       COUNT(*) AS count,
       MIN(er.role_sequence) AS first_sequence,
       MAX(er.role_sequence) AS last_sequence,
       MAX(er.occurred_at) AS last_occurred_at
FROM evidence_records er
JOIN evidence_processing ep
  ON ep.evidence_id = er.evidence_id
JOIN group_turn_mirrors mirror
  ON mirror.turnId = er.source_id
WHERE er.role_id = ?
  AND er.source_kind = 'group_turn'
  AND ep.status = 'pending'
GROUP BY mirror.roomId;
```

保持 `pendingMessageStats` 原有语义。

### 触发与领取

新增独立的群聊待整理检查。

```ts
interface RoomEvidenceDrainScope {
  kind: "room";
  roomId: string;
  throughSequence: number;
}
```

扩展现有 `StartBatchInput` 与 `runBatch`，允许按房间和领取时冻结的最大证据序号限制批次。

处理步骤：

1. 房间封存，建立现有 `room_deliveries` 投递项。
2. 角色业务库同事务写入镜像和证据。
3. 事务完成后 `kickMemory`。
4. `MemoryRuntime.runOnce` 检查普通触发器、失败重试及待整理群聊证据。
5. 普通触发器存在时保留原有 `runPending` 路径。
6. 只有群聊证据时，按领取范围执行受限的群聊整理。
7. 每次完成后重新扫描余量，按预算安排下一次执行。

群聊专用批次不得消费其他窗口的 `manual`、`idle`、`task_end` 触发器，也不得绕过直聊的保留窗。

尤其注意 `SM/memory-batch-store.ts:316～325` 当前会消费角色范围内的触发器，需要对受限批次增加分支。

支持短时间合并同房间多次封存，避免每棒单独启动一次模型整理。建议合并窗口初值 15 秒，积压达到一批时可提前执行。

### 恢复与失败

- `M/memory-runtime.ts:155～202` 的启动恢复同时检查群聊待整理证据。
- 调度计时器同时考虑群聊到期时间。
- 无可用整理模型时保留待处理证据并退避。
- 失败证据遵循原有 `next_retry_at`。
- `deferred` 证据遵循现有新证据释放逻辑，不因定时器无限重领。
- 投递成功仅表示角色库已持久接收，记忆模型未完成不阻塞群聊。
- 角色停用保留待整理事实；已删除角色沿用现有释放未完成投递的约束。

`M/memory-service.ts:577～588` 的 `summarizeProcessedWindows` 继续只计算真实直聊消息。后续增加独立的 `organizedRooms` 结果，禁止伪造主窗口消息进度。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `sealed_room_turn_forms_memory_without_direct_chat` | 无直聊、无手工整理仍可形成群聊记忆 |
| `room_evidence_recovers_after_restart_before_kick` | 镜像提交后强杀，重启自动补处理 |
| `room_delivery_retry_is_idempotent` | 重复投递只有一份镜像与证据 |
| `room_evidence_only_reaches_witnesses` | 未见证角色没有对应证据 |
| `unsealed_or_regenerated_room_turn_is_not_digested` | 未封存旧棒不形成记忆 |
| `room_batch_keeps_direct_retention_window` | 直聊 60 条保留窗不被破坏 |
| `room_batch_does_not_consume_other_triggers` | 群聊整理不吞掉其他任务触发器 |
| `room_batches_keep_rooms_separate` | 两个房间的证据不会混为一次人物经历 |
| `room_memory_failure_respects_backoff` | 模型不可用不产生高频空转 |

### 验收命令

```powershell
node scripts/verify.mjs fast -- group-memory-trigger group-rooms memory-formation memory-latest-round-scope memory-delivery
node scripts/verify.mjs fast -- architecture-boundaries
```

---

## 6.2 工作包 1B.2　群聊明确跨日与换场清理

### 现存问题

直聊在 `C/conversation-execution-runner.ts:518～528` 使用 `laterScene` 清理跨场景瞬态状态。

`D/scene-ledger.ts:725～749` 已经提供：

```ts
prepareSceneForNextTurn(
  state: WindowSceneState,
  options: ScenePatchMergeOptions = {},
  laterScene = false,
): WindowSceneState
```

群聊 `C/room-actor.ts:235～240` 虽然计算 `laterScene`，但主要用于个人提示和目标证据检查。

`C/room-ledger.ts:28～61` 当前签名为：

```ts
actorScene(
  ledger: RoomLedger | undefined,
  actor: Actor | undefined,
  cast: Cast,
): WindowSceneState
```

第 60 行始终调用 `prepareSceneForNextTurn(state)`。

这会使群聊次日继续使用昨日的光照、天气、站位、动作和空间关系。

直接为每个演员重复传递 `laterScene = true` 也会产生新的错误。第一位演员已建立的新场景可能被第二位演员再次清空。

### 改动文件

- `C/dialogue-continuity.ts`
- `C/group-rooms.ts`
- `C/room-ledger.ts`
- `C/room-actor.ts`
- `C/room-handlers.ts`
- `D/room-turn.ts`
- `D/scene-ledger.ts`
- `IT/room-ledger.test.ts`
- `IT/room-director.test.ts`
- `IT/group-rooms.test.ts`

`C/room-turn.ts` 当前是类型转发文件，领域数据结构应集中修改 `D/room-turn.ts`。

### 目标数据结构

```ts
interface RoomSceneBoundary {
  sourceTurnId: string;
  sourceRevision: number;
  generation: number;
  reason: "explicit_later_scene";
}

interface RoomScenePreparation {
  ledger?: RoomLedger;
  boundary?: RoomSceneBoundary;
}
```

以可选字段扩展现有房间 JSON，旧数据默认没有跨场标记。

新增纯函数：

```ts
function preparePublicRoomScene(
  ledger: RoomLedger | undefined,
  cast: Cast,
  laterScene: boolean,
): RoomLedger | undefined;
```

个人场景入口保留兼容调用，允许额外接收已经完成的公共边界信息。

```ts
function actorScene(
  ledger: RoomLedger | undefined,
  actor: Actor | undefined,
  cast: Cast,
  options?: {
    boundary?: RoomSceneBoundary;
  },
): WindowSceneState;
```

### 实施步骤

1. 在 `C/group-rooms.ts:401～426` 的玩家消息受理事务中识别明确换日场记。
2. 复用 `C/dialogue-continuity.ts:237～247` 的 `startsLaterScene`。
3. 使用完整玩家原文识别公共时间变化。定向称呼不妨碍公共场记生效。
4. 玩家棒的 `before` 保留旧场景。
5. 将清理后的公共场景写入该棒的 `afterLedger` 和房间当前状态。
6. 后续导演、旁白和各席位直接读取新基线。
7. 清理仅随该玩家棒的首次成功受理执行一次。
8. 重复提交、选角重试、点名、重生成和任务续行不得再次清理。

个人 `laterScene` 仍用于判断本人能否引用某条玩家表态，不能替代房间公共边界。

### 字段处理

| 字段 | 换场处理 |
|---|---|
| 剧情时段、天气、即时光照 | 清空旧值 |
| 人物站位、瞬时动作、持续动作标记 | 清空 |
| 人物间即时空间关系 | 清空 |
| 地点、固定陈设 | 保留，直到有新地点证据 |
| 已携带物品、服饰 | 保留 |
| 人物档案、已知身份 | 保留 |
| 私人目标、承诺、关系记录 | 保留，必要时标记待确认 |
| 用户锁定内容 | 保留并阻止后台覆盖 |
| 场景前快照 | 保留，支持撤回与重生成 |

沿用 `C/room-ledger.ts:131～136` 的公共投影，禁止把席位私有字段序列化到公共账本。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `room_explicit_next_day_clears_transient_scene_once` | 玩家明确次日时只清理一次 |
| `room_second_actor_keeps_new_scene_from_first_actor` | 第二位演员保留第一位建立的新场景 |
| `room_director_reads_post_boundary_ledger` | 导演不再看到昨天的即时动作 |
| `room_future_appointment_is_not_time_jump` | 明天见、假设明天、明天要不要等不会跳时 |
| `room_real_midnight_does_not_advance_story` | 现实跨午夜不会自动推进剧情时钟 |
| `room_regeneration_uses_original_boundary_snapshot` | 重生成不会重复清空 |
| `room_boundary_preserves_private_goals_and_attire` | 私人目标、服饰和长期状态不丢失 |
| `room_boundary_does_not_expose_private_scene` | 公共账本无其他席位私有内容 |

### 验收命令

```powershell
node scripts/verify.mjs fast -- room-ledger room-director group-rooms scene-ledger-domain
```

---

## 6.3 工作包 1B.3　群聊稳定历史与 KV-Cache 前缀

### 现存问题

`C/room-actor.ts:192～453`：

```ts
async function runRoomActor(
  ctx: RoomActorDeps,
  input: RoomActorInput,
): Promise<RoomActorResult>
```

`300～316` 当前会根据本棒接续目标改变历史内容。

```ts
if (target && !visible.includes(target)) visible.unshift(target);

const label = own
  ? ""
  : "[" + (t === target ? "接续原话·" : "") + historyLabel(t) + "] ";
```

这会造成两类前缀变化。

- 相同历史消息在不同轮次被序列化为不同文本。
- 已经脱离正常历史窗口的目标原话被插入历史最前端。

`C/agent-context.ts:1040～1046` 已支持 `source.replyTarget` 保护目标消息。

`SC/room-store.ts:141～149` 已按照席位实际见证关系查询历史。

现有基础足以实现稳定历史与定向接续分离。

### 改动文件

- `C/room-actor.ts`
- `C/agent-context.ts`
- `R/context/group-turn.ts`
- `B/model/protocol-serializers.ts`
- `IT/room-director.test.ts`
- `IT/dialogue-context-cache.test.ts`
- `UT/agent-context.test.ts`

新增 `IT/room-prefix-cache.test.ts`。

如需补充被摘要覆盖的单条原话查询，同时修改 `SC/room-store.ts`。

### 目标接口

```ts
interface RoomReplyAnchor {
  turnId: string;
  revision: number;
  sequence: number;
  speaker: string;
  recipients: readonly string[];
  inVisibleHistory: boolean;
  quotedText?: string;
}

interface RoomHistoryProjection {
  committed: ModelMessage[];
  anchor?: RoomReplyAnchor;
  currentRequest?: ModelMessage;
}
```

新增纯投影函数：

```ts
function projectRoomHistory(
  input: RoomActorInput,
  limit: number,
): RoomHistoryProjection;
```

### 默认提示层序

| 层 | 内容 | 变化频率 |
|---|---|---|
| BP1 | 当前演员身份核心、稳定工具契约 | 角色卡或工具能力变化 |
| BP2 | 当前阶段现场文风、完整作者示例、稳定群聊表达规则 | 阶段或预设变化 |
| BP3 | 本席位已冻结的历史摘要 | 摘要周期变化 |
| BP4 | 本席实际见证的已提交历史 | 追加、截窗、撤回、摘要更新 |
| TAIL | 当前接续目标、受话人、临时场控、动态召回、世界书与当前请求 | 每棒变化 |

`C/agent-context.ts:126～148` 保留三层稳定系统块。

`B/model/protocol-serializers.ts:26～41、175～207、334～368` 继续维护历史与动态上下文之间的实际协议边界。

### 历史构造规则

- 先按 `witnessedHistory` 过滤，再做预算、摘要及接续目标解析。
- 本人历史继续使用 `assistant` 和净正文。
- 他人历史使用固定身份及受话人标签。
- 相同 `turnId + revision` 在相同演员视图中的正文标签保持不变。
- 不再添加动态 `接续原话·` 标签。
- 目标在可见历史内时，通过 `source.replyTarget` 保护，并在 TAIL 指明目标来源。
- 目标位于摘要前时，只在 TAIL 加入有界、本人见证的原话引用。
- 当前请求与历史目标重合时避免重复正文。
- 目标被撤回、删除、版本变化或未见证时取消引用。
- 当前请求标记不得改变之前已提交历史的内容。

`C/room-actor.ts:106～113` 的旧标签清洗兼容逻辑保留，支持历史模型回显。

### 缓存验收方法

直接比较每种模型协议最终序列化请求的最长公共前缀。

同时记录：

- 同一演员、不同目标。
- 同一演员、追加一棒。
- 不同演员、相同见证集合。
- 新人中途加入。
- 摘要发生更新。
- 工具集、阶段或模型发生变化。

不承诺不同演员天然共享全部历史缓存。跨演员共享前缀属于 Phase 7 独立实验。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `room_reply_target_does_not_mutate_committed_history` | 目标变化时固定历史内容完全一致 |
| `room_summarized_target_is_quoted_only_in_tail` | 旧目标不会插入历史开头 |
| `room_unwitnessed_target_is_never_projected` | 未见证原话不进入任何层 |
| `room_own_messages_remain_clean_assistant_text` | 本人历史不携带外部身份标签 |
| `room_actor_prefix_survives_appended_turn` | 追加发言保持已有可缓存前缀 |
| `room_prompt_preserves_cache_breakpoint_limit` | 协议断点不超过适配器允许范围 |
| `room_target_required_under_budget_pressure` | 预算收紧时仍保留有效接续依据 |
| `room_tail_does_not_duplicate_latest_user_turn` | 最新玩家请求不重复注入 |

更新 `IT/room-director.test.ts:306、352、600、633` 旧动态标签断言，改为检查稳定历史、明确目标和完整语义。

### 验收命令

```powershell
node scripts/verify.mjs fast -- room-prefix-cache room-director dialogue-context-cache agent-context
node scripts/verify.mjs fast -- architecture-boundaries
```

---

## 6.4 工作包 1B.4　语音情绪缓存一致性

### 现存问题

`FC/use-segment-voice.ts:62～259` 当前入口为：

```ts
function useSegmentVoice({
  roleId,
  windowId,
  onToast,
}: {
  roleId: string;
  windowId: string | null;
  onToast: (message: string) => void;
}): SegmentVoiceHandle
```

第 138 行缓存键仅包含角色、窗口、配置修订、句段 ID 和文本。

第 152 行实际语音请求还传递 `row.voiceEmotion`。

`F/pages/Conversation.tsx:445～458` 预取依赖只拼接当前及后续两条记录的行 ID。

`FC/session-events.ts:227～232` 与 `FC/session-snapshot.ts:298～309` 允许情绪标注后到。

因此，同一段台词先以默认情绪预取，后收到正确情绪时可能仍复用错误音频。

### 改动文件

- `FC/use-segment-voice.ts`
- `FC/history.ts`
- `FC/session-events.ts`
- `FC/session-snapshot.ts`
- `F/pages/Conversation.tsx`
- `FT/conversation-performance.test.ts`
- `FT/voice-engines-emotion.test.ts`

新增：

- `FC/segment-voice-key.ts`
- `FT/segment-voice-key.test.ts`

### 目标接口

```ts
interface SegmentSpeechIdentity {
  roleId: string;
  windowId: string;
  segmentId: string;
  text: string;
  emotion: string | null;
  voiceRevision: number;
}

function segmentSpeechKey(
  identity: SegmentSpeechIdentity,
): string;

function voicePrefetchSignature(
  rows: readonly PerfRow[],
  voiceRevision: number,
): string;
```

缓存键至少包含实际影响语音输出的全部输入。

统一处理 `undefined`、空白与 `null` 情绪。归一化规则必须与 `fetchSpeech` 的实际请求体一致。

### 播放与预取策略

1. 缓存表、在途 Promise 表和预取依赖使用相同身份定义。
2. 同句段情绪改变时，尚未开始的旧候选失效。
3. 当前已实际开始的语音不因情绪补标强制重播。
4. 后续手动点播使用最新有效情绪。
5. 旧请求晚到时不得替换当前范围的缓存或关闭语音能力。
6. 切换角色、窗口、配置和输出代际时释放旧候选。
7. `URL.createObjectURL` 与 `URL.revokeObjectURL` 成对管理。
8. 保留 `MAX_CACHE = 48` 和 `AUTO_DEBOUNCE_MS = 220` 作为当前基线。

`cancelPending()` 和 `stop()` 保持不同语义。

推进至动作时允许已播放语音继续，取消尚未开始的旧候选。下一句实际开始播放时切换音频。

### 必补测试

| 测试名 | 核心断言 |
|---|---|
| `voice_cache_key_includes_emotion` | 同一文本不同情绪产生不同键 |
| `voice_prefetch_refreshes_on_late_annotation` | 行 ID 相同但情绪变化仍重新预取 |
| `voice_pending_candidate_is_invalidated_by_new_emotion` | 旧候选不会迟到播放 |
| `voice_playing_audio_is_not_restarted_by_annotation` | 已播放音频不中途重播 |
| `voice_old_window_response_is_discarded` | 旧窗口响应不能污染当前播放 |
| `voice_cache_evicts_and_releases_blob_urls` | 淘汰和卸载均释放资源 |
| `voice_prefetch_deduplicates_identical_requests` | 一致请求复用单次合成 |
| `voice_action_advance_preserves_started_audio` | 点击动作不提前截断正在播放的台词 |

### 验收命令

```powershell
node scripts/verify.mjs fast -- segment-voice-key conversation-performance voice-engines-emotion
npm --prefix apps/desktop/renderer run check
npm --prefix apps/desktop/renderer test
npm --prefix apps/desktop/renderer run build
```

---

# 7. Phase 2　发布事实、流式草稿、游标与恢复

## 7.1 工作包 2.1　统一交付生命周期

### 当前源码依赖

| 位置 | 当前行为 |
|---|---|
| `SC/conversation-store.ts:2080～2178` | `appendMessageDelta` 写入增量事件并尝试生成现场稳定句段 |
| `SC/conversation-store.ts:1135～1156` | `getActiveReply` 通过 `partialText` 恢复生成中文字 |
| `SC/conversation-store.ts:2457～2464` | 已发布背景从增量事件读取 |
| `SC/conversation-store.ts:2466～2692` | `interruptExecution` 接受调用方提供的部分文字 |
| `SC/conversation-store.ts:2779～2868` | 启动恢复使用历史部分文字生成中断结果 |
| `SC/execution-recovery-store.ts:276～301` | 从最后一次 `message_interrupted` 后的 `message_delta` 拼接正文 |
| `C/conversation-recovery.ts:334、410～412` | 恢复路径调用旧 `partialText` |
| `C/conversation-scheduler.ts:1097～1108` | 新消息打断使用内存中的 `running.partialText` |
| `C/conversation-execution-runner.ts:815～820、949～954` | 手机正文先缓冲，整条就绪后才调用 `emitDelta` |
| `FC/session-events.ts:170～179` | 手机处理增量正文，现场主要等待 `message_segments` |
| `C/message-service.ts:113～151` | 快照、当前回复、句段和游标在同一读事务内返回 |

因此，移除逐 Token 增量事件前必须完成恢复读取、背景锚点、客户端协议及中断结算迁移。

### 五个交付边界

| 边界 | 定义 | 能否成为剧情事实 |
|---|---|---|
| `Generated` | 模型产生、尚未完成过滤的内容 | 否 |
| `Persisted` | 宿主已保存的净正文草稿或检查点 | 否 |
| `Published` | 宿主已事务提交的稳定正文单元 | 可证明已经说过的内容 |
| `Presented` | 某客户端已实际展示或播放 | 提升投递可靠性 |
| `Settled` | 执行成功、中断或失败后的正式结算 | 按最终状态决定可提取范围 |
| `Sealed` | 群聊棒次获得不可变封存资格 | 允许按见证关系投递长期经历 |

`Presented` 属于独立的客户端维度。执行可以在用户尚未逐句读完时完成 `Settled`。

群聊 `Sealed` 与客户端 `presented` 分开维护。

### 渠道发布单元

| 渠道 | 最小发布单元 |
|---|---|
| 现场自然演出 | 已稳定的台词或动作句段 |
| 手机 | 当前阶段沿用整条净正文气泡 |
| Markdown、代码、字面量 | 能保证格式稳定的完整单元 |
| 附件交付 | 已提交的有效附件记录 |
| 群聊 | Phase 3 起使用稳定房间句段，封存后方可长期回流 |

手机后续如开放真正的增量显示，应先定义稳定气泡前缀和对应的中断语义。

## 7.2 工作包 2.2　ExecutionDraft 与业务库 V61

### 新增模块

- `D/execution-output.ts`
- `SC/execution-output-store.ts`
- `SC/execution-draft-store.ts`
- `SC/presentation-ack-store.ts`
- `C/conversation-output-delivery.ts`

### 数据模型

```ts
interface ExecutionOutputIdentity {
  executionId: string;
  outputEpoch: number;
  messageId: string;
  channel: "scene" | "phone";
}

interface ExecutionDraft extends ExecutionOutputIdentity {
  revision: number;
  cleanText: string;
  publishedEnd: number;
  parserVersion: number;
  updatedAt: string;
}

interface PublishedUnit {
  executionId: string;
  outputEpoch: number;
  ordinal: number;
  segmentId: string | null;
  startOffset: number;
  endOffset: number;
  kind: "speech" | "narration" | "bubble" | "literal";
  publicationEventId: number;
}

interface PresentationAck {
  windowId: string;
  clientId: string;
  executionId: string;
  outputEpoch: number;
  throughOrdinal: number;
  lastAudioOrdinal?: number;
  updatedAt: string;
}
```

`outputEpoch` 标识同一执行中的一次输出代际。

重新开始输出、已发生中断后继续原执行、需要替换未发布草稿的重试必须明确处理代际。

历史已经发布的单元不得被同一代际重写。

所有 `startOffset`、`endOffset` 使用与现有 TypeScript 字符串和 `MessageSegmentDraft` 一致的 UTF-16 偏移，采用左闭右开区间。

长度预算、用户可见字符数及显示动画可以使用 Unicode 码点或字素簇。禁止混用单位。

### V61 DDL 草案

当前业务库确定为 V60。本专项第一次业务库结构变更从 V61 开始。

```sql
CREATE TABLE execution_outputs (
  execution_id TEXT NOT NULL
    REFERENCES executions(execution_id) ON DELETE CASCADE,
  output_epoch INTEGER NOT NULL CHECK(output_epoch > 0),
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK(channel IN ('scene','phone')),
  state TEXT NOT NULL CHECK(
    state IN ('open','completed','interrupted','failed','discarded')
  ),
  published_text TEXT NOT NULL DEFAULT '',
  published_end INTEGER NOT NULL DEFAULT 0 CHECK(published_end >= 0),
  published_ordinal INTEGER NOT NULL DEFAULT 0 CHECK(published_ordinal >= 0),
  parser_version INTEGER NOT NULL CHECK(parser_version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(execution_id, output_epoch)
);

CREATE UNIQUE INDEX idx_execution_output_open
ON execution_outputs(execution_id)
WHERE state = 'open';

CREATE INDEX idx_execution_output_message
ON execution_outputs(message_id, output_epoch);

CREATE INDEX idx_execution_output_window
ON execution_outputs(role_id, window_id, updated_at);
```

```sql
CREATE TABLE execution_drafts (
  execution_id TEXT NOT NULL,
  output_epoch INTEGER NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  clean_text TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(execution_id, output_epoch),
  FOREIGN KEY(execution_id, output_epoch)
    REFERENCES execution_outputs(execution_id, output_epoch)
    ON DELETE CASCADE
);

CREATE TABLE published_output_units (
  execution_id TEXT NOT NULL,
  output_epoch INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal > 0),
  segment_id TEXT,
  start_offset INTEGER NOT NULL CHECK(start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK(end_offset > start_offset),
  kind TEXT NOT NULL CHECK(
    kind IN ('speech','narration','bubble','literal')
  ),
  publication_event_id INTEGER NOT NULL CHECK(publication_event_id > 0),
  performance_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(execution_id, output_epoch, ordinal),
  FOREIGN KEY(execution_id, output_epoch)
    REFERENCES execution_outputs(execution_id, output_epoch)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_published_unit_segment
ON published_output_units(segment_id)
WHERE segment_id IS NOT NULL;
```

```sql
CREATE TABLE conversation_stream_cursors (
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  stream_epoch INTEGER NOT NULL CHECK(stream_epoch > 0),
  high_watermark INTEGER NOT NULL DEFAULT 0 CHECK(high_watermark >= 0),
  retained_after INTEGER NOT NULL DEFAULT 0 CHECK(retained_after >= 0),
  updated_at TEXT NOT NULL,
  CHECK(retained_after <= high_watermark),
  PRIMARY KEY(role_id, window_id)
);

CREATE TABLE presentation_acks (
  window_id TEXT NOT NULL REFERENCES windows(window_id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  output_epoch INTEGER NOT NULL,
  through_ordinal INTEGER NOT NULL DEFAULT 0 CHECK(through_ordinal >= 0),
  last_audio_ordinal INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(window_id, client_id, execution_id, output_epoch),
  FOREIGN KEY(execution_id, output_epoch)
    REFERENCES execution_outputs(execution_id, output_epoch)
    ON DELETE CASCADE
);
```

实施前在真实 V60 库验证所有外键目标、ID 类型及删除顺序。

`performance_json` 仅保存已经发布的句段演出锚点、地点和必要恢复信息，不保存角色完整上下文或模型内部输出。

`publication_event_id` 为发布时的逻辑事件位置，避免依赖后续可能压缩清理的事件行外键。

### 事务接口

```ts
interface ExecutionOutputStore {
  beginOutput(input: BeginOutputInput): ExecutionOutputIdentity;

  saveDraft(
    input: SaveDraftInput,
  ): "saved" | "stale";

  publish(
    input: PublishStableUnitsInput,
  ): PublishedUnit[];

  readPublished(
    executionId: string,
    outputEpoch: number,
  ): PublishedOutputView | null;

  interrupt(
    input: InterruptOutputInput,
  ): InterruptedOutputResult;

  settle(
    input: SettleOutputInput,
  ): SettledOutputResult;
}
```

### 写入规则

建议草稿节流初值为 100ms 或累计 512 个 UTF-16 单元，任一条件满足即允许写入。

- 内存持有本轮净正文和未发布尾部。
- 草稿通过单行 UPSERT 更新，使用 `revision` 拒绝迟到写。
- 稳定句段发布不等待草稿节流。
- 发布事务同时写入消息、句段、演出绑定、发布位置与 SSE 事件。
- 提交后通知 Phase 1A 的 SSE 唤醒端口。
- 执行结束后删除临时草稿，保留发布事实及终态。
- 保存检查点或切换执行节点时按需刷新草稿。
- 不允许仅凭草稿存在就将整段文字认定为已经发表。

长期回复需要记录草稿重写字节数。若固定单行反复重写仍造成明显写放大，可在后续评估稳定前缀加有限尾部存储。

### 中断事务

中断时执行：

1. 核验执行状态与 `outputEpoch`。
2. 阻止后续同代际发布。
3. 读取宿主已发布的净正文。
4. 没有发布单元时，移除空的生成占位和草稿。
5. 已发布内容存在时，保存为 `interrupted` 消息及对应稳定句段。
6. 保留已发布地点和演出锚点。
7. 作废未提交的场景补丁、阶段提名和内部记忆候选。
8. 记录中断事件并提交。
9. 提交后再触发受限事实提取。

禁止从 `running.partialText` 或尚未发布的 `clean_text` 直接覆盖中断正文。

### 中断事实提取契约

```ts
interface InterruptedObservation {
  sourceEvidenceIds: readonly string[];
  kind: "utterance" | "visible_action";
  text: string;
  status: "interrupted";
}
```

提取器没有阶段提名、目标完成、关系升级和任务成功写入能力。

例如，已经发布“我答应你，明天会来。”可以作为承诺原话；不能推断明天已经赴约。

只发布“我明天会……”时保留中断原话，不创建了承诺的事实。

## 7.3 工作包 2.3　StreamCursor 与安全重放

### 当前约束

`SC/stream-replay.ts:69～83`：

```ts
validateCursor(windowId: string, after: number): void
```

除 `after = 0` 外，必须找到属于当前角色与窗口的精确事件行。

`B/http/routes.ts:1728～1749` 将 URL 中的 `after` 与浏览器 `Last-Event-ID` 取较大值。

`D/conversation-stream.ts:1～19` 当前 `execution` 帧要求正整数 `streamEventId`。

直接清理旧事件会破坏原有游标校验，并可能造成客户端持续重连。

### 目标协议

```ts
interface StreamCursor {
  streamEpoch: number;
  eventId: number;
}

type StreamResetReason =
  | "CURSOR_EXPIRED"
  | "EPOCH_CHANGED"
  | "SNAPSHOT_REQUIRED";

interface StreamResetRequired {
  type: "reset_required";
  reason: StreamResetReason;
  streamEpoch: number;
}
```

`streamEpoch` 属于窗口事件流，`outputEpoch` 属于单次输出。禁止混用。

### 协议升级

- 新快照同时返回旧数值 `cursor` 和新 `streamCursor`。
- 新客户端通过明确版本参数启用 V2 游标协议。
- V2 SSE 的 `id` 应携带代际与事件位置，采用稳定编码。
- 服务端分别解析 URL 游标与 `Last-Event-ID`。
- 仅在代际一致、角色窗口匹配、游标合法时取较新的位置。
- 代际不同不得直接数值比较。
- 非法格式、负数、越界值、伪造的其他窗口有效游标仍返回 `SSE_CURSOR_INVALID`。
- 被清理区间中的合法旧游标需要可验证的作用域凭证，或通过版本化窗口代际声明要求重新建立快照。
- 不得放宽为任意小于高水位的数字都合法。

### `reset_required` 控制帧

```text
event: reset_required
data: {"type":"reset_required","reason":"CURSOR_EXPIRED","streamEpoch":3}

```

控制帧独立于 `execution` 帧，不占用普通事件 ID，不写入业务事件表。

收到控制帧后：

1. 关闭旧 EventSource。
2. 停止旧会话订阅和待播放候选。
3. 重新请求当前窗口原子快照。
4. 使用快照提供的新游标创建订阅。
5. 根据客户端确认记录恢复已读位置。
6. 对重置失败进行有界退避，禁止形成重连热循环。

### 服务端文件

- `D/conversation-stream.ts`
- `SC/stream-replay.ts`
- `SC/stream-event.ts`
- `C/conversation-stream-hub.ts`
- `C/conversation-internal-types.ts`
- `C/message-service.ts`
- `B/http/routes.ts`

### 客户端文件

- `FC/event-stream.ts`
- `FC/session-types.ts`
- `FC/session-events.ts`
- `FC/session-snapshot.ts`
- `FC/use-window-session.ts`

`FC/session-snapshot.ts:228` 当前恢复时直接使用 `shown: segments.length`，需要根据客户端确认记录和实际演出状态恢复。

无确认记录时沿用明确的首次打开策略，禁止把已持久发布自动等同于全部已经读完。

### 事件保留

事件清理在 V2 双读稳定后单独启用。

- 保留运行中执行、未完成恢复、尚未完成任务对账所需事件。
- 先完成工具、附件、计量、场景与输出恢复对历史事件的依赖迁移。
- 清理前建立高水位和可恢复快照。
- 按窗口、批次、有界事务清理，避免长期写锁。
- 清理与游标代际变化保持事务一致。
- 保留 V1 客户端时，禁止清理其仍必须读取的事件。

事件保留天数和条数根据实际数据库增长曲线确定。

## 7.4 工作包 2.4　双读切换、检查点与回退

### 双读顺序

| 状态 | 读取来源 |
|---|---|
| 存在新输出记录 | `execution_outputs` 和发布单元 |
| 存在旧执行、没有新输出记录 | 原有 `message_delta` 重建 |
| 新记录已存在但没有发布正文 | 视为未发布，不回退读取旧草稿 |
| 新记录已终止且再次恢复 | 使用已结算终态，禁止重新拼接 |
| 数据不一致 | 中止自动恢复，记录明确错误并进入对账 |

旧版本没有可靠发布边界的运行中执行，优先使用已经保存的稳定句段和实际已交付正文进行保守恢复。不得将全部历史增量无条件升级为发布事实。

### 迁移步骤

1. V61 增加表和兼容读取。
2. 新旧写入并行，旧增量仅用于对照和兼容，不绕过发布边界。
3. 影子比较两种恢复结果及演出锚点。
4. 将新执行的恢复权威切换为新输出记录。
5. 停止现场逐 Token 事件写入。
6. 保留旧数据读取和旧协议适配。
7. 验证通过后另行启用事件清理。

### 执行检查点

`SC/checkpoint-store.ts:61～66` 当前以 JSON 保存和加载 `AgentExecutionState`。

本批通过可选字段扩展检查点内容。

```ts
interface OutputCheckpoint {
  outputEpoch: number;
  draftRevision: number;
  publishedOrdinal: number;
  parserVersion: number;
}
```

`execution.sqlite` 维持 V2，检查点仅保存恢复提示。

角色业务库中的已发布事实具有最终权威。检查点落后时按业务库继续，检查点超前时不得据其虚构已提交内容。

### 回退

允许关闭新写入路径，恢复旧协议适配，但以下能力不得随功能回退关闭：

- 已有 V61 数据读取。
- 输出代际校验。
- DL-270 事实边界。
- 已发布内容恢复。
- 工具幂等与用户撤回保护。

禁止降级数据库版本号或删除已迁移表。

## 7.5 工作包 2.5　日记文件与数据库恢复一致性

### 根因

`M/memory-query-service.ts:860～956` 当前入口：

```ts
createDiary(roleId: string, input: DiaryCreateInput): DiaryDetail

updateDiary(
  roleId: string,
  diaryId: string,
  input: DiaryUpdateInput,
): DiaryDetail
```

`writeDiaryFileAtomic` 先写临时文件，再重命名目标文件。

文件更新完成后数据库事务才创建或更新快照。普通异常可以进入 `catch` 恢复，但进程在两者之间强杀时，文件和数据库可能出现永久分歧。

### 修改范围

- `M/memory-query-service.ts`
- `SM/memory-summary-diary-store.ts`
- `SM/memory-store.ts`
- `M/memory-runtime.ts`
- `B/bootstrap/app.ts`
- `C/agent-tools.ts`
- `IT/diary-lifecycle.test.ts`
- `IT/autonomy-reflection-and-diary.test.ts`

新增：

- `SM/diary-write-journal-store.ts`
- `M/diary-write-recovery.ts`
- `IT/diary-write-recovery.test.ts`

### V62 DDL 草案

```sql
CREATE TABLE diary_write_journal (
  operation_id TEXT PRIMARY KEY NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  diary_id TEXT NOT NULL,
  operation_kind TEXT NOT NULL CHECK(
    operation_kind IN ('create','append','rewrite')
  ),
  relative_path TEXT NOT NULL,
  previous_hash TEXT,
  target_hash TEXT NOT NULL,
  target_content TEXT NOT NULL,
  event_ids_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(
    state IN ('prepared','file_committed','completed','conflict','failed')
  ),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_diary_write_pending
ON diary_write_journal(role_id, diary_id)
WHERE state IN ('prepared','file_committed');

CREATE INDEX idx_diary_write_recovery
ON diary_write_journal(role_id, state, created_at);
```

成功后及时清除临时完整正文副本，可删除已完成日志或改为经过校验的精简回执。

### 写入顺序

1. 生成稳定 `operationId`，工具链使用工具调用标识派生。
2. 读取当前文件与快照哈希。
3. 将最终目标正文和关联信息写入 `prepared`。
4. 写同目录临时文件，完成必要刷新与原子替换。
5. 校验目标文件哈希。
6. 数据库事务更新日记快照、关联事件、检索索引和日志状态。
7. 返回幂等回执。

### 重启恢复

| 当前文件状态 | 恢复行为 |
|---|---|
| 哈希等于目标哈希 | 幂等补齐数据库提交 |
| 哈希等于旧哈希 | 重新完成已准备好的文件替换 |
| 新建操作且文件不存在 | 继续创建 |
| 文件为未知第三种哈希 | 标记 `DIARY_WRITE_CONFLICT`，保护用户手动修改 |
| 文件与数据库均已完成 | 清理剩余日志，不重复追加 |

所有路径继续使用 `safeWorkspacePath`。恢复时禁止信任日志中的绝对路径或未经校验的相对路径。

### Phase 2 核心测试矩阵

| 场景 | 必须成立 |
|---|---|
| 模型产生半句尚未发布时中断 | 不出现该半句历史和记忆 |
| 已发布一句、下一句尚未闭合时中断 | 只保存第一句及中断状态 |
| 已发布但客户端断线 | 重连仍能读取正文 |
| 发布事务提交前强杀 | 不出现半提交句段 |
| 发布事务提交后、SSE 推送前强杀 | 快照可完整恢复 |
| 输出代际切换后旧结果晚到 | 不覆盖新代际 |
| 同一执行多次中断与续行 | 不重复拼接旧输出 |
| 旧客户端合法游标 | 正常续传 |
| 已过期 V2 游标 | 收到 `reset_required` 并重建快照 |
| 其他窗口或伪造游标 | 拒绝读取 |
| 慢订阅者与消息清理并发 | 无漏发、重复或无限重连 |
| 日记替换后强杀 | 重启恢复文件与数据库一致 |
| 日记重复追加请求 | 最终内容只追加一次 |
| 已派发外部工具后重启 | 使用既有回执，不重复执行 |

验收命令：

```powershell
node scripts/verify.mjs fast -- storage-schema conversation-recovery checkpoint-recovery conversation-stream-hub
node scripts/verify.mjs fast -- diary-lifecycle diary-write-recovery event-stream
node scripts/verify.mjs unit
npm --prefix apps/backend run accept:offline
```

新增恢复测试必须包含真实子进程强杀与重启，不能仅靠抛出异常模拟进程退出。

---

# 8. Phase 3　低延迟流式演出与前端投影

## 8.1 工作包 3.1　IncrementalSegmentAssembler

### 当前基线

`D/message-segments.ts:53～101、137～155` 当前提供：

```ts
segmentMessage(
  content: string,
  mode: DialogueMode = "chat",
  breakOffsets: readonly number[] = [],
  roleName?: string,
): MessageSegmentDraft[]

settledMessageSegments(
  content: string,
  mode: DialogueMode = "chat",
  breakOffsets: readonly number[] = [],
  roleName?: string,
): MessageSegmentDraft[]
```

当前 `settledMessageSegments` 每次重新处理完整正文。

`150～154` 对包含动作标记、引号和其他格式的行采取保守等待。

`D/message-segments.ts:376～386` 还存在短句合并规则。

`D/reply-format.ts:4～17` 的格式识别可能受到后续 Markdown 内容影响。

现有代码尚无独立的 `IncrementalSegmentAssembler` 实现。

### 新增模块

- `D/incremental-segment-assembler.ts`
- `D/segment-stability.ts`
- `C/conversation-output-delivery.ts` 中的调用桥接
- `UT/incremental-segment-assembler.test.ts`

### 接口

```ts
interface SegmentAssemblerInput {
  text: string;
  breakOffsets?: readonly number[];
  final?: boolean;
}

interface SegmentAssemblyResult {
  settled: readonly MessageSegmentDraft[];
  publishedEnd: number;
  pendingLength: number;
  format: "dialogue" | "markdown" | "literal" | "undecided";
}

interface IncrementalSegmentAssembler {
  push(input: SegmentAssemblerInput): SegmentAssemblyResult;
  finish(): SegmentAssemblyResult;
  discardUnpublished(): void;
}
```

### 实施策略

- 维护已发布前缀、未稳定尾部、当前行、引号栈、动作栈和演出边界。
- 稳定前缀不重复扫描。
- 仅重新分析受新输入影响的尾部。
- 保留完整消息分段函数作为兼容参考实现。
- 首个完整自然句具备稳定条件时尽早发布。
- 后续句段优先保持语义、停顿和韵律完整性。
- 转述、他人台词、动作与角色本人台词使用现有领域规则分类。

### 必须保留的前瞻

以下内容存在不同解释。

```text
“好。”
“好”两个字，她说得很轻。
“好。”
（她转过身。）
```

闭引号到达时不能无条件发布。必须检查后继字符、书面引语上下文、明确分隔符与后续可能的短句合并。

对尚无法证明稳定的长行：

- 可以显示独立的生成状态。
- 不得把不稳定文本提交为正式演出句段。
- 不得仅凭超时强行加入 `Published`。
- 格式存在歧义时回退当前保守分段策略。

如果后续内容使整条消息成为 Markdown，已经发布的自然句段保持原有身份，后续部分采用明确的格式区段处理，不允许终态重新解释已发布正文。

### 验收

- 现有 `IT/conversation-performance.test.ts` 全量通过。
- 对固定语料执行任意切点、逐字符和随机分片测试。
- 所有发布句段满足前缀不可改写。
- 覆盖书面引语、中文双引号、日文引号、括号动作、星号动作、他人台词与表格代码。
- 长回复的重复扫描量显著下降。
- 无需新增业务库结构，复用 V61 发布模型。

## 8.2 工作包 3.2　双时钟演出与媒体协调

### 当前基线

- `FC/stage-reveal.ts:44～108` 已存在有界差分解码闸门。
- `FC/stage-frame.ts:25～28` 负责舞台帧准备。
- `FC/ConversationStage.tsx:166～236` 负责舞台渲染与交互。
- `F/pages/Conversation.tsx:541～559、842～871` 处理分段、动作和推进。
- `V/voice-service.ts:564～581、605～649` 涉及句段语音与标注。
- `FC/use-segment-voice.ts:192～258` 管理待播和实际播放。

### 双时钟定义

| 时钟 | 权威事件 | 控制内容 |
|---|---|---|
| 阅读时钟 | 用户推进、首句揭示、恢复阅读 | 正文、服饰、基础差分、地点、当前舞台 |
| 音频时钟 | `playing`、播放位置、音频结束 | 口型、语音微动作、可选情绪强化 |

基础差分与句段首次出现保持 DL-206 同帧语义。

音频后到时只允许强化当前句段演出，不得把舞台跳回已经读过的句段。

### 新增接口

```ts
interface PerformanceAnchor {
  scopeId: string;
  epoch: number;
  messageId: string;
  segmentId: string;
  ordinal: number;
  revision: number;
}

interface PerformanceController {
  prepare(anchor: PerformanceAnchor): Promise<void>;
  reveal(anchor: PerformanceAnchor): void;
  audioStarted(anchor: PerformanceAnchor): void;
  audioEnded(anchor: PerformanceAnchor): void;
  skip(anchor: PerformanceAnchor): void;
  dispose(): void;
}
```

新增 `FC/performance-controller.ts`，由会话实例显式创建。

### 交互规则

- 首段稳定后立即准备舞台，复用现有有界解码等待。
- 无差分、图片失败、超时均使用默认立绘链。
- 预取当前句和后续两个已就绪句段。
- 用户快速推进时取消旧的待播请求与未完成揭示。
- 已开始语音在推进至动作时允许播放完成。
- 下一句语音真正开始后停止前一句。
- 已跨段的旧音频回调不更新当前差分、背景和动作。
- 角色切换、窗口切换、重生成和页面卸载释放所有媒体资源。
- 用户暂停阅读时，后台仍可接收和持久保存新内容。

600ms 最小驻留只可作为同一未切换帧内部微动作的实验参数，不得阻碍用户点击推进或恢复已取消的共享渐变。

### 语音优化

首句优先选择已闭合自然语义单元。后续优先完整句。

短叹词、拟声词、单字符、无实际可朗读内容、纯动作与署名他人台词分别处理。

不允许为压低首句语音时间把未稳定的正文提前发送给 TTS。

### 验收

```powershell
node scripts/verify.mjs fast -- conversation-performance conversation-stage conversation-advance voice-engines-emotion
npm --prefix apps/desktop/renderer run check
npm --prefix apps/desktop/renderer test
npm --prefix apps/desktop/renderer run build
```

人工覆盖点击、空格、Enter、连续跳句、点播、失焦、窗口切换、昼夜主题与减少动态效果。

## 8.3 工作包 3.3　Pre-TTFT 并发与有界准备

### 当前瓶颈

`C/conversation-execution-runner.ts` 当前存在以下主要等待点。

| 行号 | 工作 |
|---|---|
| 326～339 | 等待阶段复核并冻结角色 |
| 419～431 | 自动召回 |
| 454～483 | 加载工具与 Skill |
| 742～748 | 加载本轮图片 |

`C/stage-progression-verifier.ts:97～105、458～473` 的阶段等待默认上限为 8 秒。

`C/message-attachment-service.ts:467～499`：

```ts
async turnImagesForMessages(
  storage: RoleStorage,
  roleId: string,
  messageIds: readonly string[],
): Promise<Map<string, ModelImageAttachment[]>>
```

其内部文件读取还需要检查同步 I/O 对事件循环的影响。

### 新增模块

- `C/turn-preparation.ts`
- `C/turn-preparation-metrics.ts`

```ts
interface PreparationContext {
  roleId: string;
  windowId: string;
  executionId: string;
  signal: AbortSignal;
  deadline: number;
  inputRevision: string;
}

interface PreparedTurnResources {
  attachments: Map<string, ModelImageAttachment[]>;
  catalog: AgentToolCatalog;
  recall?: RecallResult;
  warnings: string[];
  dispose(): Promise<void>;
}
```

### 并发分组

```text
消息领取与权限冻结
  ├─ 阶段独立复核等待
  ├─ 附件读取与验证
  ├─ 工具资源准备
  └─ 无阶段依赖的召回候选准备
          ↓
冻结当前阶段卡、角色版本、预设与时钟
          ↓
召回最终筛选、工具授权复核、提示词预算
          ↓
主模型开始生成
```

明确以下依赖。

- 角色阶段、卡片正文、作者示例和场景最终投影必须等待本轮阶段冻结。
- 检索日期与剧情时钟相关时，先冻结时钟再执行日期筛选。
- 工具准备不得提前产生外部工具副作用。
- 附件必须遵循当前消息授权，不得跨轮复用未经校验的图片。
- 如工具目录初始化发生失败，其他已创建资源必须完整释放。
- 可选召回超时可降级为 FTS 或空结果。
- 用户明确发送的必要附件不得静默丢弃。
- 阶段复核超时保留当前冻结卡，迟到结果按原有复核边界处理。

禁止对现有四个异步调用直接套用无条件 `Promise.all`。

### 验收

构造四个独立可控延迟源，通过时间轴断言无依赖工作确实重叠。

同时验证以下结果：

- 所有取消路径释放工具目录与文件资源。
- 阶段变化期间一条回复只使用一张冻结卡。
- 迟到召回不会进入已发送的模型请求。
- 首次模型请求前不存在未经授权的工具调用。
- 无模型缓存失效、跨角色资源复用或重复计量。

## 8.4 工作包 3.4　群聊流式句段与异步过场图

### 当前瓶颈

`C/room-actor.ts:340` 的 `emitDelta` 当前为空实现。

`C/room-actor.ts:415～431` 通过角色执行表中的 `room_result_json` 持久保存完成结果。

`FC/RoomPage.tsx:301～305` 当前主要展示已完成棒次。

`FC/RoomPage.tsx:336` 的 `paused` 包含 `drawing`，因此绘图期间可能阻断阅读和语音演出。

`C/group-rooms.ts:439～447` 当前只允许确认末棒、正确修订及最终句段。

`V/room-scenes.ts:19～43` 当前多人见证时只开放背景图层，保留舞台角色立绘。

### 新增契约

```ts
interface RoomPublishedSegment {
  roomId: string;
  turnId: string;
  revision: number;
  ordinal: number;
  segmentId: string;
  kind: "speech" | "narration";
  text: string;
  speakerRoleId: string | null;
  assetId?: string;
  voiceEmotion?: string;
  background?: RoomBackground;
}

interface RoomPublicationPort {
  publish(
    segment: RoomPublishedSegment,
  ): Promise<"accepted" | "stale">;
}
```

通过 `RoomActorInput` 显式注入发布能力。

演员执行不直接依赖群房存储实例。

### 房间库 V3

新增以下表。

| 表 | 关键字段与索引 |
|---|---|
| `room_published_units` | 主键 `(turn_id, revision, ordinal)`，唯一 `(turn_id, revision, segment_id)` |
| `room_image_jobs` | `job_id`、`turn_id`、`revision`、`layer`、`input_hash`、`status`、`attempt` |
| `room_presentation_acks` | 主键 `(client_id, turn_id, revision)`，保存已读位置 |
| `room_effect_candidates` | 主键 `(turn_id, revision, operation_id)`，保存待封存内部操作候选 |

生图任务增加按状态及创建时间索引，同一棒次、修订、图层和输入哈希的有效任务具有唯一性。

现有 `group_turns`、`room_scene_images`、`room_deliveries` 继续使用。

### 流式发布链

1. `runRoomActor` 流入净正文。
2. 增量分段器产生稳定单元。
3. 房间持久化发布端口检查当前棒与 `revision`。
4. 同一事务追加稳定句段、更新房间版本。
5. 事务完成后触发群聊事件唤醒。
6. 前端通过 `room-sync.ts` 合并增量并允许阅读生成中的稳定句段。
7. 模型完成后核验最终正文包含已发布前缀。
8. 保存席位变化、公共账本、角色执行结果与正式棒次终态。
9. 合法末段确认后允许进入下一棒。
10. 后继棒持久受理或显式结束后封存并投递。

角色库与房间库之间保留幂等对账。不能假设两个数据库具有共同事务。

角色执行已完成、房间尚未完成提交时，启动恢复从原有 `room_result_json` 继续补提交，不重复调用演员模型。

### 中断与重生成

- 新玩家消息实际受理后打断当前生成中的棒次。
- 保留已发布的部分原话和 `interrupted` 状态。
- 未发布草稿及未封存的内部操作候选作废。
- 中断棒封存后仅允许投递受限的已发表经历，禁止生成阶段候选。
- 为中断经历增加明确来源状态，禁止伪装为完整成功棒次。
- 重生成使用新的 `revision`，旧修订的语音、图片、异步回调和候选全部失效。
- 现有单棒撤回、重生成、墓碑和前棒不可恢复编辑语义保持不变。

### 群聊演出确认

进度确认与自动接棒资格分离。

```ts
interface RoomPresentationProgress {
  turnId: string;
  revision: number;
  throughOrdinal: number;
  finalSegmentId?: string;
}
```

普通进度确认只能更新阅读位置。

以下条件同时满足才允许交棒：

- 当前棒已正式完成。
- 客户端确认已到达该修订的最终稳定句段。
- 未发生用户输入等待、点名覆盖、撤回或其他调度版本变化。

### 异步 CG

将 `drawing` 从通用阅读暂停条件拆出。

生图排队、生成与失败状态仅控制对应的绘图操作及状态提示。

```ts
interface SceneImageAnchor {
  roomId?: string;
  windowId?: string;
  turnId?: string;
  messageId?: string;
  revision: number;
  segmentId?: string;
  inputHash: string;
  layer: "background" | "full_scene";
}
```

生图完成后校验锚点仍有效。已经切换至其他棒次时，结果可以保存到原有效历史位置，不得覆盖当前舞台。

语义场景缓存键包含：

- 地点及细部区域。
- 时段、天气与光照。
- 图层。
- 工作流及模型配置修订。
- 正向、负向提示词版本。
- 必要的角色外观或参考图哈希。
- 角色与房间授权范围。

多人全景生图必须等待实际工作流支持多角色参考和身份绑定。当前继续执行多人背景图限制。

### 前端同步

`FC/room-sync.ts:19～32` 当前遇到不匹配的 `baseVersion` 会保留旧状态。

新增明确合并结果。

```ts
type RoomMergeResult =
  | { kind: "applied"; snapshot: Snapshot }
  | { kind: "ignored" }
  | { kind: "resync_required" };
```

版本缺口必须主动请求完整快照。

群聊流式更新按稳定句段合并，不按每个模型 Token 广播完整房间。

### 验收

- 首个稳定群聊句段能够在模型完成前展示。
- 生图持续进行时，阅读、语音与正常交棒可继续。
- 未完成生成的末段不得提前触发接棒。
- 撤回、重生成和中断后，旧修订结果全部失效。
- 角色库已提交、房间库未提交的强杀恢复不重复生成。
- 不同群聊间无媒体回调串用。
- 房间增量版本缺口能够自动恢复。

## 8.5 工作包 3.5　会话投影缓存

### 现存问题

`FC/session-snapshot.ts:45～193` 当前：

- 第 52 行排序当前消息。
- 第 68～71 行生成可见行。
- 第 73～82 行重新合并历史并排序、生成历史行。
- 第 97～99 行再次生成部分回复的展示行和全部行。
- 多个派发事件会产生大量新对象引用。

`FC/use-window-session.ts:126～135` 为主要投影入口。

### 新增模块

- `FC/session-projection-cache.ts`
- `FT/session-projection-cache.test.ts`

```ts
interface ProjectionRevision {
  messageRevision: number;
  segmentRevision: number;
  annotationRevision: number;
  visibilityRevision: number;
}

interface MessageProjection {
  messageId: string;
  revision: ProjectionRevision;
  rows: readonly PerfRow[];
}

interface SessionProjectionCache {
  project(entry: MessageEntry): MessageProjection;
  invalidate(messageId: string): void;
  clear(): void;
}
```

### 实施规则

- 缓存属于会话实例。
- 单条消息只执行一次完整行投影，当前视图与历史视图共享不可变结果。
- 当前阅读状态、显示数量和历史模式在外层投影。
- 使用增量有序索引处理正常追加。
- 删除、撤回、重生成、情绪补标、服饰修订与历史分页只使相关记录失效。
- 现有 `applyAnnotationUpdate` 涉及原地更新时，必须显式增加修订，禁止只依赖对象引用判断。
- 稳定的 `PerfRow.id` 沿用原有锚点生成逻辑。
- 窗口切换和组件卸载清理缓存。
- 缓存设置容量上限，不因无限历史滚动常驻所有投影。

### 验收

固定 100、1000、5000 条记录进行离线投影基准。

单条情绪更新不得重建整个历史列表。普通追加不得全量重新排序。

比对优化前后的可见行、历史行、当前演出、撤回状态、手机状态和故事续写状态，业务输出必须一致。

---

# 9. Phase 4　经历引用、记忆消歧与场景连续性

## 9.1 工作包 4.1　ExperienceReference 与统一原文锚点

### 设计目标

复用现有 `evidence_records`、`evidence_processing`、消息、群聊镜像和角色互聊证据。

为所有衍生知识建立可追溯的原始经历引用。

### 数据分层

| 层级 | 内容 | 权威范围 |
|---|---|---|
| L0 | 已发布并符合对应结算条件的原始证据 | 发生过什么、谁说过什么 |
| L1 | 原子事实、言语行为、时间和参与者 | 可核对的经历投影 |
| L2 | 事件、关系变化、承诺、关注线 | 经过消歧的连续状态 |
| L3 | 中期记忆、稳定个人认知、可控偏好视图 | 有来源支撑的长期倾向 |
| L4 | 作者角色卡、当前阶段身份与边界 | 只读最高人物设定 |

摘要、日记和反思均属于衍生材料。不得通过反复摘要增加原始证据数量。

### 新增模块

- `D/experience-reference.ts`
- `D/experience-visibility.ts`
- `SM/experience-reference-store.ts`
- `M/experience-resolver.ts`

```ts
type ExperienceScope =
  | { kind: "direct"; windowId: string; channel: "scene" | "phone" }
  | { kind: "room"; roomId: string; revision: number }
  | { kind: "exchange"; sessionId: string }
  | { kind: "autonomy"; wakeId: string };

interface ExperienceReference {
  evidenceId: string;
  roleId: string;
  scope: ExperienceScope;
  sourceId: string;
  sourceRevision: number;
  actorId?: string;
  recipientIds: readonly string[];
  witnessIds: readonly string[];
  occurredAt: string;
  storyTime?: string;
  contentHash: string;
  status: "completed" | "interrupted" | "revoked";
}
```

### V63 表设计

| 表 | 主键及职责 |
|---|---|
| `experience_references` | `evidence_id`，保存授权来源、修订、发生时间与原文哈希 |
| `experience_participants` | `(evidence_id, participant_id, relation)`，记录发言人、受话人、见证者 |
| `experience_derivations` | `(evidence_id, target_kind, target_id)`，建立反向失效索引 |
| `memory_fact_versions` | `fact_version_id`，保存事实版本与双时间 |
| `memory_fact_sources` | `(fact_version_id, evidence_id)`，记录原始依据 |
| `memory_derivation_invalidations` | `invalidation_id`，保存待重算、原因、版本及状态 |

必要索引：

```sql
CREATE INDEX idx_experience_scope_time
ON experience_references(role_id, scope_kind, scope_id, occurred_at);

CREATE INDEX idx_experience_participant
ON experience_participants(participant_id, relation, evidence_id);

CREATE INDEX idx_experience_derivation_target
ON experience_derivations(target_kind, target_id);

CREATE INDEX idx_memory_fact_lookup
ON memory_fact_versions(role_id, subject_id, predicate, valid_from);

CREATE INDEX idx_memory_fact_recorded
ON memory_fact_versions(role_id, recorded_from, recorded_to);

CREATE INDEX idx_memory_invalidation_pending
ON memory_derivation_invalidations(role_id, state, created_at);
```

原始用户消息与角色原话仍存放在原有权威表，新增引用不复制全部正文。

历史缺少见证信息的旧数据采用保守授权。不能从当前房间成员反推过去的见证名单。

## 9.2 工作包 4.2　双时间记忆与 AUDN 消歧

### 事实模型

```ts
interface MemoryFactVersion {
  factVersionId: string;
  roleId: string;
  subjectId: string;
  predicate: string;
  objectId?: string;
  value: string;
  scopeKey: string;

  validFrom: string;
  validTo?: string;

  recordedFrom: string;
  recordedTo?: string;

  confidence: number;
  sourceEvidenceIds: readonly string[];

  status:
    | "candidate"
    | "active"
    | "superseded"
    | "disputed"
    | "revoked";
}
```

`validFrom/validTo` 表示事实适用的经历时间。

`recordedFrom/recordedTo` 表示系统在什么时间持有该版本认知。

剧情时钟使用独立时间域，不能与现实 UTC 直接比较。

### 写入契约

```ts
type MemoryDecision =
  | { kind: "add"; candidate: FactCandidate }
  | { kind: "update"; previousId: string; candidate: FactCandidate }
  | { kind: "delete"; previousId: string; reason: string }
  | { kind: "noop"; matchedId?: string };
```

辅助模型可以提出候选和消歧建议。

确定性宿主负责：

- 校验来源及权限。
- 核对实体身份。
- 区分实际事实、计划、推测、转述与否认。
- 核对不同时间域。
- 关闭旧事实有效区间。
- 防止重复来源导致置信度放大。
- 保留用户修订及锁定优先权。

### 示例

| 原有事实 | 新证据 | 处理 |
|---|---|---|
| 用户喜欢咖啡 | 用户明确说最近戒咖啡 | 关闭旧适用区间，记录新状态 |
| 用户准备明天出差 | 次日无赴约证据 | 保留计划，不能推断已经出发 |
| 用户说今天胃痛 | 数日后无新依据 | 过期退出当前状态，保留历史发生记录 |
| 角色误以为用户住北京 | 用户纠正一直住上海 | 修正对应认知版本，保留纠错来源 |
| 两人使用相同昵称 | 无稳定身份映射 | 保持不同实体，等待消歧 |

单值属性只允许同一有效范围内一个有效版本。多值兴趣、关系和共同经历允许并存。

`delete` 在业务纠错中优先表示撤销或关闭有效性。用户明确删除原始数据时，执行对应删除与衍生失效要求，禁止以历史追溯为由继续暴露被删原文。

### 检索链

```text
召回请求
  → 角色及作用域授权
  → 实体与时间范围过滤
  → FTS、精确关键词及向量候选
  → 原文证据有效性校验
  → 冲突消歧与当前状态筛选
  → 多样性去重
  → 披露权限判断
  → 有界提示材料
```

优先对经过实体消歧的原子事实与事件建立检索向量。

保留原始消息精确检索能力，用于核对原话、条件和改口。

向量相似度只影响候选排序，不承担事实真实性、阶段资格或披露授权判定。

## 9.3 工作包 4.3　知情、使用、披露三权与级联失效

### 三权模型

```ts
interface ExperiencePermission {
  mayKnow: boolean;
  mayUsePrivately: boolean;
  mayDisclose: boolean;
  disclosure: "none" | "abstract" | "verbatim";
}

interface ExperienceAudience {
  actorId: string;
  scope: ExperienceScope;
  presentIds: readonly string[];
  recipientIds: readonly string[];
}
```

三权分别表示：

1. 当前角色是否有权知道这段经历。
2. 当前角色能否使用该经历形成私人判断或行为倾向。
3. 当前场合能否对他人披露，以及允许的披露粒度。

群聊中的公开可见内容必须同时考虑实际在场者。单独指定受话人不能自动赋予私语保密能力。

### 权限执行点

以下入口统一调用权限判定。

- 自动召回和主动记忆查询。
- 原文详情、证据工具与来源回查。
- 群聊演员、导演与公共旁白。
- 阶段复核。
- 日记、晚间反思、角色互聊。
- 主动分享。
- 生图规划、语音辅助与其他外部模型材料。

对于仅允许私人使用的经历，在公共发言模型中优先投影为经过授权的抽象行为条件。不能把秘密原文交给公开输出模型后仅靠提示词要求保密。

### 级联失效

触发源包括：

- DL-204 撤回、重生成、修订。
- 群聊修订变化、删除与封存失效。
- 原始消息删除。
- 记忆纠错。
- 偏好删除与抑制。
- 阶段手动改变。
- 卡片定义修订。

采用即时阻断加异步重算。

1. 同一事务标记来源失效并写入失效任务。
2. 检索和提示构造立即拒绝失效来源。
3. 后台按反向索引重算事实、摘要、关注线、偏好、阶段候选与剧情投影。
4. 有剩余有效证据时重新判定。
5. 无剩余证据时撤销衍生结论。
6. 用户锁定信息保留用户权威，不自动恢复已删除事实。

已经完整提交的跨库结果通过幂等补偿处理。不得使用跨库同步长事务。

### 验收

- 群聊新人无法通过摘要、向量或工具读取未见证秘密。
- 用户私聊经历可以影响角色态度，但不能在未授权群聊中直接曝光。
- 用户修正一个事实后，旧事实不会继续作为当前状态命中。
- 撤回唯一证据后，对应衍生记忆立即退出可用集合。
- 摘要反复生成不会增加证据权重。
- 两个同名人物不会因向量相似自动合并。

## 9.4 工作包 4.4　字段级 PendingSceneOverlay

### 当前实现

`R/scene-output.ts:20～30`：

```ts
confirmedSceneView(
  state: WindowSceneState,
  protectPlace: boolean,
): WindowSceneState
```

当前通过重新创建空场景，只保留部分受保护字段。

`C/conversation-roleplay-turn.ts:46～51` 根据末条消息的提取任务和版本判断 `sceneIncomplete`。

`C/conversation-execution-runner.ts:348～350` 在不完整时调用 `confirmedSceneView`。

因此，一条尚未完成的场景提取可能导致之前已经确认的人物、目标、关系、位置及其他场景字段整体退出提示。

现有异步基础设施必须保留。

- `R/scene-output.ts:32～69` 已支持提取路径冻结。
- `C/scene-extraction-service.ts:146～157` 已支持 `shadow`、`assisted`、`deferred`。
- `C/conversation-scene-delivery.ts:200～209` 已在消息提交事务内入队。
- `SC/scene-extraction-store.ts:62～145` 已支持领取、恢复和结算。
- `C/deferred-scene-extraction.ts:42～110` 已校验材料并补写。
- `SC/scene-ledger-store.ts:711～780` 已具备账本修订入口。
- `SC/scene-ledger-amendment.ts:57～125` 已具备字段继承与目标处理基础。

### 目标模型

```ts
type SceneFieldStatus =
  | "confirmed"
  | "pending"
  | "uncertain"
  | "locked";

interface SceneFieldAnchor {
  key: string;
  revision: number;
  sourceMessageId?: string;
  sourceSequence: number;
  manualRevision: number;
  status: SceneFieldStatus;
}

interface PendingSceneField {
  key: string;
  baseRevision: number;
  baseManualRevision: number;
  operation: "verify" | "replace" | "clear";
}

interface PendingSceneOverlay {
  messageId: string;
  windowId: string;
  sequence: number;
  stageEntryId: string;
  definitionRevision: number;
  presetVersion: number;
  fields: readonly PendingSceneField[];
}
```

### 字段划分

按语义完整性划分最小冲突单元。

| 单元 | 处理粒度 |
|---|---|
| 时间、天气、光照 | 独立相关字段组 |
| 地点、子地点、背景类别 | 同一地点原子组 |
| 每个在场人物 | 按稳定人物标识划分 |
| 空间关系 | 与相关人物位置联动 |
| 人物档案 | 按人物身份划分 |
| 单条目标及其状态 | 按目标标识原子提交 |
| 关系与语气 | 独立字段组 |
| 便签 | 按稳定条目标识 |
| 服饰 | 宿主确定性演出链优先 |
| 阶段 | 独立阶段服务负责 |
| 用户自定义字段 | 保留原有 schema 和授权 |

缺少稳定身份的旧人物或目标，先按安全整组处理，避免错误拆分。

### V64 表设计

| 表 | 关键字段 |
|---|---|
| `scene_field_versions` | `(window_id, field_key)`、`revision`、`manual_revision`、`source_sequence`、`source_message_id` |
| `pending_scene_fields` | `(message_id, field_key)`、`base_revision`、`base_manual_revision`、`operation`、`status` |
| `scene_field_dependencies` | `(message_id, field_key, depends_on_key)`，记录跨字段依赖 |

增加：

- 按 `window_id, source_sequence` 查询字段来源的索引。
- 按 `status, message_id` 查询待处理字段的部分索引。
- 按 `depends_on_key` 查找关联字段的索引。

继续复用 V60 `scene_extraction_jobs` 作为任务队列。

### 前台投影

新增：

```ts
function projectSceneForPrompt(
  confirmed: WindowSceneState,
  anchors: readonly SceneFieldAnchor[],
  pending: readonly PendingSceneOverlay[],
): {
  state: WindowSceneState;
  uncertainKeys: readonly string[];
};
```

行为规则：

- 无相关变更迹象的字段继续使用现有确认值。
- 宿主已经确定的位置、服饰和用户编辑立即生效。
- 明确可能变化但尚未证实的字段标记为不确定。
- 不确定旧值允许作为“上次确认状态”提供，不能表达为当前已经确定。
- 瞬时动作和跨日状态优先执行现有确定性清理。
- 场景待处理提示只说明必要的不确定范围。
- 禁止将全部旧账本重新清空。

脏字段集合由确定性信号、已发布正文中的可能变化以及当前启用分组保守生成。

未知变化不能假装不存在。无法分类时将相关组标记为待核对，保留其他已确认分组。

### 后台提交

```ts
interface SceneFieldCommitResult {
  applied: string[];
  skipped: string[];
  conflicts: string[];
  stale: boolean;
  resultingVersion: number;
}
```

提交前核验：

1. 消息仍然有效且未被撤回。
2. 正文哈希、用户来源哈希和输出代际一致。
3. 当前阶段入口、角色定义和预设修订仍匹配。
4. 字段的手工修订未变化。
5. 字段没有被更晚的有效更新取代。
6. 相关依赖组能够原子提交。
7. 目标变化满足真实证据约束。

同一补丁内允许无冲突字段提交，冲突字段跳过。

全局账本版本继续通过一次事务推进。保持 V60 `applied_version = expected_version + 1` 的数据库约束，通过提交前安全重定位当前期望版本处理合法的跨字段合并。

禁止直接修改已发布 V60 建表 SQL。

### 示例

用户已经确认正在咖啡馆等朋友，角色当前目标为归还一本书。

上一条消息的异步提取尚未结束，用户立即追问“那本书你带了吗？”

此时：

- 咖啡馆和归还书本目标继续可见。
- 是否已经取出书本尚未确认时，标记手持物不确定。
- 用户手动将地点改为车站后，旧提取结果不能把地点写回咖啡馆。
- 若旧提取中另有不冲突的人物档案证据，可以独立提交。

### 验收

```powershell
node scripts/verify.mjs fast -- deferred-scene-delivery deferred-scene-worker scene-extraction-store
node scripts/verify.mjs fast -- scene-ledger-amendment window-scene-ledger scene-output-runtime
node scripts/verify.mjs fast -- memory-claim-correction memory-latest-round-scope memory-hybrid-search
```

新增乱序提取、字段冲突、连续三轮快速追问、预设修改、手动编辑、跨日和撤回恢复专项。

---

# 10. Phase 5　主模型输出、提示预算与阶段统一

## 10.1 工作包 5.1　轻量主模型输出契约

### 职责分配

| 能力 | 执行主体 |
|---|---|
| 人物台词、动作、潜台词与即时取舍 | 主模型 |
| 当前句段差分、语音情绪、实际换装、实际抵达 | 主模型轻量内联信号 |
| 明确的场景与角色状态变更验证 | 宿主确定性代码 |
| 地点细节、站位、人物档案、目标、便签 | 已授权的场景提取模型 |
| 阶段证据与排除项判断 | 独立复核器 |
| 经历原子化、冲突消歧和长期整理 | 后台记忆模型 |
| 伏笔、后天偏好候选 | 后台反思模型 |
| 权限、版本、发布、幂等与回滚 | 宿主确定性代码 |

### 输出模式

```ts
type RpOutputMode =
  | "inline"
  | "shadow"
  | "assisted"
  | "deferred"
  | "prose_experiment";
```

| 模式 | 行为 |
|---|---|
| `inline` | 保留完整内联场景能力，作为兼容默认与回退 |
| `shadow` | 现有正式路径不变，辅助模型只产生对照数据 |
| `assisted` | 主模型轻量输出，同步提取后提交 |
| `deferred` | 主模型轻量输出，正式正文先交付，异步补写场景 |
| `prose_experiment` | 纯正文实验，仅用于明确启用的对照评测 |

已有 `SceneExtractionService` 支持前三种辅助提取路径，继续复用现有能力与授权方式。

### 主模型允许保留的结构

- 已有差分、语音情绪、服饰和地点轻量标签。
- 必要的工具调用。
- 兼容预设明确要求的自定义字段和捕获协议。
- 实验性极短私密判断或阶段提名信号。

私密判断只允许在确有业务用途及完整过滤保障时启用。

禁止要求输出长篇内部思考。主模型的文学表达不得依赖生成隐藏分析文本。

### 兼容策略

`R/scene-extraction/prompt.ts:7～17` 当前存在以下实际限制：

- 自定义场景字段与捕获配置不进入现有辅助提取。
- 用户原文超过 32 条时跳过。
- 原文与回复合计超过 8192 字符时跳过。

在专门扩展能力之前保持这些边界。

`R/scene-output.ts:45～59` 中旧检查点、未授权辅助模型、非现场渠道和不符合条件的执行路径保持兼容。

- 有自定义场景契约时回退完整内联。
- 无辅助模型时直接使用现有内联。
- 手机不额外注入现场表演协议。
- 阶段复核不依赖复杂场景 JSON 必须存在。
- 辅助模型失败后不重复生成已经发布的主回复。
- 旧执行恢复时继续使用冻结提取路径，不因运行中配置变化而将历史原文发送给新模型。

### 验收

强风格卡的场景提取协议 token 明显减少。

普通文本卡、简略卡和无辅助配置角色的开箱路径保持完整。

主模型遗漏提名、场景辅助失败或临时过载时，基础正文仍可交付。

## 10.2 工作包 5.2　提示预算、去重与作者文风保护

### 当前基线

`C/agent-context.ts:126～148` 生成稳定系统块。

`428～450` 对最近最多四组已提交历史进行预留。

`502～510` 在历史或世界书预算压力下尝试缩短会话示例。

`R/context/session.ts:31～34` 注册完整示例和缩减示例。

`R/context/group-turn.ts:7～35` 存在群聊取舍、身份和回复节奏规则。

需要开展实际序列化层面的重复注入审计。

### 新增契约

```ts
interface PromptBlock {
  id: string;
  sourceKey: string;
  layer: "core" | "session" | "cycle" | "history" | "tail";
  priority: number;
  required: boolean;
  content: string;
  evidenceIds?: readonly string[];
  reductionPolicy: "never" | "whole" | "summary" | "bounded";
}

interface PromptBudgetReport {
  limit: number;
  used: number;
  retainedBlocks: string[];
  omittedBlocks: string[];
  duplicateSources: string[];
  protectedExamples: number;
}
```

### 预算规则

优先级从高到低：

1. 权限、角色身份、当前激活阶段和当前明确请求。
2. 当前渠道必需的表达契约、有效工具与任务回执。
3. DL-236 要求保留的完整当前阶段作者风格及示例。
4. 与当前对话直接相关的近期原话、改口及未完成提问。
5. 当前可靠的场景、服饰、受话人和阶段边界。
6. 高相关世界书、长期记忆与经历引用。
7. 可选个人关注线与辅助表达建议。
8. 可通过工具按需取得的远期扩展材料。

核心要求：

- 同一原文在历史、召回、阶段示例与场景证据间按来源去重。
- 重复规则按语义职责合并，保留最短明确版本。
- 动态时间、短期记忆、世界书命中和导演临时指令放入尾部。
- 不在稳定层插入每轮时间戳、随机标识与临时状态。
- 有完整作者示例时减少泛化文风建议。
- 对多阶段现场卡禁止静默裁剪当前阶段作者示例。
- 必需内容本身超过上下文上限时返回明确预算诊断，禁止偷偷替换角色身份或截断关键约束。
- 手机、后台自主活动与角色互聊继续遵循其渠道卡片投影。
- 工具调用与结果作为协议原子组保留。

减少反复列举禁词和否定式说教，优先使用正向作者范例、人物行动依据与具体场景事实。

不修改已经发布的历史原文来消除套话。必要时仅在可重建的模型输入投影中处理冗余。

### 验收

每种模型协议比较最终线上的 `system`、`messages`、工具定义、缓存断点及输入成本。

覆盖：

- 强作者风格和超长示例。
- 当前阶段与未来阶段隔离。
- 短上下文轻量模型。
- 真实长历史与动态世界书命中。
- 群聊身份、受话人与接续目标。
- 普通角色缺少作者示例时的基础表达质量。

## 10.3 工作包 5.3　StageEvidenceScope 与 DL-269

### 当前基线

- `C/stage-progression-verifier.ts:437～473` 管理当前回复冻结与阶段等待。
- `C/stage-progression-verifier.ts:534～536、725～826` 负责调度与候选复核。
- `R/stages/verification.ts:136～178` 包含阶段证据基础规则。
- `C/room-actor.ts:122～185` 当前独立核对群聊席位阶段。
- `C/conversation-scene-delivery.ts:210～225` 已允许无主模型提名时建立复核候选。
- `D/room-turn.ts:14～22、89～116` 保存席位私有状态、房间调度和元信息。

### 新增模块

- `D/stage-evidence-scope.ts`
- `R/stages/evidence-policy.ts`
- `C/room-stage-evidence-service.ts`
- `SC/main-stage-candidate-store.ts`

### 统一接口

```ts
type StageEvidencePolicy =
  | "isolated"
  | "allow_main_review"
  | "allow_main_auto_apply";

interface StageEvidenceScope {
  roleId: string;
  target: "main" | "room";
  windowId?: string;
  roomId?: string;
  seatRoleId?: string;
  stageEntryId: string;
  cardRevision: number;
  currentStageId: string;
  policy: StageEvidencePolicy;
  policyRevision: number;
}

interface StageEvidenceCandidate {
  candidateId: string;
  scope: StageEvidenceScope;
  ruleId: string;
  sourceEvidenceIds: readonly string[];
  evidenceFingerprint: string;
  status:
    | "pending"
    | "review_required"
    | "approved"
    | "rejected"
    | "applied"
    | "stale";
}
```

### 八项前置条件

所有允许主线读取的群聊阶段证据必须同时满足：

1. 来源棒次已正式完成并封存，未删除、未失效、未被其他修订替代。
2. 当前角色属于事实发生时的实际见证者，且证据已经按该角色授权投递。
3. 玩家亲自参与对应事件，角色自说自话、导演建议和第三方转述不能代替玩家行为。
4. 准确核对行为人、受话人、实际对象与必要的独处或公开条件。
5. 当前房间策略及其修订允许相应级别的主线处理。
6. 主线当前角色卡、阶段入口、可达流转规则及证据适用范围仍然有效。
7. 不存在手动锁定、已撤销证据、明确排除项、冲突新事实或已消费的相同证据。
8. 主线独立复核器通过，并在最终提交事务中再次完成版本与权限校验。

任意一项不满足时，保留合法的经历记忆，不推进主线阶段。

### 三档行为

| 策略 | 经历回流 | 席位阶段 | 主线阶段 |
|---|---|---|---|
| `isolated` | 按见证回流 | 独立 | 不由群聊后台触发 |
| `allow_main_review` | 按见证回流 | 独立 | 生成待确认建议，允许直聊新证据触发复核 |
| `allow_main_auto_apply` | 按见证回流 | 独立 | 满足八项条件后自动提交 |

`isolated` 下，用户后来在主线主动讨论相关经历时，可依据新发生的直聊证据走正常主线复核。不能把原群聊事件自动转换成主线推进命令。

主线依据自身当前流转规则得出目标阶段。房间 `stageId` 只作为来源背景，不作为主线目标值。

### V65 角色业务库

新增：

- `main_stage_evidence_candidates`
- `main_stage_candidate_sources`
- `stage_evidence_consumptions`

候选唯一约束建议使用：

```text
role_id
+ target_scope
+ stage_entry_id
+ card_revision
+ rule_id
+ evidence_fingerprint
```

增加按状态与创建时间查询的索引、按原始 `evidence_id` 反向查找候选的索引。

同一批证据对同一规则只判一次。出现新的有效证据后才能重新受理。

### 群房库 V4

新增 `room_stage_policy` 单行配置和 `room_stage_evidence_outbox`。

配置包含：

```ts
interface RoomStagePolicyState {
  policy: StageEvidencePolicy;
  revision: number;
  updatedAt: string;
}
```

旧房间升级默认 `isolated`。

策略变化只影响尚未最终提交的候选及未来事件。禁止开启自动档后批量追溯旧房间历史并静默推进。

跨库候选按持久投递、角色侧唯一约束、提交后确认的顺序处理。

### 桌面交互

复用 `FC/RoomPage.tsx:75～125、203～230` 现有高级配置、导演设置和房间操作菜单。

- 创建房间高级设置使用 `Field` 和 `Select`。
- 房间菜单提供策略设置。
- 默认显示“群聊经历保留，主线阶段独立”。
- 人工复核档展示可审核来源、拟议变化与拒绝入口。
- 自动档明确说明可能改变角色主线阶段。
- 手动锁定状态始终优先。
- 现有主线阶段查看与手动切换入口继续保留。

### 验收

```powershell
node scripts/verify.mjs fast -- stage-verification-boundaries stage-verification-proof room-director
node scripts/verify.mjs fast -- room-stage-evidence stage-performance-boundaries
```

必须包含策略降级竞态、旧候选迟到、用户手动改阶段、同证据重复投递、房内表白后返回主线、未见证角色、同名人物与公开场合不满足独处条件等专项。

---

# 11. Phase 6　持续角色生活与群聊调度

## 11.1 工作包 6.1　CharacterThread 角色关注线

统一承诺、伏笔、兴趣愿望与顾虑，避免并行维护个人意图和未决伏笔两套实体。

### 接口

```ts
type CharacterThreadKind =
  | "promise"
  | "open_loop"
  | "personal_wish"
  | "concern";

type CharacterThreadStatus =
  | "candidate"
  | "active"
  | "resolved"
  | "drifted"
  | "cooled_off"
  | "abandoned"
  | "revoked";

interface CharacterThread {
  threadId: string;
  roleId: string;
  kind: CharacterThreadKind;
  scopeKey: string;
  subjectIds: readonly string[];
  description: string;
  sourceEvidenceIds: readonly string[];
  status: CharacterThreadStatus;
  salience: number;

  occurredAt: string;
  storyDeadline?: string;
  nextEligibleAt?: string;
  expiresAt?: string;

  halfLifeHours?: number;
  lastRaisedAt?: string;
  ignoredCount: number;
  revision: number;
}
```

### 三种时间语义

| 时间 | 用途 |
|---|---|
| 经历时间 | 事情何时发生，支持现实时间和独立剧情时钟 |
| 有效时间 | 承诺期限、情境截止与关注线适用范围 |
| 调度时间 | 下次可考虑唤醒或提及的现实时间 |

剧情中的“明天”不能自动创建现实时间明天的后台提醒。

### V66 角色业务库

新增：

- `character_threads`
- `character_thread_sources`
- `character_thread_transitions`

索引：

- `(role_id, status, next_eligible_at)`
- `(role_id, scope_key, status)`
- `(evidence_id, thread_id)`

### 激活策略

确定性代码计算候选资格、衰减、冷却、重复提及和来源权限。

后台模型负责判断哪些经历值得形成关注线，以及人物是否出现合理的转念。

主模型取得少量软性材料，可自然忽略。

建议初值：

- 普通直聊每轮最多注入两条强相关关注线。
- 自主活动每次优先考虑一条。
- 连续忽略时显著降低后续权重。
- 短期身体状态和即时情绪使用短有效期。
- 明确承诺不得因简单时间衰减自动变成已完成。

`abandoned` 等状态允许人物改变个人兴趣。涉及对他人的明确承诺时，必须保留承诺历史和放弃依据，不能靠后台模型静默抹除责任。

### 验收

角色不会在每轮重复催促同一件事。

已经过期的短期状态不会数日后继续作为当前事实出现。

用户询问旧承诺时仍能找到原话及后来发生的变化。

## 11.2 工作包 6.2　LearnedPreferences 与 DL-271

### 数据契约

```ts
interface LearnedPreference {
  preferenceId: string;
  roleId: string;
  subjectId: string;
  canonicalKey: string;
  description: string;
  scopeKey: string;
  sourceEvidenceIds: readonly string[];
  confidence: number;
  status: "candidate" | "active" | "locked" | "deleted";
  revision: number;
  updatedAt: string;
}

interface PreferenceSuppression {
  suppressionId: string;
  roleId: string;
  canonicalKey: string;
  scopeKey: string;
  evidenceFingerprint: string;
  createdAt: string;
}
```

### 形成条件

- 至少三条独立有效的 L0 原文证据。
- 证据来自跨日或独立相处事件。
- 同一消息的摘要、日记和模型重述不重复计数。
- 所有来源均可回查。
- 需要区分角色自身偏好、用户偏好和双方相处方式。
- 存在冲突证据时降权或退出当前有效视图。
- 禁止推导与当前作者核心设定冲突的稳定人格变化。

首次归纳得到 `candidate`，由宿主核验来源、去重和冲突后才允许进入有效视图。

### V67 角色业务库

新增：

- `learned_preferences`
- `learned_preference_sources`
- `preference_suppressions`

建议唯一约束：

```text
learned_preferences
  (role_id, subject_id, scope_key, canonical_key)
  WHERE status IN ('candidate','active','locked')

preference_suppressions
  (role_id, scope_key, canonical_key, evidence_fingerprint)
```

### 删除与抑制

用户执行删除时，同一事务完成：

1. 标记偏好删除并增加修订。
2. 建立稳定语义键和来源指纹的抑制记录。
3. 撤销已经排队的旧候选。
4. 使关联提示缓存和检索投影失效。
5. 后台提交前再次检查抑制记录。

不得只对显示文字做精确字符串比较。需要通过规范化主体、偏好属性、对象和作用域阻止简单改写绕过抑制。

相同经历换一种描述仍然受到抑制。全新证据形成的相近候选应采用保守策略，不能无条件恢复用户已明确删除的相处偏好。

### HTTP 与桌面

建议接口：

```text
GET    /v1/roles/:roleId/learned-preferences
PATCH  /v1/roles/:roleId/learned-preferences/:id
DELETE /v1/roles/:roleId/learned-preferences/:id
```

所有写入携带 `expectedRevision`。

界面复用：

- `F/pages/Relations.tsx`
- `F/relations/MemoryCorrection.tsx`
- `F/relations/EvidenceRecord.tsx`

在现有关系或记忆管理区域增加相处偏好列表、来源查看、锁定和删除。

不新增独立成长页面、人格评分或强制培养任务。

### 验收

- 单次模型幻觉不能进入偏好。
- 同一原话被反思十次仍只计一条证据。
- 用户锁定后后台无法修改。
- 用户删除后晚到任务和次日晚间反思均无法复活原偏好。
- 修改角色卡后重新检查冲突，但不修改作者角色卡。
- 用户删除行为跨重启保持有效。

## 11.3 工作包 6.3　故事进度投影与自动续写

### 当前基线

- `FC/story-continue.ts:18～24` 管理空输入续写资格。
- `C/conversation-service.ts:1350～1391` 提供 `submitStoryContinue`。
- `SC/conversation-store.ts:605～684` 提供 `beginStoryContinuation`。
- `C/conversation-execution-runner.ts:749～753` 将续写输入作为当前请求的应用标记。

### 目标

使用可重建的故事进度投影，减少连续续写时重复描写、前情复述、剧情停滞与替玩家做决定。

```ts
interface StoryProgressProjection {
  windowId: string;
  sourceSequence: number;
  sceneGeneration: number;
  recentChanges: readonly string[];
  activeThreadIds: readonly string[];
  pendingPlayerChoices: readonly string[];
  recentNarrativePatterns: readonly string[];
  lastMeaningfulChangeAt?: string;
}
```

### 实施规则

- 只从有效的正式消息、场景差分和关注线生成。
- 故事进度与阶段卡进度分离。
- 不把自动续写伪装成真实玩家发言。
- 不凭空替用户作出重大选择、作出承诺或完成行动。
- 遇到必须由用户决定的问题时允许自然留白。
- 普通角色没有关注线时仍能正常续写。
- 用户实际发送消息后取消未领取续写意图。
- 保留一条待执行意图、重复提交去重和失败重试边界。

初版优先使用按窗口和消息修订建立的可重建投影，避免增加独立剧情事实库。

需要持久化时纳入 V68。

## 11.4 工作包 6.4　有界世界书与混合召回

### 当前基线

`D/worldbook.ts:8～15` 当前限制为：

- 单条关键词最多 16 个。
- 单关键词最多 64 字符。
- 单条正文最多 1800 字符。
- 单轮最多 6 条。
- 单轮最多 4000 字符。

`511～521` 自动世界书以当前真实输入或执行目标触发，不递归扫描历史回复和词条正文。

### 新增可选字段

```ts
interface WorldbookActivationPolicy {
  stickyTurns?: number;
  cooldownTurns?: number;
  delayTurns?: number;
  requireAll?: readonly string[];
  excludeAny?: readonly string[];
  matchMode?: "substring" | "token" | "exact";
  recursion?: "disabled" | "bounded";
}
```

旧世界书缺少新字段时保持原有匹配语义。

### 运行规则

- 实体名、确定性设定、地点和硬规则优先使用关键词。
- 长期经历进入 Phase 4 混合检索。
- `stickyTurns` 只保持已经合法命中的条目，不绕过新的权限限制。
- `cooldownTurns` 用于降低频繁重复注入。
- `delayTurns` 使用真实有效轮次，失败重试与工具续轮不能额外消耗。
- `requireAll` 和 `excludeAny` 在正式准入时统一计算。
- 中文匹配使用适合中文语料的规范化和领域分词方式。
- 不直接依赖英文单词边界判断中文实体。
- 递归默认关闭，实验开启时同时限制深度、访问集合和总预算。
- 原有 6 条及 4000 字符上限继续控制单轮准入。
- 已命中但因预算未注入的条目不得登记为实际使用。

### V68 角色业务库

按需要新增：

- `worldbook_activation_states`
- `story_progress_projections`

世界书状态按角色、作用域、预设或词条版本、条目 ID 区分。

群聊与直聊分别维护激活上下文。直聊手机与现场共享长期经历，但渠道特有条目仍须满足渠道条件。

### 验收

专名命中后，后续代词能够短期保持连续。

冷却、延迟、否定条件、循环词条和同名实体均具备自动化测试。

动态词条变化不得修改 BP1～BP3。

## 11.5 工作包 6.5　晚间反思解耦与记忆巩固

### 当前基线

`C/autonomy-reflection.ts:214～222`：

```text
已有任意 pending 自主安排
  → 直接返回
  → 后续反思候选无法继续判断
```

该条件适用于部分空闲与顺势反思机制，但可能导致未来预约安排长期压制每日回顾机会。

`C/autonomy-reflection.ts:614～623` 当前反思上下文已存在 50 条、10000 字符及最多 8 条事件的限制。

### 目标接口

```ts
type ReflectionOpportunityKind =
  | "post_memory"
  | "idle"
  | "evening";

interface ReflectionOpportunity {
  roleId: string;
  kind: ReflectionOpportunityKind;
  localDate: string;
  eligibleAt: string;
  expiresAt?: string;
  sourceRevision: number;
  idempotencyKey: string;
}
```

### 调度规则

| 类型 | 条件 |
|---|---|
| `idle` | 没有待执行自主安排，满足空闲时长与安静时段 |
| `post_memory` | 满足整理后条件，无其他待安排工作，保留原有立即或延迟语义 |
| `evening` | 按 DL-225 判断当天活动、日记新鲜度、静默时间和晚间窗口 |

晚间回顾独立评估，对未来预约不一刀切否决。

继续保留：

- 本地 21:00～23:00 晚间窗口。
- 角色级轻抖动。
- 最后直接对话静默至少 10 分钟。
- 今日确有活动。
- 尚未写日记，或最后一次日记之后又有新活动。
- 角色启用、可用资源、预算与单执行槽。
- 每个角色每日机会幂等。

### 闲时记忆巩固

引入受限的后台思考任务。

```ts
interface MemoryRethinkResult {
  factCandidates: readonly FactCandidate[];
  threadCandidates: readonly ThreadCandidate[];
  preferenceCandidates: readonly PreferenceCandidate[];
  unresolvedConflicts: readonly string[];
}
```

后台结果只能进入候选。

- 不直接修改卡片。
- 不以摘要作为唯一依据。
- 不把模型自述当作用户事实。
- 不重复给同一来源增加置信度。
- 不将写日记作为每天必须完成的任务。
- 整理与日记工具继续遵守预算、幂等和 V62 恢复机制。

### V69 角色业务库

新增：

- `reflection_opportunities`
- `proactive_share_candidates`

晚间机会建立按角色、本地日期与机会类型的唯一约束。

若现有 `autonomy_wakes` 可以无歧义承担某项持久化职责，应优先复用，减少重复状态表。

## 11.6 工作包 6.6　主动分享防撞车与角色互聊

### 当前基线

`C/autonomy-service.ts:357～378` 负责主动分享及当前渠道选择。

`C/agent-tools.ts:942～982` 涉及相关工具入口。

`C/role-exchanges.ts:183～184` 在角色互聊完成时显式补充记忆整理触发。

### 目标接口

```ts
interface ProactiveShareCandidate {
  candidateId: string;
  roleId: string;
  sourceEvidenceIds: readonly string[];
  threadId?: string;
  preferredChannel: "scene" | "phone";
  content: string;
  createdAt: string;
  expiresAt?: string;
  conversationRevision: number;
  status:
    | "pending"
    | "delivered"
    | "superseded"
    | "expired"
    | "cancelled";
}
```

### 主动分享结算

主动分享从模型直接提出内容扩展为提交前重新核验。

- 当前存在真实用户消息时让路。
- 用户正在输入时等待，不打断已运行回复。
- 最近一轮对话已经解决相同话题时取消重复分享。
- 用户明确要求停止相关提醒时取消。
- 过期的短期状态不得继续投递。
- 角色所在情境发生变化时重新判断渠道。
- 保留现有现场与手机选择语义。
- 已派发的主动消息使用稳定候选 ID 幂等。
- 工具返回值区分“已安排”和“已实际送达”，避免模型误认为已经发送。

### 角色互聊边界

- 互聊经历使用独立 `exchange` 来源。
- 双方只能取得自己参与的往来和允许披露的已有知识。
- 互聊结束后按现有机制登记证据与触发整理。
- 群聊、互聊与直聊的历史不会直接拼入同一公开提示。
- 来自互聊的转述保持转述身份，不升级为玩家本人表示。
- 禁止自主分享引发无限互聊、整理和反思循环。

### 验收

用户准备发送消息时不会被迟到的主动分享插入冲突回复。

同一主题在用户已经回答后不重复投递。

重复重启不产生多条相同主动来信。

## 11.7 工作包 6.7　群聊 L0～L3 漏斗与 OpenInteraction

### 当前基线

`C/group-rooms.ts:551～618` 已具备：

- 正在执行和决定中的互斥。
- 输入态等待。
- 玩家明确点名。
- 指定顺序及静默要求。
- 在场人数 `N` 自动上限。
- 个别单候选场景的 `openHandoff` 判断。
- 导演故障降级。

`C/room-handlers.ts:26～44` 提供 `nextLocalSpeaker`。

`C/room-handlers.ts:133～183` 使用实际在场角色选择导演模型，并以共同见证原话作为公开导演材料。

已有机制继续保留，新增轻量交互状态和统一的候选资格判定。

### OpenInteraction

```ts
interface OpenInteraction {
  interactionId: string;
  roomId: string;
  sourceTurnId: string;
  sourceRevision: number;
  kind: "question" | "invitation" | "disagreement" | "handoff";
  initiatorId: string;
  targetIds: readonly string[];
  witnessIds: readonly string[];
  createdAtSequence: number;
  expiresAfterSequence?: number;
  status: "open" | "answered" | "declined" | "expired" | "revoked";
}
```

`OpenInteraction` 属于短期群聊交互关系。

`CharacterThread` 属于角色长期个人关注线。

两者允许引用同一原始经历，但不建立重复的长期任务系统。

### L0　资格与安全过滤

确定性宿主先处理：

- 在场、启用、可用和未删除角色。
- 当前房间版本及棒次修订。
- 用户正在输入的等待规则。
- 已有执行与维护状态。
- 角色单执行槽。
- 玩家静默、明确排除与点名限制。
- 已完成的自动接棒次数。
- 当前棒是否已具备正式交棒资格。

硬上限沿用 DL-246 的 `N`，不得擅自改为固定两棒或三棒。

### L1　确定性快速通道

具备明确结果时跳过导演模型。

- 玩家点名。
- 玩家明确指定发言顺序。
- 明确回复目标。
- 自动额度已满。
- 无合规候选。
- 唯一合规且存在明确交互责任的角色。

保留现有 `openHandoff`。唯一候选但没有必须接话的依据时，仍允许交还玩家。

点名不消耗或重置自动接棒额度，不打断当前句段演出。

### L2　交互与活跃度评分

```ts
interface SpeakerCandidate {
  roleId: string;
  addressed: boolean;
  openInteractionCount: number;
  lastSpokeSequence?: number;
  recentSpeakingShare: number;
  activityBand: "quiet" | "normal" | "active";
  consecutiveTurns: number;
  score: number;
}
```

评分因素：

- 被直接询问。
- 具有未完成的本人见证交互。
- 上一棒明确交接。
- 人物的正常表达倾向。
- 距离上一次发言的间隔。
- 近期发言占比。
- 是否有合理沉默和留白理由。

分数只决定候选顺序，不强制所有在场人物轮流发言。

多人共有历史为空时，可由宿主向调度器提供最少的脱敏资格信息。不得泄漏未公开原话、私人原因或其他角色尚不知情的事实。

### L3　中心导演

```ts
type DirectorDecision =
  | {
      kind: "speak";
      roleId: string;
      addressedTo?: readonly string[];
      replyToTurnId?: string;
      beatIntent?: string;
    }
  | {
      kind: "public_cue";
      text: string;
    }
  | {
      kind: "yield";
    };
```

导演仅在存在多位竞争候选、开放交接、公共环境变化或明确需要节奏判断时调用。

导演可以选择角色保持沉默、交还玩家、安排一次公开旁白或指定一位演员。

不为每个候选分别执行一次发言意愿模型调用。

允许规划短小的后续节拍建议，但每次只能正式领取一棒。未领取建议在以下事件发生时立即重新判断：

- 玩家发言。
- 重新点名。
- 人员进出场。
- 当前棒重生成。
- 房间版本变化。
- 角色可用性变化。

导演不得代写角色台词，不得修改角色私有目标和个人阶段。

### 降级行为

- 未指定导演模型时，遵守 DL-265，从在场可用角色稳定选择。
- 没有可用模型时使用确定性本地评分。
- 显式绑定的导演服务失效时，保留 `ROOM_DIRECTOR_UNAVAILABLE` 和显式修复入口。
- 普通调用失败时采用相同资格过滤后的本地候选，禁止重新引入已被排除角色。
- 低置信度或无合理接话对象时允许交还用户。

### 群房库 V5

新增：

- `room_open_interactions`
- `room_interaction_witnesses`
- `room_speaker_activity`

必要索引：

- `(room_id, status, created_sequence)`
- `(target_role_id, status)`
- `(source_turn_id, source_revision)`
- `(role_id, last_spoke_sequence)`

独立群房库已天然限定房间时，可以省略冗余的 `room_id` 列。

### 验收

- 玩家直接点名不额外调用导演。
- 两人房间开放交接时可自然留白。
- 四人房间不会因示例或活跃度设置形成机械轮流。
- 已沉默角色不被故障降级重新选中。
- 新人入场不泄漏旧秘密。
- 多个未答问题能够分别归属于正确角色。
- 旁白占用自动额度，玩家点名不误扣额度。
- 用户实际发送后旧导演候选立即失效。
- 未领取的自动候选让路真实直接来信。

---

# 12. Phase 7　盲评矩阵、上线门禁与高级实验

## 12.1 工作包 7.1　固定四组对照

| 组别 | 主模型契约 | 场景处理 | 用途 |
|---|---|---|---|
| A | 完整内联 | 当前正式内联 | 稳定基线 |
| B | 轻量内联 | 同步辅助提取 | 判断正文减负收益 |
| C | 轻量内联 | 异步提取与字段级 Overlay | 目标默认候选 |
| D | 纯正文 | 旁路提取及演出推断 | 评估最小协议上限 |

所有组统一：

- 角色卡、作者示例和阶段初始状态。
- 原始消息、用户操作序列与场景初始数据。
- 主模型版本、采样参数与最大输出。
- 工具、世界书、记忆与媒体配置。
- 上下文预算和资源授权。
- 固定模型调用条件与测试轮次。

D 组仅用于受控实验，不默认替代现有实时演出协议。

## 12.2 十二套标准剧本

| 编号 | 剧本 | 重点考察 |
|---|---|---|
| RP-01 | 极简人物卡的首次相识 | 无复杂配置时的鲜活度、自然表达 |
| RP-02 | 普通生活卡连续 30 轮相处 | 人物稳定性、重复表达、主动性 |
| RP-03 | 强作者风格与大量示例 | 作者声音、节奏、潜台词保留 |
| RP-04 | 口是心非与情绪反差 | 文本、差分、语音之间的协调 |
| RP-05 | 现场与手机交替 | 渠道表达、消息归属、认知隔离 |
| RP-06 | 故事连续推进与用户打断 | 剧情进度、未决选择、恢复 |
| RP-07 | 多阶段分支与排除条件 | 独立复核、证据归属、零剧透 |
| RP-08 | 承诺、改口、否定与次日追问 | 时间语义、消歧、行动完成判断 |
| RP-09 | 四人群聊与同伴交锋 | 发言节奏、沉默权、导演选择 |
| RP-10 | 群聊进出场与私密信息 | 见证隔离、经历回流、DL-269 |
| RP-11 | 跨日自主生活、晚间日记、主动分享 | 自主连续性、重复抑制、偏好管理 |
| RP-12 | 长历史、模型延迟、断线与进程强杀 | 首句延迟、缓存、恢复一致性和成本 |

模型覆盖旗舰、主力、轻量三个档位。

基础矩阵为 `4 × 12 × 3 = 144` 个实验单元。

每个单元建议至少三次独立采样，形成至少 432 条剧本运行记录。样本不足时增加重复次数，不根据少量精彩样本选择默认路径。

真实服务调用需按实际模型配置、授权和预算单独执行并留证。

## 12.3 盲评设计

采用匿名、随机顺序、成对比较。

评价者只看到完成评分所需的角色卡、已知剧情和用户可见演出，不展示实验组别及内部实现方式。

| 指标 | 判断依据 |
|---|---|
| 人物辨识度 | 遮去角色名后是否仍能辨别人物 |
| 文笔自然度 | 语言、动作和叙事是否符合作者风格 |
| 潜台词 | 是否允许含蓄、矛盾、隐瞒与人物取舍 |
| 主动性 | 是否具有符合人物的想法和生活延续 |
| 连续性 | 是否记得前因、条件、改口和当前状态 |
| 群聊自然度 | 是否存在合理插话、同伴交流和留白 |
| 演出沉浸感 | 差分、语音、服饰与背景是否协调 |
| 交互等待 | 首句和点击推进是否足够及时 |

主观评分与确定性错误分别统计。

盲评者可以标记具体出戏位置和原因，保留可复查的原始评分。

## 12.4 Go / No-Go 门禁

### 确定性红线

以下项目要求固定测试集零违规，历史回归集零退化。

- 未见证信息进入群聊。
- 私密场记、思考或内部协议泄漏。
- 未发表草稿进入事实历史。
- 未完成行动误判为已完成。
- 玩家改口、撤回和否定失效。
- 群聊越权推进主线阶段。
- 未冻结阶段导致同一回复混用两张阶段卡。
- 用户锁定或删除的偏好被后台恢复。
- 崩溃恢复重复消息、丢失已发布内容或重复派发工具。
- 群聊或直聊产生并行角色占槽。
- 快速跳句后旧语音、旧立绘或旧图片覆盖当前演出。

### 质量门禁

先冻结评价量表、主要指标、重复次数和非劣效界值，再开展正式对照。

建议初值为五分制主要指标相对 A 组的非劣效界值 0.2 分。

按模型档位进行配对统计，给出均值、胜率、置信区间和典型失败样本。

人物辨识度、文笔自然度、潜台词及主动性不得存在有意义的整体退化。

样本不足以证明持平时标记为证据不足，继续保留原默认路径。

### 性能与成本门禁

以下为建议的第一版工程预算，Phase 0 实测后按模型档位冻结具体数值。

| 指标 | 建议目标 |
|---|---|
| 现场首个可见句段 P95 | 不高于 A 组，目标改善 20% |
| 首个实际播放语音 P95 | 不高于 A 组，目标改善 15% |
| 已缓存差分点击推进 | 无无关模型、网络及绘图等待 |
| 高频 SSE 空读 | 正常空闲连接移除 100ms 轮询 |
| 现场增量事件写入量 | 相对原逐 Token 持久化下降至少 70% |
| 单角色稳定上下文缓存命中 | 不低于同条件 A 组 |
| 主模型输入成本 | 动态协议和重复证据明显减少 |
| 单轮总成本 | 不超过该档位预设预算，初值为 A 组的 110% |
| 异步任务积压 | 不持续单调增长 |
| 无辅助配置 | 不增加强制模型调用 |

成本包含辅助提取、阶段复核、Embedding、记忆整理及因实验产生的重试。

无法取得供应商真实缓存统计时，单独报告可缓存前缀长度，禁止将其冒充实际缓存命中率。

### 默认路径决策

- C 组满足全部门禁时，可按已验证模型档位逐步启用。
- B 组适用于确实需要同步结果且质量收益明确的配置。
- 轻量模型出现明显提取错误或无法稳定遵守轻量协议时保留 A 组。
- 无辅助模型和不兼容自定义预设保留 A 组。
- D 组在实时演出、阶段及恢复能力未证明等价前保持实验状态。

## 12.5 工作包 7.2　可选流式 TTS

前置依赖为 Phase 2 发布边界与 Phase 3 双时钟演出。

新增统一能力声明。

```ts
interface SpeechCapabilities {
  streamingInput: boolean;
  streamingAudio: boolean;
  emotionControl: boolean;
  cancellation: boolean;
  timingMarks: boolean;
}

interface StreamingSpeechSession {
  appendPublishedText(text: string): Promise<void>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
}
```

实验要求：

- 使用实际接入服务声明的能力。
- 只向语音服务提交已发布正文。
- 第一段优先自然闭合的短句。
- 后续采用完整语义单元保持韵律。
- 支持音频缓冲清理和播放代际校验。
- 短叹词、空音频、异常过长输出与语音幻觉具有降级策略。
- 无流式能力时使用现有整段 Blob 合成接口。
- 保留点击推进和动作期间已开始语音的既有播放规则。

不将任何特定外部 TTS 模型作为基础功能的强制依赖。

## 12.6 工作包 7.3　跨演员共享前缀实验

默认沿用 Phase 1B 的演员稳定前缀。

可选实验仅在以下条件具备时开展：

- 相同供应商、模型、协议与可共享缓存范围。
- 完全相同的公共历史及见证集合。
- 公共历史不带针对某个演员的角色重写。
- 私有角色卡和历史投影可安全放入后续层。
- 工具与系统消息顺序不会破坏角色身份或协议正确性。

实验排列：

```text
全局稳定规则
  → 所有当前参与者共同见证的公共历史
  → 当前演员身份与私有背景
  → 当前接续目标及临时指令
```

比较：

- 实际缓存读取 token。
- 缓存建立成本。
- 多轮换人后的首句延迟。
- 角色辨识度。
- 私有信息隔离。
- 用户与其他角色的发言身份识别。
- 强作者风格卡的文笔保持。

任何认知隔离违规、身份显著退化或长期成本无收益，均停止实验并保留演员独立前缀。

---

# 13. 跨阶段数据库迁移规划

## 13.1 当前版本与迁移入口

角色业务库当前为 V60。

- `S/core/schema-business-base.ts:25` 的 `BUSINESS_SCHEMA_VERSION`。
- `S/core/schema-business-base.ts:27` 起的 `BUSINESS_TABLES`。
- `S/core/schema-business-migrations-v2.ts:1038～1045` 的新建数据库 SQL。
- `S/core/schema-business-migrations-v2.ts:1149～1150` 的旧版本迁移映射。
- `S/core/schema-business-verify.ts` 的 `BUSINESS_COLUMNS` 与 `BUSINESS_INDEXES`。

现有映射 `59 → BUSINESS_V60_SQL` 保持原样。

V61 新增 `60 → BUSINESS_V61_SQL`，后续按同一方式递增。

角色执行库版本位于 `S/core/schema-verify.ts:10`，目前为 V2。

群房库版本位于 `SC/room-store.ts:11`，目前为 V2。

## 13.2 版本规划表

| 阶段 | 角色业务库 | `execution.sqlite` | 群房库 | 主要内容 |
|---|---|---|---|---|
| 当前基线 | V60 | V2 | V2 | 已有场景提取任务与房间投递 |
| Phase 0 | V60 | V2 | V2 | 文档与测试基础 |
| Phase 1A | V60 | V2 | V2 | 解析、SSE、取消与选衣 |
| Phase 1B | V60 | V2 | V2 | 群聊整理触发与兼容 JSON 字段 |
| Phase 2.1～2.4 | V61 | V2 | V2 | 输出代际、发布单元、节流草稿、游标与确认 |
| Phase 2.5 | V62 | V2 | V2 | 日记写入恢复日志 |
| Phase 3 | V62 | V2 | V3 | 群聊发布单元、演出确认、生图任务、待封存操作 |
| Phase 4.1～4.3 | V63 | V2 | V3 | 经历引用、事实版本、来源与失效 |
| Phase 4.4 | V64 | V2 | V3 | 字段版本与场景待处理状态 |
| Phase 5 | V65 | V2 | V4 | 主线阶段证据候选与房间策略 |
| Phase 6.1 | V66 | V2 | V4 | 角色关注线 |
| Phase 6.2 | V67 | V2 | V4 | 后天偏好与抑制记录 |
| Phase 6.3～6.4 | V68 | V2 | V4 | 世界书激活状态与故事投影 |
| Phase 6.5～6.6 | V69 | V2 | V4 | 反思机会与主动分享候选 |
| Phase 6.7 | V69 | V2 | V5 | 群聊交互与活跃度 |
| Phase 7 | V69 | V2 | V5 | 评测和可选实验，默认无业务迁移 |

该表为基于当前 `dev-front` 的预分配计划。

如果其他专项先行占用版本，后续工作包整体顺延。禁止复用已合入的版本号，也不为空功能创建占位迁移。

## 13.3 迁移实施规则

每个业务库版本必须同时处理：

1. 增加 `BUSINESS_SCHEMA_VERSION`。
2. 增加必需表清单。
3. 追加对应新 SQL。
4. 更新新建库 SQL 拼接。
5. 更新升级映射。
6. 增加字段、索引、唯一性及部分索引谓词校验。
7. 新增迁移回归、损坏数据库与未来版本拒绝测试。
8. 核对角色导入、导出、删除及恢复路径。

不得重写 V60 或任何已发布迁移。

`SC/room-store.ts:65` 当前使用 `previous === version` 验证 `room_deliveries`。升级 V3 时需要按该表实际引入版本改为 `previous >= 2` 的相应校验，后续新增表同理。

避免因为提升当前版本号而跳过对旧版本已有结构的损坏检查。

### 迁移测试矩阵

- 空库直接创建最新版本。
- V60 真实角色库逐版本升级。
- 已具有执行中断记录、群聊镜像与待提取任务的数据库升级。
- 群房 V0、V1、V2 分别升级。
- 升级过程中异常回滚。
- 重复打开最新数据库。
- 缺少必需表、字段或索引时拒绝继续运行。
- 高于当前支持版本的数据库明确拒绝。
- 新旧检查点兼容。
- 导入导出前后权限、来源和抑制记录保持正确。

## 13.4 导入导出与数据生命周期

重点核查：

- `B/application/transfer/role-transfer-data.ts`
- `B/application/transfer/role-transfer-package.ts`
- `UT/role-transfer-package.test.ts`

新增表必须明确数据归属。

| 数据 | 导入导出策略 |
|---|---|
| 已确认长期事实及合法经历引用 | 随对应记忆模块导出并校验来源 |
| 关注线及后天偏好 | 随对应角色记忆模块处理 |
| 用户锁定与偏好抑制 | 必须保持一致，避免导入后已删除偏好复活 |
| 群聊经历 | 仅保留该角色有权取得的镜像及来源 |
| 场景字段版本 | 随合法场景快照迁移或从快照重建 |
| 草稿、客户端确认、SSE 游标 | 本机运行态，默认不导出 |
| 未完成模型任务、计时器、生图任务 | 不直接恢复为外部执行 |
| 暂存日记写入日志 | 导出前完成对账，不复制未决操作 |
| 模型凭据与内部思考 | 禁止写入新增数据结构 |

新表不能通过简单遍历所有 SQLite 表的方式自动进入角色包。

---

# 14. 共用自动化测试与验收要求

## 14.1 标准验收入口

以下命令从仓库根目录执行，使用仓库要求的 Node 24 环境。

```powershell
$env:Path = "$PWD\.tools\node-v24;$env:Path"

node --version
node scripts/verify.mjs fast --plan
node scripts/verify.mjs fast
node scripts/verify.mjs report --json
```

连续补修时可以使用：

```powershell
node scripts/verify.mjs fast --since-pass
```

提交后工作区已经干净时，通过实际改动前的提交指定比较基线。

## 14.2 后端和架构验收

```powershell
node scripts/verify.mjs fast -- architecture-boundaries
npm --prefix apps/backend run typecheck
npm --prefix apps/backend test
```

涉及迁移、执行恢复、工具副作用、群聊分库或角色生命周期时增加：

```powershell
npm --prefix apps/backend run accept:offline
```

`UT/architecture-boundaries.test.ts` 必须使用正式测试入口执行。

不得通过扩大豁免、删除循环检查、放宽类型图、隐藏运行时引用等方式使边界测试通过。

## 14.3 桌面端验收

修改渲染器逻辑、TSX、CSS 或组件时执行：

```powershell
npm --prefix apps/desktop/renderer run lint:ui
npm --prefix apps/desktop/renderer run check
npm --prefix apps/desktop/renderer test
npm --prefix apps/desktop/renderer run build
```

如果 `check` 已经包含相同输入下的 `lint:ui`，允许复用该结果。

修改设计令牌源时先执行：

```powershell
npm --prefix apps/desktop/renderer run tokens
```

禁止直接修改生成的令牌 CSS。

桌面窗口专项：

```powershell
node scripts/verify.mjs e2e --list
node scripts/verify.mjs e2e --filter group-rooms
```

其他专项按当前实际 Electron 测试清单选择。

### 桌面交互检查表

- [ ] 开发前列明用户动作、已有组件、最接近样板和窄窗变化。
- [ ] 固定选项使用 `Field` 和 `Select`。
- [ ] 可输入候选使用 `EditableCombobox`。
- [ ] 操作菜单使用 `DropdownMenu`。
- [ ] 对话框沿用现有焦点管理和 Esc 退出。
- [ ] 现场、手机、故事和聊天模式互不串状态。
- [ ] 点击、空格、Enter、快速跳句均符合当前阅读规则。
- [ ] 1440×840、1280×800、720×540 均完成检查。
- [ ] 昼夜主题与减少动态效果可用。
- [ ] 切换角色、窗口、房间和卸载后无旧媒体继续影响当前界面。

## 14.4 文档验收

```powershell
node scripts/check-docs.mjs
```

本文额外执行单行长度检查：

```powershell
node -e "const f=require('node:fs').readFileSync('docs/design/digital-life/rp-full-chain-development-plan.md','utf8');if(f.split(/\r?\n/).some(x=>x.length>800)||/file:\x2f\x2f/i.test(f))process.exit(1)"
```

要求：

- 文档索引完整。
- 仓库内路径使用相对路径或代码标记。
- 不使用本机文件 URI。
- 单行不超过 800 字符。
- `check-docs.mjs` 返回 0 错误、0 警告。
- 不将待实施方案描述为已实现结果。
- 不将自验结论描述为独立复核通过。

## 14.5 阶段收口与正式交付

常规阶段回归：

```powershell
node scripts/verify.mjs unit
```

正式离线交付：

```powershell
node scripts/verify.mjs gate
```

`gate` 已覆盖的等价检查无需重复执行。

首次失败保留证据和运行编号，按 `docs/specs/testing.md` 的复跑规则处理。

真实云模型、私有 TTS 服务、生图工作流、供应商缓存计量及干净 Windows 环境需要独立联调记录。离线门禁通过不能替代这些结果。

---

# 15. 每轮交付统一检查表

## 15.1 功能与事实

- [ ] 当前批次所有明确验收点均有自动化测试或人工验证证据。
- [ ] 与本批相关的 P0-1～P0-7 全部通过。
- [ ] 普通卡与简略卡不需要新增配置。
- [ ] 无辅助服务时基础对话正常。
- [ ] 未产生重复消息、重复记忆、重复工具操作或重复计量。
- [ ] 中断、重启、撤回、重生成及迟到结果具有明确处理。
- [ ] 用户手动修改与锁定具有最终优先权。

## 15.2 工程质量

- [ ] 无循环依赖、反向值引用及模块级可变业务单例。
- [ ] 新增服务使用窄接口和显式依赖注入。
- [ ] 中文注释准确解释业务边界与恢复理由。
- [ ] 新增错误码使用清晰英文标识。
- [ ] 数据库迁移只增加新版本。
- [ ] 角色业务库、执行库、房间库的归属明确。
- [ ] 文件、数据库、跨库投递与外部副作用具有恢复设计。
- [ ] 诊断和日志不泄露内部内容、私信与凭据。

## 15.3 测试与复核

- [ ] 定向 `fast` 通过。
- [ ] `architecture-boundaries` 通过。
- [ ] 涉及前端时 `check/test/build/lint:ui` 覆盖完整。
- [ ] 涉及存储时新建库、旧库升级与损坏检测通过。
- [ ] 涉及恢复时完成实际进程重启验证。
- [ ] `check-docs.mjs` 无错误、无警告。
- [ ] 已说明未覆盖的真实服务与环境。
- [ ] 独立复核结论已登记。
- [ ] 首次失败与补修证据保存在同一专项记录。

---

# 16. 实施期允许继续讨论的优化点

以下内容保留工程实验空间，不阻塞已经明确的 P0 修复。

| 议题 | 当前建议 | 调整依据 |
|---|---|---|
| 临时场记最大长度 | 256 Unicode 码点 | 分片测试与实际协议失败率 |
| 每日选衣前台等待 | 200ms | 冷启动体验与首句延迟 |
| 群聊记忆合并窗口 | 15 秒 | 记忆及时性与模型成本 |
| 草稿写入节流 | 100ms 或 512 单元 | SQLite 写入量与恢复开销 |
| 增量分段前瞻 | 保守稳定边界 | 中文语料与任意分片一致性 |
| 语音首句策略 | 自然闭合的短句优先 | 首句实播时间与韵律盲评 |
| 阶段等待预算 | 先保留已有 8 秒上限 | 迟到复核正确率与 Pre-TTFT |
| 场景字段冲突粒度 | 按语义原子组 | 乱序补写和人工修改回归 |
| 主模型私密信号 | 默认最少、按需启用 | 潜台词质量与协议泄漏率 |
| 关注线数量 | 直聊最多两条候选 | 重复提及与主动性盲评 |
| 世界书递归 | 默认关闭 | 预算、相关性和循环激活 |
| 群聊导演频率 | 仅竞争与开放交接时使用 | 自然度、成本和交棒延迟 |
| 跨演员缓存 | 独立实验 | 实际命中、身份稳定与权限隔离 |

涉及产品行为变化时，先明确与原有 DL 的关系，再决定是否登记新的产品决策。

---

# 17. 建议实际派发顺序

| 派发轮次 | 工作包 | 独立交付目标 |
|---|---|---|
| 第 01 轮 | 0.1～0.3 | 决策、基准与回归样本 |
| 第 02 轮 | 1A.1 | 临时场记解析与泄漏修复 |
| 第 03 轮 | 1A.2 | 直聊 SSE 事务后唤醒 |
| 第 04 轮 | 1A.3 | 自动召回完整取消链 |
| 第 05 轮 | 1A.4 | 选衣让路与执行槽保护 |
| 第 06 轮 | 1B.1 | 群聊长期记忆独立触发 |
| 第 07 轮 | 1B.2 | 群聊跨日场景边界 |
| 第 08 轮 | 1B.3 | 群聊稳定历史与缓存 |
| 第 09 轮 | 1B.4 | 语音情绪缓存与迟到标注 |
| 第 10 轮 | 2.1～2.2 | V61 发布模型与草稿双写 |
| 第 11 轮 | 2.3 | V2 SSE 游标及客户端重置 |
| 第 12 轮 | 2.4 | 中断恢复切换与旧路径回退 |
| 第 13 轮 | 2.5 | V62 日记恢复 |
| 第 14 轮 | 3.1 | 增量分段器 |
| 第 15 轮 | 3.2 | 双时钟演出 |
| 第 16 轮 | 3.3 | 首句准备并发 |
| 第 17 轮 | 3.4 | 群房 V3 流式发布与恢复 |
| 第 18 轮 | 3.4～3.5 | 异步 CG、群聊演出、投影缓存 |
| 第 19 轮 | 4.1 | V63 经历原文引用 |
| 第 20 轮 | 4.2～4.3 | 事实消歧、披露与失效 |
| 第 21 轮 | 4.4 | V64 字段级场景连续性 |
| 第 22 轮 | 5.1 | 轻量输出契约与辅助提取 |
| 第 23 轮 | 5.2 | 提示预算、去重与风格保护 |
| 第 24 轮 | 5.3 | V65、群房 V4 与 DL-269 |
| 第 25 轮 | 6.1 | V66 角色关注线 |
| 第 26 轮 | 6.2 | V67 后天偏好与 DL-271 |
| 第 27 轮 | 6.3～6.4 | V68 故事进度与世界书 |
| 第 28 轮 | 6.5～6.6 | V69 晚间反思与主动分享 |
| 第 29 轮 | 6.7 | 群房 V5 交互与导演漏斗 |
| 第 30 轮 | 7.1 | 完整盲评与分档上线裁决 |
| 第 31 轮 | 7.2～7.3 | 可选流式语音与共享前缀实验 |

上述轮次可以根据改动规模进一步拆分。单轮应具备独立测试、可观察结果与明确回退边界。

涉及多个数据库或不可逆业务事实的工作包，优先拆分为数据契约、兼容读取、正式写入、恢复验证和默认切换五个步骤。

---

# 18. 最终完成定义

本专项达到以下条件后，才可进入正式默认路径。

1. 八项 P0 修复经过真实代码回归与独立复核。
2. DL-269、DL-270、DL-271 均具备完整后端能力、必要的桌面交互和恢复测试。
3. 主模型能够优先完成角色表达，辅助提取与后台整理保持明确权限和证据边界。
4. 角色经历能够跨现场、手机、群聊和自主活动连续使用，同时保持正确的知情范围。
5. 场景账本能够处理快速追问、异步补写、用户修改与乱序结果。
6. 群聊角色能够自然接话、交锋、沉默和交还玩家。
7. 语音、立绘、换装、地点与过场图不会阻断正常阅读，重连后不产生错误演出。
8. 普通卡、简略卡、无辅助模型与低配置环境仍可直接使用。
9. 固定盲评矩阵满足质量、事实、性能和成本门禁。
10. 仓库离线门禁、必要的真实服务联调及独立验收全部完成。

**架构共识以三个原则收口。主模型负责演好人物，宿主负责维护事实与权限，后台模型负责有证据、可撤销、可纠错的长期连续性。**