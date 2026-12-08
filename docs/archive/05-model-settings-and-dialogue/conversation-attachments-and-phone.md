# 对话附件与手机聊天两阶段开发方案

2026-12-04 · 实施中。产品依据为 [DL-232、DL-233](../../161-digital-life-direction-decisions.md#dl-232-对话附件与角色读写交付)。下文的文件格式、存储方式和测试样例是实施建议。第三阶段长期玩法另行讨论。

> 2026-12-05 第一阶段的 5 个工作包完成离线自验与本机真实服务联调。DeepSeek `deepseek-flash` 与 Gemini Vertex `gemini-4-hydrogen` 均跑通识图缩放、`view_image`、PDF/CSV 阅读检索与 `deliver_file` 交付，详情见文末第一阶段实施记录。
>
> 2026-12-09 同一窗口内的现场与短信已接通，覆盖分渠道领取、收发、重试、未读、历史和主动联系。Electron 与 Vertex `gemini-3.8-flash` 的直接对话实测见[三阶段验收 §11.4](./dialogue-context-staged-cards-and-presets-plan.md#114-立绘对话与手机实景)。既有辅助窗口的数据收敛、有意跨渠道另发和暂停任务澄清仍按本专项各自追踪。

## 第一阶段　用户发送附件，角色读取并交付

| 工作包 | 用户体验与实施要点 |
| --- | --- |
| 输入与发送 | 支持拖入文件、粘贴截图、附件按钮。发送前预览、排序、移除，支持纯附件消息和文字配多份附件。导入失败的项目可重试或移除。草稿期间沿用输入状态规则，只在实际提交新消息时触发打断。 |
| 保存与引用 | 角色数据目录保存受管文件。消息记录附件顺序、稳定引用、文件名与媒体类型。用户可引用消息、单张图片或单个文件。普通发送重试复用 submissionId，已保存消息的引用与操作使用 messageId。校验附件归属，历史引用指向发送时的文件版本；旧纯文本消息继续可读。 |
| 查看图片 | 新图片随当轮输入交给支持视觉的对话模型。通用 `view_image` 按引用重看历史图或立绘，把图像附件送入工具续轮的模型请求。执行检查点保存可恢复的引用。模型不支持视觉或原图不可用时返回明确结果。 |
| 阅读与定位 | 建议先支持常见图片、TXT、Markdown、文本 PDF 与 CSV。按页、段落或表头及行号读取，长文先检索再打开；回复引用可点回对应位置。标明扫描页的实际读取能力。原文默认按来源窗口可访问，长期记忆中的提及不授予文件读取权。 |
| 角色交付 | 沿用已启用的工具和 Skill 生成产物。保存成功后才将文件卡挂到对应回复，支持预览、另存、引用及后续修改。后台任务在原请求旁显示状态，重试不得重复交付。历史支持按图片、文件和角色交付筛选。 |

复用角色外观素材读取、多模态消息适配、已有工具执行循环与窗口提交去重。附件处理结果应区分已收到、已读取和读取失败，便于角色据实回答。

**验收场景**

1. 发一张照片和一份行程 PDF，核对模型收到图像、能引用 PDF 第 2 页，点击引用定位原页。用与服饰文字描述颜色不同的立绘验证主动看图。
2. 一条消息含两张图，重启后引用第二张追问，核对模型请求里的图与原文件一致。检查重试去重、切窗隔离、不可读文件及纯文本旧消息。
3. 角色发回行程单，用户另存并引用它要求修改；历史仍可打开两个版本。分别记录离线模型请求检查、桌面交互和真实视觉模型识图结果。

## 第二阶段　手机里的短信、通知与照片

| 工作包 | 用户体验与实施要点 |
| --- | --- |
| 桌面手机 | 点击手机入口后手机放大到前景，现场对话虚化并停留在当前阅读句。焦点、输入及推进快捷键归手机；关闭后恢复原句、草稿、滚动与焦点。窄窗口优先给手机内容留足空间，动效遵循现有偏好。 |
| 消息归属 | 短信与照片在手机内收发，现场台词、动作、旁白保存在现场窗口。各自保留阅读位置、草稿与未读状态，历史搜索也按渠道展示原文。手机收起时入口可提示未读数，消息正文在打开后阅读。 |
| 手机回复生成 | 按消息渠道选择回复模式。手机固定使用对话模式，提示词只要求聊天话语，跳过现场动作、旁白、立绘及场景演出。流式首段、最终入库和历史回放均遵循[渠道展示规范](../../specs/conversation-performance-and-scene-images.md#36-面对面与手机的消息展示dl-233)。 |
| 回复与执行 | 按发起渠道投递回复，开关手机、翻图或输入草稿均不改变在途回复的目的地。有意跨渠道时执行实际发送并以成功回执更新短信串。重连与重试沿用同一消息标识，避免重复发送、重复通知。 |
| 即时衔接与记忆 | 给相关渠道的近期事件保留作者、时间、来源和消息标识，让角色在记忆整理前就能接上对话。每个事件保留一份原始证据，按现有规则归入同一角色的长期记忆；切换视图不会新建经历。 |
| 移动端适配基础 | 将渠道、短信串、附件引用和消息身份与桌面手机外观分开。未来移动端可直接显示短信串。跨设备连接、传输与同步协议留待移动端专项设计。 |

**验收场景**

1. 见面时约定稍后发地址 → 双方分开后通过手机发送定位截图 → 再次见面时问「收到了吗」。角色应能接上，两处历史各自只显示本渠道消息，记忆可追到原始短信。
2. 同一角色主动分享路线图，分别验证面对面状态投递到现场、分开状态投递到手机。手机投递成功后入口出现未读，打开手机可看原图、引用并回复。失败时不产生已送达通知。
3. 双方分开后打开手机、输入短信草稿、关闭再打开，验证草稿、键盘归属、现场原句和阅读位置。查看历史或编辑草稿与真正发送消息须分别验证。
4. 面对面启用故事预设，在手机问「你到哪了？」。验收短信「我刚到车站」可正常显示；「（她低头打字）」、心理旁白或差分标记不得进入短信气泡，包括流式首帧。切回现场、搜索历史及重启重连，检查对端原文、引用摘录与附件缩略图均未串入另一渠道。

## 已确认　一个角色的两个渠道共用同一对话窗口

每个角色与用户只有一个直接对话窗口。现场消息和手机消息写入同一个窗口，按发生顺序进入同一段对话上下文，再按渠道分别展示。实现时可在消息上记录渠道，在窗口与渠道上记录草稿、阅读位置和未读状态。工具回执与回复沿用发起消息的窗口和渠道。未来移动端可定位到同一角色窗口的手机渠道。

验收时检查现场提问、分开后的手机发送和再次见面时的追问共用同一窗口；反复开关手机或重启后，窗口数量保持一致。

## 代码对照复核（2026-12-04）

以下为实施约束与回归用例。当前结果来自源码走查；双渠道与附件链路待开发验证。

| 链路与当前依据 | 实施修正与应覆盖的回归 |
| --- | --- |
| [提交接口](../../../apps/backend/src/http/schemas.ts) 要求非空正文，现有 replyToMessageId 用于回应动态提问。[输入框](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx) 会用空输入触发故事续写。 | 单独建模普通引用与有序附件。发送条件为有正文或至少一个就绪附件；有附件时 Enter 发消息，只有现场的真正空草稿才按既有预设续写。上传暂存成功与正式发送分开，提交去重校验覆盖渠道、附件顺序、引用与正文。失败、取消、重复提交都要检查消息和文件一致性。 |
| [执行循环](../../../apps/backend/src/application/conversation/agent-graph.ts) 序列化工具回执并保存执行状态。[提示构建](../../../apps/backend/src/application/conversation/conversation-prompt-builder.ts) 按消息顺序组装正文。 | 为视觉工具保留来源和可恢复的图片引用，在真正发送模型请求时装配图像。避免原图 base64 进入文本工具回执、历史或检查点。验证断点恢复、无视觉能力、历史两图定位，以及文档中的附件文字作为资料被引用。 |
| [回复执行器](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 按窗口预设组装场景账本和差分；[提交存储](../../../apps/backend/src/storage/conversation/conversation-store.ts) 还有自动过场图入口。 | 发起时固化渠道和回复模式。手机回复、重试及后台续行都需绕开故事续写、舞台标注、现场账本写入和自动过场图。手机原文受对话模式约束；补测模型在普通文本里插入动作的情形，采用发布前校验或暂存合格片段再展示。用户原文及「我刚到车站（东门）」等自然聊天保留。 |
| [实时订阅](../../../apps/desktop/renderer/src/conversation/session-events.ts) 按窗口连接并推进游标。 | 初始快照、增量、局部回复、终态与重连按同一消息渠道分发。事件消费游标与渠道已读位置分别维护。搜索先限定渠道再分页，引用定位打开所属视图。验证手机关闭期间收到消息、现场无正文闪现、再次打开时未读准确。 |
| [上下文周期](../../../apps/backend/src/application/conversation/window-context-cycle.ts) 按窗口序号读取消息；DL-204 将末轮操作和记忆整理放行绑定在同一窗口。 | 保留窗口唯一顺序，给模型上下文、摘要与记忆证据提供渠道来源，纯附件消息也保留可查线索。文字操作资格以整个窗口的最后一轮为准，切换渠道不能重新开放旧轮。重生成需核对已实际交付的文件与跨渠道发送回执，防止重复外发。 |
| [角色包表清单](../../../apps/backend/src/application/transfer/role-transfer-data.ts) 明列消息列，[文件清单](../../../apps/backend/src/application/transfer/role-transfer-files.ts) 校验受管路径。技能产物可能仍在可变工作区。 | 交付时固定文件版本；按解析后的角色工作区或登记资产校验来源。将新增字段、附件关系和文件纳入导出、校验、恢复。覆盖导入旧包、往返新包、覆盖工作区同名文件、删除消息后其余合法引用仍可打开。 |
| [窗口接口](../../../apps/backend/src/http/routes.ts) 仍接受创建自定义窗口，桌面[对话入口](../../../apps/desktop/renderer/src/pages/Conversation.tsx) 仍可进入上次选择的窗口。 | 实施单窗口时收敛 UI、API、CLI 的直接聊天入口，定位并直接删除用户确认的唯一无用辅窗口；旧的选中项回到该角色主窗口。验证重复启动和主窗口历史。外部来源会话及内部角色互聊按原有用途识别。 |

### 已确认　按渠道分轮与执行恢复

已发送但尚未处理的“现场 A、手机 B、手机 C、现场 D”按 A → B/C → D 处理，B 与 C 可以合并。队列已有后续组时依序推进；运行中才实际发送的新消息按 DL-82 打断，保存已输出的部分及原渠道。

[执行存储](../../../apps/backend/src/storage/conversation/conversation-store.ts) 的 beginExecution 当前在同一事务里按窗口读取全部待处理消息，再按窗口批量更新领取标记。实施时查询、领取、触发消息和恢复均以选中组的消息 ID 为准。模型输入也须核对近期历史与当前触发消息，防止后续组被当前轮提前当作提问作答。测试在 A 领取后模拟重启，检查 B/C 与 D 未被误领，且续轮与失败重试保留原渠道。

### 追加复核　与来信分组相关的产品边界

- **暂停任务的澄清（待确认）。** beginExecution 在领取来信前按窗口查找可恢复任务。现场任务若在等用户选文件，手机里一句无关的问候可能被接到原任务。建议自动接回限定在原渠道；从另一渠道明确回复该任务的提问，可沿用现有任务引用关联。实施时先确定消息组再匹配任务，并检查该组内显式回复关联。
- **无来信的主动分享（已确认）。** [自主活动服务](../../../apps/backend/src/application/conversation/autonomy-service.ts) 目前只选默认窗口。实施时在同一窗口内按预设状态选择渠道。发送时固定实际渠道，后续查看消息沿用发送时的记录。
- **预设取值。** [在场与空间](../../../apps/backend/src/domain/dialogue-preset.ts) 已有在场名单与空间描述，[场景账本](../../../apps/backend/src/domain/scene-ledger.ts) 默认名单为空，缺少能区分“已分开”和“尚未记录”的双方关系字段。建议在现有预设配置中补一个“用户与角色是否面对面”条目，由窗口保存实际状态。明确见面或分开时更新，短信到达和手机开关本身不修改它。
- **缺值验收。** 分别用新角色和缺少该字段的旧预设触发首次主动联系，均应只在手机收到消息，重启后相处状态仍为未知。剧情明确见面后再次触发主动联系，应投递到面对面对话。

## 第一阶段实施记录

### 2026-12-05 输入、保存、引用与当轮送图

已在 `dev-front` 直接落地以下离线范围（`realServiceCalls=0`）：

- **存储**：业务库升至 V42，新增 `message_attachments` 表（暂存 `staged` / 已提交 `committed` / 已删除 `deleted`），按消息保存 `ordinal`、文件名、媒体类型、体积、SHA-256 与受管相对路径。文件写入角色目录 `attachments/<attachmentId>.<扩展名>`，读取时校验路径仍在 `attachments/` 根下。
- **接口**：`POST /v1/roles/:roleId/attachments`（multipart `files`，单份 32 MiB、单条 9 份、合计 96 MiB）、`GET /v1/roles/:roleId/attachments/:attachmentId`（原文件，带内容类型）、`DELETE .../:attachmentId`（仅暂存项，已发送返回 409）。提交消息接口接受 `attachmentIds` 且正文可为空，至少一项非空；提交摘要把附件顺序并入哈希，旧无附件消息仍按原正文哈希识别重复提交。
- **模型输入**：`buildMessages` 为待处理消息补充附件事实（`[附件 N：文件名（类型，媒体类型，大小）]`），纯附件消息不再成为空白轮；本轮图片附件按上限（12 张 / 64 MiB）转为 `ModelImageAttachment` 随用户消息发送，原图不进入正文、工具回执或检查点。近期历史中的附件只以文件名与类型文字出现，重看由后续 `view_image` 承担。
- **桌面**：输入区支持附件按钮、拖入与粘贴截图；发送前可预览、前后移动、移除与重试失败项。有就绪附件时正文可为空，故事续写只在真正空草稿且无附件时提供。消息内图片显示缩略图并可点击查看原图，文档与其他文件显示文件卡；`PerfRow` 与历史检索包含附件文件名。重复发送按正文、原提问与附件顺序复用 `submissionId`。
- **角色包**：附件表与文件纳入导出、校验与恢复，只导出 `committed` 行，文件摘要须与行内一致；旧包缺表时保持既有时间线指纹。

自验：后端 `typecheck` 通过；新增附件集成用例 2 项（纯附件发送与当轮送图、文本附件与暂存移除）与角色包附件导出用例通过；全量后端 962 项中 961 项通过，唯一失败为既有 `workspace-and-transfer-http.test.ts:252` 的 `stopping` 时间竞态。渲染器 `typecheck`、样式检查（46 个 CSS，违规 0）与新增单元用例通过；全量渲染器 343 项中 341 项通过，两项失败为既有 `Promise.withResolvers` 环境问题（与本次无关）。未调用真实视觉模型，识图效果待联调。

**待办**：`view_image`（含立绘主动查看与视觉能力缺失的明确结果）、文本 PDF／CSV 阅读与引用定位、角色交付文件卡（工具产物挂到回复）、历史按类型筛选。已知限制：跨角色切换或页面整体卸载后，前端仍未通过服务端暂存清单重新装载此前离开的暂存附件。

### 2026-12-05 合规对照补修与复验

对照 [§3.7](../../specs/conversation-performance-and-scene-images.md#37-对话附件与发送限制dl-232) 与上节复核要求补齐以下缺口（离线自验，待独立复核与真实视觉模型联调）：

- **检查点与多轮/记忆证据去盲区**：
  - 本轮图片 `images` 改为在 [执行器](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) `prepareModelMessages` 阶段瞬时注入，`AgentGraphRunner.saveCheckpoint` 在落库前剥离 `images`（`execution_checkpoints.state_json` 不含 Base64 图片字节）；
  - 抽取共用 `formatMessageWithAttachments` 统一格式化正文与附件事实，同步补齐 `window-context-cycle` 下一轮周期历史、滚动窗口摘要、[history_lookup／证据回查](../../../apps/backend/src/application/conversation/conversation-history.ts)、[记忆证据读取](../../../apps/backend/src/storage/memory/memory-store-types.ts)（含 `backfillEvidence` 对 V1→V42 渐进迁移建表顺序的兼容保护）与短承接自动召回中的纯附件线索。
- **提交校验与下载/事务一致性**：
  - `MessageAttachmentStore.commitStaged` 校验合集总字节上限 `96 MiB`（超限返回 `413 ATTACHMENTS_TOTAL_TOO_LARGE`），并返回真实更新后的 `ordinal`（`0..n`）；
  - `RoleStore.submitMessage` 重复提交命中与 `findMessageBySubmission` 统一附带 `attachments`；
  - 多文件 `upload` 的落盘与 `insertStaged` 收拢至同一数据库事务；附件下载响应头补充 RFC 5987 `filename*=UTF-8''...` 保留 UTF-8 文件名。
- **前端回滚、清理与重试状态**：
  - [ChatPane](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx) 配合 `use-window-session` 在提交成功前暂存已发送附件与本地预览，遇到发送被拒绝（含角色已停止或 4xx/网络失败）回滚草稿时原样恢复暂存附件而不提前释放 `previewUrl`；
  - 窗口／角色作用域变更同时跟踪 `{ roleId, windowId }`，确保切换角色时按原 `roleId` 清理遗留暂存文件；
  - 超出 `32 MiB` 单文件上限的失败条目标记 `retryable: false`，前端隐藏无效「重试」按钮。
- **本轮离线自验（Node 24，`realServiceCalls=0`）**：
  - 后端：`npm run typecheck` 通过；定向附件集成测试 `4/4` 与角色包迁移测试 `14/14`（覆盖检查点去 Base64、二轮历史／记忆／回查、`96 MiB` 合集上限、异序附件冲突 `409`、多文件事务回滚、UTF-8 `filename*=`、导入还原与篡改摘要拒绝及 V1→V42 记忆回填）；全量后端 `npm test` 通过 `964/965`（唯一失败为既有 `workspace-and-transfer-http.test.ts:252` 的 `stopping` 时间竞态，非本次修改）。
  - 桌面渲染器：`npm run check`（46 份 CSS / 0 违规、`tokens:check`、`tsc --noEmit`）通过；`npm test` **348/348** 通过（含新增前端附件策略单元测试 `3/3`）；`npm run build` 通过。
  - 文档与仓库巡检：`node scripts/check-docs.mjs` 与 `node scripts/check-repo-hygiene.mjs` 均 0 错误。

### 2026-12-05 第一阶段全包补齐（视觉缩放降级、`view_image`、文档定位、普通引用与角色交付）

在前述「输入、保存与当轮送图」基础上，补齐 DL-232 第一阶段剩余工作包与 6 项前移优化（全部完成离线实施，待桌面 Electron E2E、独立复核及真实视觉模型联调）：

- **模型视觉能力、缩放与运行期降级**：
  - [资源与模型领域结构](../../../apps/backend/src/domain/model.ts) 在模型服务配置增加可选 `vision: "supported" | "unsupported" | "unknown"`；
  - 新增 [图片准备模块](../../../apps/backend/src/application/media/image-prepare.ts)，通过按需动态 `import("sharp")` 在仅发往模型时将大图约束到最长边 `1568px`、体积 `<= 4 MiB`（不改磁盘原文件，冷启动无额外同步加载）；
  - [AgentGraphRunner](../../../apps/backend/src/application/conversation/agent-graph.ts) 在当前轮与 `view_image` 续轮执行 `vision === "unsupported"` 时剥离图片并改写文字提示；`vision === "unknown"` 首轮遇到多模态拒收错误时自动降级为纯文本重放一次；`currentModelVision` 按当前 `modelRound()` 解析值缓存，不在非模型工具步触发额外的 `resolveModel()`。
- **普通引用（与 `replyToMessageId` 解耦）与数据库 V43**：
  - 业务库升级至 **V43**（[基础结构](../../../apps/backend/src/storage/core/schema-business-base.ts)、[迁移脚本](../../../apps/backend/src/storage/core/schema-business-migrations-v2.ts) 与 [校验](../../../apps/backend/src/storage/core/schema-business-verify.ts)），新增 `message_references` 表及索引，并在 `message_attachments` 增加 `execution_id` 列；
  - 新增 [MessageReferenceStore](../../../apps/backend/src/storage/conversation/message-references.ts) 与 [领域格式器](../../../apps/backend/src/domain/message-reference.ts)，支持按消息最多 9 条普通引用（整条消息、整份附件或页码/行号/CSV 行区定位），纳入提交摘要与重复提交检查、周期历史/证据回查/记忆证据拼接，以及 [角色包导出导入](../../../apps/backend/src/application/transfer/role-transfer-package.ts)（旧包缺 `message_references` 与 `execution_id` 仍兼容导入）。
- **通用 `view_image` 工具与四协议合并**：
  - [内部工具](../../../apps/backend/src/application/conversation/agent-tools.ts) 新增 `view_image`，支持按当前窗口历史附件（`source: "attachment"`）或角色当前/指定服饰主页立绘与差分（`source: "appearance"`）重看图片；
  - [检查点](../../../apps/backend/src/application/conversation/agent-graph.ts) 与 `tool_results` 仅保存轻量的 `ViewImageReference`（零 Base64），由 `conversation-execution-runner` 在续轮 `prepareModelMessages` 瞬时注入临时 `user` 图片消息；[协议序列化](../../../apps/backend/src/model/protocol-serializers.ts) `toAnthropicMessages` 将该瞬时 `user` 图片块合法合并进紧邻的 `user (tool_result)` 轮，避免出现连续 `user` 轮。
- **TXT / Markdown / CSV / 文本 PDF 阅读检索与定位**：
  - 新增纯 Node `zlib` 文档解析模块 [attachment-reader.ts](../../../apps/backend/src/application/conversation/attachment-reader.ts)（TXT/MD 切片与关键词定位、RFC 4180 CSV 解析与表头保留、文本 PDF `FlateDecode`/`BT..ET`/`/ToUnicode` UTF-16BE CMap 分页提取与 `/Subtype /Image` 扫描页提示）及 `attachment_search`、`attachment_read` 工具（强制同窗口附件隔离，跨窗口返回 `ATTACHMENT_WINDOW_FORBIDDEN`）；
  - [附件 HTTP 路由](../../../apps/backend/src/http/message-attachment-routes.ts) 新增 `GET /v1/roles/:roleId/attachments/:attachmentId/content`（分页/行范围内容查询）与 `?download=1`（另存为附件响应头）。
- **角色交付 `deliver_file` 与桌面端界面完善**：
  - `deliver_file` 工具校验工作区安全路径后将产出暂存到角色 `attachments/`（`sender = "assistant"`，`execution_id` 绑定且同执行内按 `(executionId, sha256, fileName)` 去重），允许「只交文件、少写废话」的空正文成功回复；在 `completeExecution` 同事务提交并在 `message_completed` SSE 中带回 `attachments`；`RoleStore.listMessages` 与 HTTP 历史查询支持 `attachmentFilter`（`all | image | document | delivery`）；
  - 桌面端 [MessageAttachments](../../../apps/desktop/renderer/src/conversation/MessageAttachments.tsx)、[HistoryPanel](../../../apps/desktop/renderer/src/conversation/HistoryPanel.tsx)、[ChatPane](../../../apps/desktop/renderer/src/conversation/ChatPane.tsx)、[Conversation](../../../apps/desktop/renderer/src/pages/Conversation.tsx) 等实现引用气泡条、点击跳回原消息/打开定位切片、文档/PDF 分页阅读弹窗、另存为（`?download=1`）、发送失败引用回滚与历史四类筛选标签（「全部 / 图片 / 文档与文件 / 角色交付」）。
- **本轮离线自验（Node 24，`realServiceCalls=0`）**：
  - 后端：`npm run typecheck` 通过；定向第一阶段测试组（`conversation-attachments.test.ts` 7/7、`memory-formation.test.ts` 23/23、`role-transfer-package.test.ts` 14/14，覆盖视觉缩放与降级、`view_image` 历史与立绘重看及 Anthropic 合并、PDF/CSV/TXT 检索与扫描页提示、跨窗口隔离 `ATTACHMENT_WINDOW_FORBIDDEN`、普通引用、`deliver_file` 去重与历史筛选及 V43 往返/旧包兼容）**44/44** 全过；全量后端 `npm test` 通过 **966/968**（余 2 项为 `preset-assistant-outfits.test.ts:884` 与既有 `workspace-and-transfer-http.test.ts:252`，均在未等待未结后台执行退出时同步触发 `requestStop` 而停留 `stopping` 的时间竞态，未动该两项既有测试）。
  - 桌面渲染器与壳：`renderer npm run check`（46 CSS / 0 违规、`tokens:check`、`tsc --noEmit`）通过、`npm test` **351/351** 通过（新增筛选、URL/引用标签、纯交付展示等单测）、`npm run build` 通过；桌面壳单测 **40/40** 通过。
  - 待办与边界：第二阶段（手机渠道独立消息气泡、独立聊天面板、共用上下文与防重、多渠道切换提示与已读回执）尚未开工，桌面界面 Electron E2E 待补充。

### 2026-12-05 本机配置真实模型联调（DeepSeek 与 Gemini Vertex）与问题修复

使用本机 `.nowadays-desktop` 已有配置经由 Electron `safeStorage` 内存解密凭证、隔离快照启动独立后端端口进行真实多模态全链路联调（`vision` 均未单独预设，保持默认 `"unknown"` 协商态）：

- **联调捕获并修复的真实缺陷（3 项）**：
  1. `attachToolViewImages`（[执行器](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L1873-L1890)）：未解包 `toolResultMessage` 的 `{ status, result }` 外壳，导致真实模型调用 `view_image` 后未提取 `view_image_ref`、图片像素未注入续轮；
  2. `selectAgentContext`（[上下文选择器](../../../apps/backend/src/application/conversation/agent-context.ts#L499-L558)）：把紧跟在 `tool` 结果之后、仅供本轮 `view_image` 使用的瞬时 `currentAppRequest` 图片载体当成新一轮用户发言，顺带剥离活跃的 `assistant(toolCalls)` 并把 `view_image` 结果折算成历史事实文本；
  3. `toGoogleGeminiContents`（[google-gemini.ts](../../../apps/backend/src/model/google-gemini.ts#L579-L600)）：`pushParts("user")` 把 `view_image` 携带的 `inlineData` 与 `text` 合并进紧邻的 `functionResponse` 轮，Vertex AI 返回 `400 INVALID_ARGUMENT`；修复为 `functionResponse` 与普通 `user` / 图片块各自独立成轮。
- **双模型真实联调实测留证**：
  - **DeepSeek（`openai-chat`，`deepseek-flash`）**：`1920x1200` 超大图缩放识图准确识别红底/白圆/深蓝方；`view_image` 多轮成功查看历史附件 `clue-green.png`（绿底黄三角）与角色常服立绘 `home.png`（蓝底紫菱形）；PDF 第 2 页与 CSV 精确命中 `BRONZE-KEY-742`、`8850 coins` 及 `alpha, clear`；并在首次运行验证工作区成品直接 `deliver_file` 与 `?download=1` 下载（98 字节）；检查点含 Base64 为 `false`。
  - **Gemini Vertex（`google-gemini`，`gemini-4-hydrogen`）**：`1920x1200` 大图识图准确识别红/白/深蓝；修复分轮后 `view_image` 续轮准确描述绿底黄三角与亮蓝底紫菱形；PDF 第 2 页检索、CSV 读取、`references` 携带及 `deliver_file` 交付 `vault-summary.md`（`?attachmentFilter=delivery` 数量 1、`?download=1` 响应 200）全部通过；检查点含 Base64 为 `false`。
- **末次代码修改后离线复验（Node 24）**：
  - 后端 `npm run typecheck` 通过；定向回归（`conversation-attachments` 7/7、`memory-formation` 23/23、`role-transfer-package` 14/14、`google-gemini` 11/11、`model-protocols` 17/17）**72/72** 全部通过（补充了最终 `assistant` 回复正文校验与 Vertex 分轮结构断言）。
  - 全量后端 `npm test`：**966/968** 通过（余 2 项为前述既有时间竞态 `preset-assistant-outfits.test.ts:884` 与 `workspace-and-transfer-http.test.ts:252`）。

### 2026-12-05 连接时自动探测识图能力（无需用户手动配置）

应用户确认（测试连接时自动探测图片能力，暂不考虑视频），补齐“测试连接即自动探测、随模型与配置指纹自动失效”的持久化链路：

- **脱敏与识图拒收分类**：抽取公共 [isVisionUnsupportedText / isVisionUnsupportedError](../../../apps/backend/src/domain/model.ts) 并嵌入 [protocols.ts](../../../apps/backend/src/model/protocols.ts)（HTTP 400/415/422）及 [anthropic-stream.ts](../../../apps/backend/src/model/anthropic-stream.ts)、[google-gemini.ts](../../../apps/backend/src/model/google-gemini.ts)、[openai-responses-stream.ts](../../../apps/backend/src/model/openai-responses-stream.ts) 异常帧读取；在继续保持上游原始报错不落盘/不泄密的同时标注安全字段 `visionUnsupported: true`。
- **应用库 V19 与按模型持久化缓存**：[schema-app.ts](../../../apps/backend/src/storage/core/schema-app.ts) 升至 **V19** 新增 `model_test_capabilities`（外键级联 `model_test_calls`，保持既有表列不变）；[ModelService.runTest](../../../apps/backend/src/application/resources/model-service.ts) 在连接测试时使用 `32×32` 最小单色 PNG 与 `"ping"` 一同送出，支持图片则一次请求直接返回 `ok: true, vision: "supported"`，遇到明确拒收图片的模型则自动退回纯文本 `"ping"` 并记为 `ok: true, vision: "unsupported"`；[ModelBindingResolver](../../../apps/backend/src/application/resources/model-binding-resolver.ts) 按 `(resourceId, modelName, fingerprint)` 自动注入有效 `vision`（更改模型、地址、协议或轮换密钥后旧缓存自动失效，支持草稿 `draftTestCallId` 关联）。
- **桌面设置回显**：[model-picker.ts](../../../apps/desktop/renderer/src/components/model/model-picker.ts) 与 [ResourceDetailSection.tsx](../../../apps/desktop/renderer/src/components/config/ResourceDetailSection.tsx) 在测试连接文案及「模型」摘要胶囊展示 `支持图片` / `不支持图片`，无需任何人工开关。
- **本轮离线 + 真实服务验证（Node 24）**：
  - 真实连接测试探针：本机 **DeepSeek（`deepseek-flash`）**、`Gemini Vertex（gemini-4-hydrogen`, `global` 入口）与 **opencode go（`deepseek-v4.1-flash`）** 均直接自动测得 `ok: true, vision: "supported", stale: false`。
  - 离线复验：后端 `npm run typecheck` 通过；模型/协议/存储/设置/附件/用量 7 组定向测试 **82/82** 全过；全量后端 **967/969**（余 2 项为前述既有时间竞态 `preset-assistant-outfits.test.ts:884` 与 `workspace-and-transfer-http.test.ts:252`）；渲染器 `check`（46 CSS / 0 违规）+ **351/351** + `npm run build` 全部通过。
