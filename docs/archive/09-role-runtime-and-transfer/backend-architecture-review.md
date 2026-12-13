# Nowadays 后端架构审查与收敛方案

2026-12-12 · 基线 `ac04df2` · 仅覆盖 `apps/backend` 与 `apps/pi-mcp`。第 1 至 7 节保留实施前的审查和候选接口。用户确认的职责边界见 [DL-257](../../digital-life-direction-decisions.md#dl-257-角色运行时与-agent-决策执行器的分工)，六个批次的实际变动与验证见第 8 节。

**建议继续用模块化单体。由 Nowadays 决定任务何时能执行、能否恢复、结果是否生效。把模型与工具之间的一轮决策做成可替换的执行接口。** 当前用自研循环，Pi 负责工程。若希望 Pi 最终驱动角色决策，先通过这个接口对照试验 Pi 的底层循环。导入、配置、媒体等业务只实现一次，HTTP、CLI 和角色工具通过各自的入口调用它们。

最值得先改的两处是**同一委托只有一处决定结束，同一写入只有一处负责提交**。本次已在临时库复现任务在重启后提前结束，以及整卡导入返回错误后角色设定已被修改。替换模型循环本身解决不了这两个问题。

## 1. 当前实现和依赖

按职责分 13 个专项审查。主进程复查关键调用点、读写顺序和测试，并用真实后端、隔离库、脚本模型和本地工具交叉验证。文中“复现”指主进程独立运行过的场景。“专项样例”指专项审查的本地样例，主进程已核对源码。“静态”表示从代码发现的风险，实际发生条件还需用例验证。

### 1.1 谁在执行任务

| 路径 | 代码中的调用关系 | 目前谁决定结束 |
| --- | --- | --- |
| 直聊、段间续行、自主活动 | [调度器](../../../apps/backend/src/application/conversation/conversation-scheduler.ts#L996)调用  [runExecution](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L817)，装配上下文、资源与工具，执行 [AgentGraphRunner](../../../apps/backend/src/application/conversation/agent-graph.ts#L291) | 角色给出意图，执行器结合等待、轮次和熔断提交决定。重启另有一套落实逻辑 |
| 群聊 | [房间导演与发言](../../../apps/backend/src/application/conversation/group-rooms.ts#L680)经 [bootstrap](../../../apps/backend/src/bootstrap/app.ts#L742) 到 [runRoomActor](../../../apps/backend/src/application/conversation/room-actor.ts#L160)，也用同一节点循环 | 发言器另建任务并在 `finally` 里按发言成功与否结束。上轮已复现暂停被覆盖、派工把房间号当作窗口号 |
| 普通工具与制卡 | [工具目录](../../../apps/backend/src/application/conversation/agent-tools.ts#L104)按绑定加载。脚本与外部工具可转后台。[制卡复核](../../../apps/backend/src/application/conversation/material-review-flow.ts#L85)在工具内部多次调用隔离模型 | 制卡服务负责稿次、退修和签审。节点循环还要识别制作动作才能建任务 |
| 工程 | [ManagedPi](../../../apps/backend/src/mcp/managed-pi.ts#L83)校验父任务并分配模型、租约和目录。[MCP 服务](../../../apps/pi-mcp/src/server.mjs#L32)派生[编码会话](../../../apps/pi-mcp/src/worker.mjs#L157)，终态回到[工程表](../../../apps/backend/src/storage/conversation/engineering-jobs.ts#L49) | 工程只能结束自己的 `jobId`。主角色决定是否发布，三种来源汇入 [ExtensionHost](../../../apps/backend/src/application/extensions/extension-host.ts#L279) |
| 手动业务操作 | 例如[直接整卡导入](../../../apps/backend/src/http/routes.ts#L418)与[模块导入](../../../apps/backend/src/application/transfer/role-transfer-service.ts#L111)可完全不启动对话模型 | 由各入口背后的服务决定写入和回滚。这里需要统一业务用例，无需给每次点击创建对话任务 |

**角色任务、单段执行、工程、已生效版本是四个不同事实。** 同一个 `taskId` 可有多段 `executionId`，每段可有多次模型和工具调用，开发步骤还可以产生多个 `jobId`。工程完成、发言结束和候选版本可加载，各自只能证明其负责的部分。

### 1.2 规模和依赖的实测

以 Git 跟踪的两个 `src` 为范围，使用项目 TypeScript 语法树读取源文件。行数含注释与空行，忽略文件末尾空白。相对路径按源文件去重，排除明确的纯类型导入。未分析注入回调、动态拼接路径、第三方包内部依赖及进程间调用。因此依赖环的计数仅适用于这张静态图。

| 范围 | 结果 | 解读 |
| --- | --- | --- |
| 主后端 | 259 个文件，99,730 行，982 对本地值依赖。25 个文件至少 1,000 行，7 个至少 2,000 行 | 先找持有多项业务决定的函数。行数只用来定位 |
| Pi 子包 | 6 个文件，461 行，不含 SDK | 自身主要负责 MCP 协议、工作进程与 SDK 接入，角色业务在主后端 |
| 领域层 | `domain/` 39 个文件，在上述值依赖中没有向其他项目目录的反向导入 | 可以继续承载纯规则。已有 [ModelPort](../../../apps/backend/src/domain/model.ts#L198)、场景规划和生成接口、[导出注册表](../../../apps/backend/src/application/transfer/role-module-export-content.ts#L140)，项目已有可沿用的设计模式 |
| 值依赖环 | 一组，`ConversationStore ↔ SceneImageStore` | [回复提交](../../../apps/backend/src/storage/conversation/conversation-store.ts#L2638)创建图片任务，[图任务](../../../apps/backend/src/storage/media/scene-image-store.ts#L631)又构造对话仓库写流事件。可抽取接受当前数据库连接的事件写入函数 |
| 加上纯类型引用 | 共 9 组多文件强连通分量，最大一组 17 个文件 | 类型耦合主要影响接口修改范围，不等于 9 处运行故障 |

[registerApiRoutes](../../../apps/backend/src/http/routes.ts#L182) 跨 1,661 行，[runExecution](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L111) 跨 1,516 行，[createAdminTools](../../../apps/backend/src/application/role/admin-tools.ts#L83) 跨 1,159 行。三个入口都在决定业务如何执行，这比文件大小更值得处理。[assembleBackendApp](../../../apps/backend/src/bootstrap/app.ts#L175) 已有集中装配的基础，保持显式注入，按业务拆出组装函数即可。

## 2. 是否用 Pi 作为主链路

当前实现与 [DL-06](../../digital-life-direction-decisions.md#dl-06-agent-核心采用-nowadays-自有-typescript-节点循环)、DL-195、DL-201 一致。主循环在 `model → tools → model / closing → done` 之间切换，每个节点后写[执行检查点](../../../apps/backend/src/storage/conversation/checkpoint-store.ts#L19)。Pi 只作为受托管工程引擎，使用独立工程模型池。这里要区分两个不同的 Pi 接口。

| 方案 | 可获得的能力 | 还需由 Nowadays 负责的工作 | 建议 |
| --- | --- | --- | --- |
| 自研节点循环 + Pi 工程助手 | 保留当前模型协议、流式演出、任务恢复和工程隔离 | 从长函数中移出渠道规则和业务提交，减小主循环 | 作为本轮基线 |
| 引入 `pi-agent-core` 的 `runAgentLoop` | 复用模型与工具轮次、事件和工具钩子，可注入自有流 | 适配消息、上下文缓存、模型续轮、逐项授权、暂停、后台回执、检查点和计量 | 值得做可撤销的单独试验。若净减少长期维护逻辑且行为等价，再讨论替换 |
| 直接使用现有 `pi-coding-agent` 工程会话承载所有角色 | 现成编码工具、工程目录和会话管理 | 必须解除工程席位与模型池假设，重新接上对话、记忆、业务提交和执行恢复，仍须单独限制工程权限 | 保留在开发任务中。普通聊天无需依赖工程开关或工程池 |

### 2.1 在当前安装版本上做的对照

使用[锁文件](../../../apps/pi-mcp/package-lock.json#L416)中的 `@earendil-works/pi-agent-core@1.6.1`，直接运行包内 `dist/agent-loop.js` 的公开循环函数。测试用脚本流一次返回 `pause` 和 `write`，前者模拟返回 `terminate: true`，后者只向内存列表登记。三组都指定串行，无真实写入或外部模型费用。

| 对照 | 实际进入工具 | 调用脚本模型次数 |
| --- | --- | --- |
| 只让暂停工具返回终止 | 暂停、写入 | 2 |
| 再加 `beforeToolCall`，发现已经暂停就阻止后续动作 | 仅暂停 | 2 |
| 再加 `finishTurn`，把控制权交还宿主 | 仅暂停 | 1 |

最后一组能拦住同批写入，宿主仍需按 DL-158 决定是否再生成一条仅含澄清的回复。另测模型已经给出工具请求、工具还没有执行时的恢复。向 `runAgentLoopContinue` 传入末项为 `assistant` 的记录，三组都拒绝续跑。当前 SDK 的 `agent-loop.js` 第 64～76、184～189、372～408、462～463 行解释了这些结果。这是对现有版本接口的局部实验，不能推断完整适配后的性能。

**如果最终选 Pi 作为角色的推理内核**，只替换下图的决策执行器。测试时复用宿主的 `ModelPort` 和工具派发入口，串行执行有依赖的动作。先消费检查点中已决定的工具批次，对已派发操作按回执去重，再从真实工具结果接回。禁止为了满足接口而伪造回执。不得在自研模型循环每轮内再启动一个完整的 Pi 会话。

试验只跑隔离数据。相同脚本对照新消息打断、同批暂停、慢工具、取消、模型换绑、已完成检查点零重调、暂停期间收到回执、用量与演出顺序。若需要长期维护两套调度和恢复语义，或出现多写一次、漏收任务、重复扣费，就保留原循环。替换主循环前须单独确认 DL-06 的修订。

## 3. 建议的层级与依赖方向

下图是目标结构。以业务模块组织代码，每个模块对外暴露少量用例。图中箭头表示调用，底层实现由 `bootstrap` 注入。无须迁移数据库、改用微服务或引入容器框架。

```mermaid
flowchart TB
  Talk["直聊 · 群聊 · 自主唤醒"] --> Host["角色运行时<br/>排队、任务状态、恢复、交付"]
  Host --> Engine["决策执行器<br/>现用 AgentGraphRunner，可试验 Pi Core"]
  Engine --> Model["模型调用接口<br/>路由、流、终态、计量"]
  Engine --> Tools["工具派发<br/>身份、授权、回执"]
  UI["HTTP · CLI<br/>用户直接操作"] --> UC
  Tools --> UC["业务用例<br/>材料、角色、设置、对话、记忆、媒体、扩展"]
  Tools --> External["Skill 读取与脚本 · 外部 MCP · Pi 工程"]
  External -.结果回原任务.-> Host
  UC --> Rules["各业务自己的校验、计划和提交规则"]
  UC --> IO["存储与外部服务接口"]
  UC --> Model
  IO --> Adapters["角色库 · 应用库 · 文件 · 服务适配器"]
```

### 3.1 谁可以做决定

| 单一职责 | 从何处提取 | 对外承诺 |
| --- | --- | --- |
| 角色任务生命周期 `TaskLifecycle` | 调度器、执行器、群聊发言结束、任务控制、重启恢复 | 接收来源、决定和回执。统一校验任务、步骤、等待条件和旧版本。只有这一处能决定是否结束或再次排队。沿用 DL-256 的[统一任务设计](./agent-task-orchestration.md) |
| 决策执行 `TurnEngine` | 以现有 `AgentGraphRunner` 为第一个实现 | 运行一段角色决策，接收上下文、模型、工具、取消信号和检查点读写接口，返回回复与任务意图。保持一个实际驱动模型和工具轮次的循环。宿主负责领取、恢复与最终提交 |
| 工具派发 `ToolDispatcher` | `agent-tools`、工程代理和内部工具协议 | 工具清单只声明身份、所需授权、输入、是否需任务和查证方式。宿主逐项复查，生成稳定调用号，写入派发与结果记录。业务失败由用例说明 |
| 业务用例 | `routes`、`admin-tools`、`material-tool` 和各服务中重复的执行流程 | 校验操作者对目标的权限和预期版本，决定如何预检、提交、补偿、回读。入口仅解码参数、提供可信身份并转换结果。UI 和主角色在相同授权及输入下应得到同一业务结果 |
| 纯规则、存储和外部协议 | 保留 `domain`、`storage`、`model`、`mcp` 的可复用部分 | 纯函数负责演出计划、冲突解决、预算裁选等。存储接口表达具体写入和并发条件。协议差异留在适配器内，调用方不重新猜测终态 |

**两个独立入口可以复用一个动作。** 用户手动改模型配置，由 HTTP 取得操作者，调用设置用例并返回结果。用户请主角色修改，由角色选择工具，派发器检查管理权限，调用同一用例，再把结果交还原任务。两条路径共用依赖复验和实际写入。只有后者需要考虑模型是否继续、是否回复用户。凭据可见范围、停机授权和用户确认仍按入口区分。

**落地时从函数和小接口开始。** 在现目录中按职责提取，例如 `application/conversation/task-lifecycle.ts`、`application/transfer/import-handlers.ts`。每次迁移一个有两处真实调用的行为，第二处接通后删除旧实现。共用算法用纯函数，固定流程加可变步骤用组合策略，协议差异用适配器，状态变化用显式状态机。避免新增全局服务定位器、通用仓库基类和全局事件总线。SQLite 的条件更新与事务仍要写清楚。

### 3.2 一条委托如何经过上述层级

以“主角色先生成角色卡和配套世界书，再按我确认的内容导入”为例。

1. **接单**。直聊、群聊或自主活动提供受信来源。来源使用带类型的窗口、房间或活动引用，避免把 `roomId` 填入引用窗口的外键。角色只在需要时建立任务，沿用现有角色串行决策和可并行的后台工作。
2. **执行**。同一任务可有多段决策。一个工具调用有自己的调用号，离线审稿有独立模型上下文，工程有自己的工程号。读取 Skill、列出 MCP 工具、普通查询不会隐式启动另一套 Agent。对外写入前记录目标、版本和调用标识。
3. **接回**。后台结果带原任务、步骤、尝试和候选摘要。只允许匹配当前等待条件的回执唤醒一次。已取消、过期或旧版结果保留记录。已派发但结果未知的写操作先查证，不自动重放。
4. **复核和导入**。材料模块按原方案负责逐卡退修、整套复核、试演与发行。用户确认的是具体预览版本。主角色与手动导入走同一提交逻辑，确认前文件变化或角色被改写则重新预检。
5. **交付**。只有本次要求的产物和确认结果齐备才可以报告目标达成。若目标止于交付文件，就以实际文件和签审结果为准。发言结束仅释放当前话轮。失败补答读取原回执，不重新导入。

## 4. 用导入做第一个业务样板

### 4.1 现有路径到底重复在哪里

| 路径 | 已有能力与分歧 | 处理 |
| --- | --- | --- |
| [直接整卡](../../../apps/backend/src/application/role/role-card-service.ts#L321) | 已有角色先改定义，再合并世界书，再处理外观。其[同名逻辑](../../../apps/backend/src/application/role/role-card-service.ts#L89)与模块导入不同 | 保留外部参数和返回结构。将准备结果转成同一批材料，调用统一提交。兼容原来的名称、简介、旧字段清理、阶段补判取消和更换当前服饰主图行为 |
| [按模块导入](../../../apps/backend/src/application/transfer/role-module-import.ts#L158) | 已有来源摘要、时效、选项、草稿、停机要求、预检和去重。[应用端](../../../apps/backend/src/application/transfer/role-module-import-apply.ts#L291)已有写入次序、角色库事务、文件与模板清理 | 在 `RoleModuleImporter` 和 `RoleModuleImportApply` 中演进。复用现有 [planBooks](../../../apps/backend/src/application/transfer/role-module-import-apply.ts#L83) 处理跳过、改名、保留本地 ID 替换 |
| [主角色发行物导入](../../../apps/backend/src/application/conversation/material-tool.ts#L192) | 已复用模块路径，还要查用户真实确认、发行版本与落库凭据 | 保留确认与凭据。回执指向同一次提交，聊天侧不再解释一遍导入规则 |
| [追加阶段](../../../apps/backend/src/application/role/role-stage-append.ts#L16)、[外观](../../../apps/backend/src/application/media/appearance-service.ts#L94) | 阶段追加已有共用函数。外观单项导入会报重名，包内导入可以自动更名 | 复用解析、校验和写入。追加阶段、替换整卡、换主图、新增服饰保留独立动作与明确冲突策略 |
| [完整时间线迁移](../../../apps/backend/src/application/transfer/role-transfer-service.ts#L263) | 涉及身份、分叉历史、凭据映射、目录替换和崩溃恢复 | CLI 与 HTTP 统一目标状态判定和应用规则。独立保留迁移用例。禁止通过普通材料导入覆盖已有角色的经历 |

**复现 A，失败后留下半次写入。** 临时角色原有 16 本无配图世界书。经真实 HTTP 调用 `POST /v1/roles/:roleId/import-card`，附带第 17 本无图书。接口返回 400 `WORLDBOOK_IMAGE_LIMIT`。书库仍为 16 本、修订 1，角色名称已经改变，定义修订从 1 变成 2。[数量上限](../../../apps/backend/src/domain/worldbook.ts#L6)与[保存时通用错误](../../../apps/backend/src/storage/role/worldbook-store.ts#L58)还导致错误提示指向图片。同名样本返回 200，第一本书的 ID 从 `sample0` 变成 `replacement`。建议优先把合并后的总量、冲突和外观准备放到写入之前，角色库写入使用同一事务。数量和媒体错误要分别报告。

**复现 B，预览与保存名称不同。** 子目录文件 `sub/quiet.json` 未提供预设名称，[列表与详情](../../../apps/backend/src/application/transfer/role-module-import-source.ts#L325)显示 `quiet`，而[保存](../../../apps/backend/src/application/transfer/role-module-import-apply.ts#L306)再用相对路径解析，得到 `sub/quiet`。应分离展示名、文件来源与稳定标识。确认时可重读和比对文件，必须通过相同规则得到相同计划。

**复现 C，迁移预检可选，两种确认都失败。** 在两套隔离安装间迁移成功，随后对目标角色真实执行 `DELETE …?keepHistory=1`。同一包再次 HTTP 预检返回 200、`registered=false`、`requiresChoice=true`。分别重新预检并选 `local` 和 `package` 均返回 404 `ROLE_NOT_FOUND`。原因是[确认处](../../../apps/backend/src/application/transfer/role-transfer-service.ts#L275)把仅有历史目录的角色送进[要求存在索引的守卫](../../../apps/backend/src/application/role/role-activity-service.ts#L187)。[同步迁移测试](../../../apps/backend/tests/integration/role-transfer.test.ts#L321)已支持这两种选择。将目标分成已登记、仅历史、全新、待删或未就绪。仅历史也要串行保护目录和复验令牌，不能简单移除守卫。

### 4.2 接口设计

把变化拆成三项，分别是**来源格式**（整卡、PNG、散件目录、标准包、已签审作品）、**内容种类**（卡、世界书、预设、服饰等）和**应用动作**（新建、替换、追加、绑定、仅更新草稿）。一种来源能含多种内容，一种内容也可有多种动作。若每个组合都派生一个类，会重复实现批量校验和写入顺序。可以仿照[已有的八类导出注册表](../../../apps/backend/src/application/transfer/role-module-export-content.ts#L140)按内容注册处理器。

以下 TypeScript 仅描述接口，类型名供讨论。处理器可以用普通对象实现，也可用 `implements`。编排只保留一份。

```ts
type MaterialMap = {
  card:       { value: StageCardSet, change: CardChange }
  worldbooks: { value: Worldbook,    change: BookChange }
  presets:    { value: Preset,       change: PresetChange }
  // 服饰、声音、记忆、对话、日记按需要补齐
}

type ImportHandler<K extends keyof MaterialMap> = {
  normalize(input: SourceItem<K>): Promise<MaterialMap[K]["value"]>
  plan(value: MaterialMap[K]["value"], target: Readonly<TargetSnapshot>,
       options: OptionsFor<K>): MaterialMap[K]["change"]
  describe(change: MaterialMap[K]["change"]): PreviewItem
}

type ImportHandlers = { [K in keyof MaterialMap]: ImportHandler<K> }
```

1. **读取**。格式适配器输出有来源的条目。未选中的材料按需解析，保留局部导入能力。规范化值和预览共用名称推导、媒体校验、默认阶段与警告。保留源文件摘要，禁止让任意外部文件决定调用权限。
2. **计划**。协调器按依赖顺序处理条目，每次将变更折入内存中的目标快照，使同一个包内两本同名书也能冲突。公共层核验合并后的总数、引用、依赖、目标版本和动作合法性。只改草稿时只返回草稿差异。冲突未解决时不生成可提交的令牌。
3. **确认**。检查调用者、选择、用户确认、过期时间和目标修订。对重读来源使用同一个规范化函数并核对摘要。同一次确认用同一操作号，不以文件哈希去重用户主动发起的第二次导入。旧接口的默认冲突策略要显式保留，若要统一为必须预览后选择，应作为行为变化另行确认。
4. **提交**。由协调器取得一次必要的写租约。各模块只贡献类型化写入动作，禁止自行提交外围事务、发事件或启动角色。共用角色库连接写入定义、世界书、绑定和提交凭据。新角色沿用 `beforeReady` 再对外可见。更新已有角色保留角色 ID、原经历和未选择的设定。
5. **失败与恢复**。文件预先暂存，应用库模板与角色库之间保留可恢复的操作记录。异常时只清理本次新建且未被引用的对象。重启按提交凭据补发事件或补偿。跨文件与多库不承诺单个 SQLite 事务的原子性。进程内预览去重与重启后的已提交回读分别验收。

**验收样板**。拿同一份“整卡 + 世界书 + 预设”分别经手动、历史整卡接口适用的子集和主角色路径运行。在相同动作、授权与冲突策略下，核对预览、变更、回读、错误和修订号。再测第 17 本书、同名替换、子目录默认名、只追加阶段、文件被换、同一确认重试、应用库写完后进程退出。成功只生效一次，失败后旧定义与可见素材保持一致。

## 5. 其余专项的收敛清单

13 个专项分别是 Pi 与主循环、材料导入、工具、模型接入、自主调度、对话上下文、演出、记忆投影、媒体任务、管理设置、角色生命周期、创作验收、存储与恢复。前两项见第 2、4 节。以下按问题发生的位置合并其余结果。每项都列出应共用的部分、需要保留的差异和最小回归场景。

### 5.1 任务、调度和存储

**重启后续行丢失〔复现〕**。[回复提交](../../../apps/backend/src/storage/conversation/conversation-store.ts#L2486)保存决定，[执行器](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L1283)稍后排队。[读取函数](../../../apps/backend/src/storage/conversation/conversation-store.ts#L3861)只识别暂停和结束，[恢复器](../../../apps/backend/src/application/conversation/conversation-recovery.ts#L329)会把空决定按默认完成处理。用真实任务调用 `task_control(continue)`，只在排队点拦截内存回调模拟中断。关库前任务为 `active`，当前执行已完成，原始决定为 `continue`，读取却是 `null`。重启后任务变成“回复完成”，第二段模型调用 0 次。

- 共用有版本的决定编解码和状态转换。区分历史记录确实无决定、已知的继续决定、无法解码的记录。后者保留诊断并核查，不能当作成功。
- 决定与待续行事实要能同步落地。优先从既有记录可靠推导待办，以任务、上段执行和决定版本条件领取。若需额外记录，和决定在同一库同一事务写入，内存通知只加速。跨库通过持久凭据和幂等消费衔接。
- 测试在提交前、提交后未排队、排队后未领取、领取后未回复四处打断。重启两次仍只续接一次，已完成调用不重发，暂停和取消不被唤醒。

**多个唤醒来源〔静态〕**。[日程与预算](../../../apps/backend/src/storage/conversation/autonomy-store.ts#L1221)按任务恢复，[工程领取](../../../apps/backend/src/application/conversation/conversation-scheduler.ts#L698)会核对等待条件。[同渠道批量收信](../../../apps/backend/src/storage/conversation/conversation-store.ts#L923)与[只取最早的任务答复](../../../apps/backend/src/storage/conversation/task-reply-requests.ts#L502)组合后，同一窗口同时答复两个任务可能只接回一个。应按来源锚点分批，统一校验等待原因、版本和当前状态，沿用现有调度优先级。用“旧日程到达时任务已转等工程”和“两条不同任务的答复同时排队后重启”检验。保留角色互聊双库镜像、共玩临时性、反思领取时才记账及各自预算耗尽规则。

**存储边界〔静态〕**。把 [ConversationStore](../../../apps/backend/src/storage/conversation/conversation-store.ts#L2605) 的任务决定、消息提交、流事件和查询投影逐步分离。先抽出接收当前 `db` 与 `roleId` 的 `appendStreamEvent`，让媒体库与会话库都调用它，移除第 1 节的双向构造。保持消息、段落、演出状态与 `message_completed` 的事务和顺序。补测同一事务回滚后不可见事件、生成图片晚到时能准确回放对应消息。一次提交保留一个事务拥有者，避免拆文件后每个子仓库单独提交。

### 5.2 MCP、Skill、扩展与模型

**工具身份冲突〔复现〕**。让两个本地 MCP 服务“甲服务”和“乙服务”各自暴露 `echo`。在[角色目录](../../../apps/backend/src/application/conversation/agent-tools.ts#L243)里，两者的显示名经[字符清洗](../../../apps/backend/src/application/conversation/agent-tools.ts#L1810)和[资源内序号拼接](../../../apps/backend/src/application/conversation/agent-tools.ts#L1644)都成了 `mcp___0_echo`。[工具表](../../../apps/backend/src/application/conversation/agent-graph.ts#L1687)按名字覆盖。本次按两条目录项依次请求乙、甲，实际回执均来自甲。覆盖方向取决于装载次序。若换成能写入的工具，就有选错服务的风险。

1. 目录构造复用[工程代理](../../../apps/backend/src/mcp/tool-proxy.ts#L29)按资源 ID 和原工具名生成稳定标识的思路。展示名只用于说明。注册时对最终协议名再检查唯一性，冲突阻止派发。旧检查点按原任务目录解析，无法唯一识别时要求核查。回归中文名、同名前缀截断、服务换序、资源改名及断点恢复。
2. 普通角色与 Pi 已有共用的[资源筛选](../../../apps/backend/src/application/resources/task-tool-resources.ts)、Skill 库和脚本执行能力。将发现与调用适配器共用，保留工程目录、租约、凭据过滤与席位权限。工程代理每次请求生成的记录标识应能关联 [Pi 原调用号](../../../apps/pi-mcp/src/extensions/shared-tools.mjs#L16)，避免网络重试被误认作新操作。
3. 把[节点循环内的材料动作名单](../../../apps/backend/src/application/conversation/agent-graph.ts#L1039)移回材料工具定义。区分前置验证失败、已发出、结果未知、已确认。工具计量在[即时结果](../../../apps/backend/src/application/conversation/agent-graph.ts#L1357)和[后台回执](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L1636)之间共用，保留脱敏，按调用号结算一次。资源停用后阻止新任务，原任务延续遵循 DL-71。
4. 扩展仍通过同一个 `ExtensionHost` 发布。内联文件、手工草稿和 Pi 工程只改变候选来源。根据委托核实对应版本的运行与测试证据。详见[上轮五个反例](./agent-task-orchestration.md#23-实际存在的分歧)。

**模型结果与资源释放〔复现〕**。把相同 Chat SSE 字节 `finish_reason="error"` 后跟 `[DONE]` 交给[主协议解析](../../../apps/backend/src/model/openai-chat-stream.ts#L79)与 [Pi 用量回执](../../../apps/backend/src/mcp/model-receipt.ts#L25)。前者抛出 `MODEL_REQUEST_FAILED / STREAM_ERROR`，后者判为 `completed=true, failed=false`。这证明同一请求的终态记录有偏差，工程最终是否成功仍由工程进程报告。另向[辅助规范化](../../../apps/backend/src/application/role/role-card-service.ts#L162)注入抛错的模型工厂，领取 1 次，释放 0 次。

- 在现有 `ModelPort` 与[绑定解析器](../../../apps/backend/src/application/resources/model-binding-resolver.ts#L266)之上共用一次调用的生命周期。领取成功立即进入 `try/finally`，覆盖创建客户端、流式读取、失败、取消和结算。实际发出的每次请求各有调用号，包括重试。用量缺失保留未知，不能用是否生成正文替代终态。
- 四种协议分别定义成功、失败、截断、工具续轮和断流。主解析与 Pi 透传共用终态判定，透传仍保持原字节。[对话摘要](../../../apps/backend/src/application/conversation/conversation-service.ts#L1688)、[房间模型](../../../apps/backend/src/application/conversation/room-model.ts#L37)、[审稿模型](../../../apps/backend/src/application/conversation/isolated-model-round.ts)共用完整结果校验。保留各业务的提示、温度、模型池、上下文隔离和用量归属。补测有正文但无成功终态、计量失败仍释放、工厂抛错、流中取消。

### 5.3 对话上下文、世界书与记忆

**上下文选择〔复现与静态〕**。[群聊](../../../apps/backend/src/application/conversation/room-actor.ts#L143)把他人的旧发言映射为没有来源的 `user`，[选择器](../../../apps/backend/src/application/conversation/agent-context.ts#L1026)将它作为必选输入。直接用实际选择器和四个协议序列化器构造 4,096 token 预算的样本。未标来源的 2 万个 `x` 在四者均触发 `MODEL_CONTEXT_EXCEEDED`。为样本补充历史来源后估计为 107～182。另用 5,500 个双引号模拟需转义的旧历史，[快速估计](../../../apps/backend/src/application/conversation/agent-context.ts#L343)和[最终计算](../../../apps/backend/src/application/conversation/agent-context.ts#L690)有差异，最终仍返回超限请求。

| 本地估计 | OpenAI Chat | OpenAI Responses | Anthropic Messages | Gemini |
| --- | ---: | ---: | ---: | ---: |
| 明确为可裁历史后 | 147 | 182 | 119 | 107 |
| 大量转义后的最终估计 | 6,023 | 6,058 | 5,210 | 4,631 |

这是选择器样本，并非远端 tokenizer 实测。提取共享的逐轮请求构造。明确标识当前用户输入、接话目标、历史发言和证据来源。复用直聊每轮更新任务、模型限制和世界书版本的逻辑。群聊保留导演、席位和房间上下文。最终按各自协议完整序列化，超限就继续裁剪可选项并同步重算已送达的世界书与证据。只有必选内容超限才显式拒绝。回归两轮工具之间修改世界书、历史长消息、点名发言、原生续轮降级。

**证据与更正〔静态〕**。[窗口原话查证](../../../apps/backend/src/application/conversation/conversation-history.ts#L171)与[召回检索](../../../apps/backend/src/application/conversation/recall-history-retrieval.ts#L267)各自判断更正，证据权重可以不同，但应共用来源、可见性、引用关系和明确更正的判断。[群聊召回裁剪](../../../apps/backend/src/application/conversation/agent-context.ts#L768)收集 `groupTurns` 后，末尾空结果检查遗漏该字段。[摘要证据范围](../../../apps/backend/src/storage/memory/memory-summary-diary-store.ts#L95)跳过空窗口来源，传入序号可覆盖摘要记录范围。按窗口或房间分开解析来源，显式限定请求区间与原证据的交集。补测只有群聊证据、无窗口摘要、越界区间、原话之后有更正、撤回后再查。此处尚未证明存在跨角色读取。

### 5.4 演出、语音和场景图

**演出规则〔静态〕**。直聊与群聊已有共用的分段和立绘逻辑。剩余差异包括[直聊同名立绘](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts#L703)标为歧义、[房间](../../../apps/backend/src/application/conversation/room-actor.ts#L173)保留最后一项，以及[直聊](../../../apps/backend/src/storage/conversation/conversation-store.ts#L1651)按指令位置小于段尾应用、[群聊](../../../apps/backend/src/application/conversation/group-rooms.ts#L374)按位置不晚于段首应用。先比较现有分段后是否真有可见差异，再抽取纯函数生成逐段服饰、立绘、语音与背景计划。保留直聊状态、手机与回看冻结、房间席位和临时场景。用同一组歧义别名、段间换装、流式断点、无效地点和末尾指令比较。

**媒体任务〔复现与静态〕**。在真实房间服务注入离线生图结果，撤回后发言已标记删除。用原素材号调用 [sceneAsset](../../../apps/backend/src/application/conversation/group-rooms.ts#L247)，撤回前、撤回后、重启后均读到 43,464 字节。这是已知素材号的内部读取结果。建议先明确撤回后的展示和历史留存要求，再统一读取时验证有效引用，区分停止展示、保留历史和物理清理。

[房间语音](../../../apps/backend/src/http/room-routes.ts#L71)走预览，[直聊语音](../../../apps/backend/src/application/media/voice-service.ts#L557)有片段过滤、可用性和取消检查。共用可朗读文本、来源有效性、失败分类、取消和缓存键。场景图与语音共用领取、取消、晚到时复验来源和回收约定。预览、即时房间结果、可恢复的直聊任务保留各自寿命。测试撤回、删除和重生成与慢任务同时发生，晚到旧结果不覆盖新段落。

### 5.5 管理设置与角色生命周期

**接入配置〔静态〕**。[HTTP 修改连接](../../../apps/backend/src/http/routes.ts#L1375)会开始维护、暂停影响范围内的角色、等待在途调用结算并复查依赖。[主角色代办](../../../apps/backend/src/application/role/admin-tools.ts#L1016)也开始维护和暂停，但后续直接进入更新，未走相同等待和依赖复验。这种差异应优先于整理路由文件解决。

- 从两者提取一个 `updateResourceConnection` 用例。依次计算影响、建立维护窗口、暂停、等在途调用、复查、写入、退出维护，再按权限和暂停归属恢复。入口决定是否有权变更、能否代办、是否请求恢复以及哪些字段可见。覆盖已停机角色仍有后台调用、部分暂停失败、等待期间新增依赖、用户手动停止、同一修订并发修改。
- [主角色场景设置](../../../apps/backend/src/application/role/admin-tools.ts#L844)和[图片服务路由](../../../apps/backend/src/http/image-service-routes.ts#L134)核对默认值来源。先将局部更新与全量替换明确区分，同一局部更新要保留所有未填写字段，按现有用户授权处理密钥。读取配置、写入配置和探测连接的回执分别表示对应事实。
- 拆 `createAdminTools` 时按角色、资源、媒体、设置分组，拆 `registerApiRoutes` 时复用已有子路由做法。工具和路由都依赖用例，不能让二者互相模拟请求。

**角色生命周期〔静态及第 4 节复现〕**。[主角色代写](../../../apps/backend/src/application/role/admin-tools.ts#L513)多处重复临时停止、持租约写和恢复。[活动服务](../../../apps/backend/src/application/role/role-activity-service.ts#L68)已有暂停所有权，适合封装一次受保护的写操作。HTTP 要求已停机时仍须拒绝活动角色，角色获授权代办时可以暂时停止，用户手动停机后禁止自动恢复。相同角色只在最外层进入一次串行守卫，避免队列等待自己。

角色就绪、是否允许活动、[存储借用](../../../apps/backend/src/application/role/role-access.ts#L120)和[在途模型调用](../../../apps/backend/src/application/resources/resource-service.ts#L573)是四个条件。将[删除时协调各运行模块](../../../apps/backend/src/bootstrap/app.ts#L652)从大装配函数中提取，继续由[删除用例](../../../apps/backend/src/application/role/role-deletion-service.ts#L81)负责最后一个角色复验、取消顺序、保留历史选择、删除登记与失败重试。验证等待归还超时、暂停中删除、重启清理待删记录与仅历史角色迁移。

### 5.6 角色卡、世界书创作与验收

**创作成功与可导入性〔专项样例〕**。[作者工具](../../../apps/backend/src/skills/authoring.ts#L81)的结构校验与[导入时真实解码](../../../apps/backend/src/application/transfer/role-module-import-source.ts#L159)深度不同。仅带 PNG 文件头的样本可以通过前一层检查，导入时失败。建议保留编辑中的快速反馈，在发行前增加一次使用真实读取器和正式校验器的只读回读，不能提前应用到真实角色。

[阶段解析](../../../apps/backend/src/domain/stage-card-markdown.ts#L114)与[整套组装](../../../apps/backend/src/skills/authoring.ts#L137)都会推导可达性。若第一张 A 是终点，B 能到 A，最终默认 B，按首张 A 计算出的警告仍可能混入最终结果。只在默认阶段确定后计算一次可达性，保留手动切换阶段的合法性。验证上述两张卡与实际默认阶段。

- 关系发展型作者原稿、原文校验、七类卡差异、逐卡退修、独立试演、最终签审与发行稿对应关系均保留。通用任务模块只负责步骤、等待和验收状态。具体稿件内容、世界书触发检查和退修规则仍在材料模块。
- [系统 Skill 导出](../../../apps/backend/src/skills/export-files.ts#L6)和[角色包导出](../../../apps/backend/src/application/transfer/role-module-export.ts#L62)可以提取同目录暂存、校验、换名和失败清理。保留各自清单、输出范围和覆盖确认。测试目标目录在确认后变化、写入中断、作品改变后旧签审失效、试演不产生真实记忆。

## 6. 实施顺序与退出条件

优先看是否会操作错误目标、留下部分写入或丢失任务，其次看影响面和复现强度。以下是建议的合并批次。每一批可单独回退，无需等内核试验决定。

| 批次 | 改动范围 | 完成这一批的判断依据 |
| --- | --- | --- |
| 0　先固定反例 | 把本次临时样本转换成正式测试，先保留失败证据。补一组同一输入在 HTTP、CLI、主角色工具间的对照。只比较具有相同操作与授权的路径 | 当前基线能稳定复现，明确每个差异是产品策略、缺陷还是待定语义。现有正常路径仍有保护 |
| 1　修正已复现的高影响行为 | 三个独立变更，分别处理 MCP 稳定身份、整卡提交一致性、`continue` 恢复。另行修复仅历史角色迁移与模型工厂抛错未释放，不等待目录调整 | 两个服务各收到正确调用。失败导入零可见改动。重启后只续行一次。两种历史选择可执行，活动与待删角色仍受保护。已领取的调用都能释放 |
| 2　落实 DL-256 | 提取任务生命周期，接入直聊、自主、群聊、扩展及后台回执。修正房间来源，再接计划、证据、独立复核 | 房间发言结束不覆盖暂停。等待中的工程不能提前报完成。旧回执不推进新稿。消息打断、预算和停用延续符合原约定。移除各入口私自收尾与重复排队 |
| 3　统一业务写入 | 用第 4 节的导入样板整理各入口。把配置维护和停机写入提成共用用例。统一工具派发、模型终态、计量与释放。优先把有在途调用的配置变更补齐回归 | 相同策略跨入口结果一致，特权差异有测试。工具重试不会重复派发未知写入。材料发行回读通过。新增一种材料只需增加处理器、类型和契约测试 |
| 4　共享对话计算 | 逐轮上下文、证据来源、段落演出、媒体来源校验。抽取事务内事件函数，拆开存储值依赖环 | 四协议预算通过。群聊证据能送达。相同演出规则产生相同计划，房间与直聊状态隔离。静态值依赖环从 1 减为 0 |
| 5　决定是否替换决策执行器 | 在已固定的任务、模型、工具及检查点接口上运行第 2 节的 Pi 实验 | 比对同一事件序列、模型请求和用量、各类失败恢复、首段延迟及最终维护代码。若适配后仍需重复维护一套节点循环，就结束试验。通过再单独决策 DL-06 |

**迁移纪律**。先让旧入口调用同一用例，再删除旧实现。只对纯计算做双跑比较。模型请求、外部写入、收费、文件发布和用户可见事件均只执行一次。检查点和回执先兼容旧版读取，验证重启后再切换写入格式。无法解释的旧决定或未知外部结果应保留以供核查。回退不能把已经执行的动作重放一遍。

**建议增加三条可自动检验的依赖规则**。领域代码不引入 HTTP、SQLite 或 SDK。入口不得另写同一业务操作的事务和维护次序。通用任务与决策模块不依赖具体材料名、外部服务品牌或按来源复制的收尾逻辑。第一条和第三条可用依赖检查加少量针对性测试，第二条主要依靠用例边界和跨入口回归，单靠行数限制无法确保一致性。

## 7. 核查范围和证据

- 13 项按功能独立审查，均使用 `gpt-6.3-astra`、`max`。主进程统一核对高影响调用链，并独立运行下表场景。AST 扫描覆盖两个后端源码目录共 265 个文件。人工核读聚焦入口、关键分支、写入与恢复，未逐行人工审计全部源码。
- 项目本地 Node 24，`apps/backend` 运行 `npm test`，1,119/1,119 通过，无跳过。全套测试覆盖当前基线，新增反例以单独探针验证，尚未加入日常门禁。架构建议没有改动运行代码。未测试真实外部模型、真实第三方服务、实际用户库或线上并发性能。
- 本机复现实验在 `test-results/backend-architecture-audit/`，测试日志为 `test-results/nowadays-backend-architecture-full.log`。均为本地校验产物。可交互现状图覆盖角色决策和 Pi 工程派发，按 `ac04df2` 的后端源码定位。第 3 节说明的是目标结构。

| 样本 | 做法与证据 | 可得结论的边界 |
| --- | --- | --- |
| `scan.mjs` | TypeScript 语法树与强连通分量，`findings.json` | 文件规模与显式依赖 |
| `verify.mjs` | 回环 HTTP、模块导入、工厂抛错、相同 SSE，`probe-results.json` | 部分写入、同名 ID、名称不一致、释放和协议终态 |
| `migration.mjs` | 两套临时安装，HTTP 导入、保留历史删除、再预检与选择，`migration-results.json` | 两种选择在 HTTP 入口的实际结果 |
| `mcp.mjs` | 两个本地工具进程，脚本模型分别选择，`mcp-results.json` | 显示名冲突导致目标混淆 |
| `continue.mjs` | 在排队处注入中断，关库重开，`continue-results.json` | 验证特定崩溃窗口，未模拟磁盘损坏 |
| `room.mjs` | 四协议选择器、房间服务和离线图片，`rooms-results.json` | 本地预算与旧引用读取 |
| `pi-core.mjs` | 实际 Pi 库、脚本模型、内存工具，`pi-core-results.json` | 指定版本中暂停、续轮与恢复接口的行为 |

**审查后的决定**　采用 Nowadays 管理角色任务、状态与提交的方案。Pi 继续执行受托工程，另用隔离试验判断是否适合驱动角色决策。

## 8. 实施与复验

2026-12-12 按 DL-256、DL-257 推进。三名 `gpt-6.3-astra`、`max` 实施代理分别负责运行时与恢复、导入与 Pi 对照、工具模型与管理配置。主进程负责执行器接口、通用计划和复核、上下文与演出共享、跨组核查及独立验收。前七节的行号对应审查基线，本节链接指向实施后的文件。

### 8.1 六个批次的实际落点

| 批次 | 实际修改 | 复核依据 |
| --- | --- | --- |
| 0　保留反例 | 把审查时的临时故障样本加入正式测试。单独覆盖同名服务、断流、取消、工厂抛错、书库容量、嵌套预设、历史恢复与房间来源。用同一份发行物检查独立脚本、应用读取和主角色导入 | [整卡和模块](../../../apps/backend/tests/integration/workspace-and-transfer-http.test.ts)、[发行与代办](../../../apps/backend/tests/integration/official-skill.test.ts)、[模型领取](../../../apps/backend/tests/integration/model-claim.test.ts) |
| 1　高影响故障 | [MCP 目录](../../../apps/backend/src/mcp/tool-catalog.ts)按来源生成稳定身份，旧身份有歧义时禁止再次外发。整卡先算最终书库，重名替换保留原编号。恢复已提交但未排队的续行，允许仅剩历史时的两种选择，覆盖工厂异常后的释放 | 两个同名服务都收到正确请求。第 17 本书触发 `ROLE_MODULE_IMPORT_BOOK_LIMIT`，定义、书目、修订号不变。重启后续行一次。保留本机历史、采用迁入历史均可执行 |
| 2　任务编排 | [TaskLifecycle](../../../apps/backend/src/application/conversation/task-lifecycle.ts)统一建办、等待、继续和收尾。房间工程回原发言。v55 保存计划与尝试。工具声明实际副作用和检查种类。复核或试用共享[隔离模型调用](../../../apps/backend/src/application/conversation/isolated-model-round.ts) | [任务专项](./agent-task-orchestration.md#9-实施接口与验证)覆盖签审原文、断线核查、无进展、暂停、两条自主答复分别接回、取消与工程回执。关库重开不重复投递旧请求 |
| 3　业务写入 | [材料处理器](../../../apps/backend/src/application/transfer/import-handlers.ts)按类型处理卡、书、预设、装扮、语音和经历。[提交记录](../../../apps/backend/src/application/transfer/role-module-import-journal.ts)跨库协调，身份迁移单独保留时间线决策。[设置维护](../../../apps/backend/src/application/resources/update-resource-connection.ts)、[删除等待](../../../apps/backend/src/application/role/role-deletion-runtime.ts)、[工具派发](../../../apps/backend/src/application/conversation/tool-dispatcher.ts)、[流终态](../../../apps/backend/src/model/stream-terminal.ts)和[辅助请求](../../../apps/backend/src/application/resources/auxiliary-model.ts)供对应入口复用 | 子进程在提交凭据前后中断，分别回滚或恢复。模型探测失败不会算成功，配置回读不代替连通性探测。长借用超时后可用原租约并可重试删除 |
| 4　共享对话计算 | 抽取[模型选择](../../../apps/backend/src/application/conversation/turn-model.ts)、[世界书](../../../apps/backend/src/application/conversation/turn-worldbook.ts)、[演出计算](../../../apps/backend/src/domain/segment-performance.ts)、[事务内事件](../../../apps/backend/src/storage/conversation/stream-event.ts)。房间材料标明发言、时间与回复目标，按真实序列化长度复核预算。摘要、图片与语音均核对来源 | 四协议带来源的样本及转义输入均在 4096 预算内。另一房间的同时发言不进入摘要。撤回后旧图片在当前进程与重启后均返回 `ROOM_ASSET_NOT_FOUND`。静态值依赖环从 1 降至 0 |
| 5　决策执行器对照 | 通过 [TurnEngine](../../../apps/backend/src/application/conversation/turn-engine.ts) 向直聊、自主和群聊注入单段执行器。生产默认保留 `AgentGraphRunner`。[Pi 适配器](../../../apps/backend/scripts/verify/pi-turn-engine.ts)仅随验证脚本加载 | 11 个场景交替运行 3 次，计量一致，恢复和慢工具退出顺序有差异。维持 DL-06 |

### 8.2 复核中追加的修正

- **跨入口部分更新。** 在 HTTP、CLI 和主角色工具分别把每日额度设为 37 后只切换无限状态，CLI 曾把原值改回默认的 200。已删除这一处默认值，三个入口仅切换开关时都保留 37，传入 1000001 均被拒绝，开关与限额保持原值。
- **删除后保留历史。** 导入已提交，若通知或待处理记录清理失败，用户又选择删除角色并保留历史，旧恢复程序会把历史当作未提交目录。现将新角色发布标记和就绪登记放在同一应用库事务中，校验原角色和实际提交凭据后才复用确认结果。两种入口与两处故障已通过交叉复测。
- **回执与重试。** 未知操作补录限定原任务、当前步骤和后续成功只读凭据。探测失败保留诊断并允许重测。用户取消后只结算该任务已领取的来信，已派发的工具仍记真实结果。房间原发言作废时禁止把工程结果转发到私人窗口。
- **交付与预算。** 签审后改写日期的脚本只能交付原稿，流中也不会出现临时版本。新工具说明一度让小上下文的阶段卡复核超额，已把详细说明移至 `inspect`，沿用原预算与断言。

### 8.3 主进程的 Pi 实验

在 `apps/backend` 使用本地 Node 24 执行 `node --import tsx scripts/verify/compare-pi-turns.ts --repeat=3`。[试验脚本](../../../apps/backend/scripts/verify/compare-pi-turns.ts)加载已安装的 Pi Core 1.6.1，使用脚本模型和隔离工具。样本包括正文、工具、暂停、用户打断、取消、慢工具、暂停时回执到达、重新绑定、派发前恢复、派发后恢复和工具失败。原始 SDK 对照在同一批暂停后仍调用写入并继续请求模型，适配器靠派发钩子和宿主收尾拦截。

| 观测 | 自研循环 | Pi 适配器 |
| --- | ---: | ---: |
| 模型记录 / 工具结果 / 计量记录 | 57 / 24 / 81 | 57 / 24 / 81 |
| 输入 / 命中缓存 / 输出 token | 612 / 102 / 204 | 612 / 102 / 204 |
| 已完成检查点回读且无重调 | 27 | 27 |
| 纯文本首次增量中位数 | 1.60 ms | 1.71 ms |
| 工具场景首次增量中位数 | 10.38 ms | 10.53 ms |
| 暂停场景首次增量中位数 | 9.26 ms | 10.73 ms |

耗时从进入执行器到宿主首次发出增量。每场景只有三对本机样本，不能推断在线时延。Pi 拒绝仅有助手待派发消息的恢复，该场景后续由自研循环单独修复。已存在真实回执时能恢复，但样本中多带一条助手调用消息。慢工具刚转后台就完成时，退出信号与结算先后也不一致。适配器 174 行，仍依赖宿主 1811 行执行器，试验每批最多实际派发一次。**保留当前生产内核**，Pi 继续负责工程开发。

### 8.4 主进程验收记录与边界

Windows 下曾有一次仓库并行快检超时。指定子进程已退出，测试在等待采样过的全部进程编号失效时超时，旧记录没有保留进程身份，无法据此断定发生了泄漏或编号复用。现改为[保留采样时的进程句柄并比对创建时间](../../../apps/pi-mcp/test-support/windows-metrics.mjs)，无权打开时仍采用原编号检查。原超时与零残留要求不变。单跑与仓库并行复跑均通过正常结束、取消、超时和关闭四个场景，全部为零残留。

- 在 Node 24.22.2 下单独运行后端类型检查、构建和 `npm test`。冻结版 1185/1185 通过，跳过 0。Pi MCP 子包单独运行 14/14 通过。两份 Pi 对照脚本也单独通过 TypeScript 严格检查。`node scripts/verify/accept-offline.mjs` 全部 21 项通过，前后源码清单相同，最终复查 525 份文件的 SHA-256 均符合验收清单。`node scripts/verify.mjs fast` 8/8 通过。各组测试存在重叠，不把数量相加。早期一次运行因源码变动被判无效，另一次小上下文反例已修复并重新跑全套。
- 本机验收目录为 `test-results/backend-architecture-accept/`。`check.mjs` 比对五组业务探针、静态扫描与 Pi 记录，输出 `audit-results.json`。`test-results/backend-material/pi-turn-comparison.json` 保存 33 对详细记录。`test-results/nowadays-arch-*.log` 保存主进程日志。这些文件是本机测试产物。
- 静态扫描按当前工作区实有文件统计，含新增源码，排除已移除文件。后端 281 个文件，Pi 子包 6 个文件。未解析的相对静态引用 0，静态值依赖环 0，计入纯类型关系仍有 7 组环。[架构回归](../../../apps/backend/tests/unit/architecture-boundaries.test.ts)守住后端领域层与静态值依赖。动态导入、运行时回调与外部 SDK 行为不在此统计之内。
- 独立材料脚本检查配图格式与体积，应用内发行再做完整解码。独占创建文件与登记之间突然断电，可能残留空文件或空目录。旧 Pi 客户端未提供调用号时无法按原编号去重。Windows 未允许测试进程创建文件符号链接，迁移路径用例完成了目录拒绝检查。测试未使用真实用户目录、外部付费模型或远程第三方服务。

## 9. 第二轮架构复核与四批实施（DL-260）

本轮从 `7d52b16` 的后端和工程子包代码出发，用临时角色库、真实 Pi 工作者及回环模型复现故障。外部工程继续复用 MCP 和宿主任务，角色对话仍由自研 TypeScript 循环调度。各批由开发子代理定向自测，主进程复读差异、独立复现并扩大回归。持续开发约束见[后端开发规范](../../specs/backend-development.md)。

### 9.1 先处理两个 P0 和工程终态补查

| 问题 | 修复和复验 |
| --- | --- |
| 父任务失败后，已派发工程仍能连续取得模型请求和唤醒 | [TaskLifecycle](../../../apps/backend/src/application/conversation/task-lifecycle.ts)返回实际发生的终态。提交后从同一入口撤销工程、关闭会话和释放续用记录。代理复查父任务，结算与启动清理排除已结束父任务的未领唤醒。首请求挂起后令父任务失败，放行上游，原实现总请求从 1 增至 5，修复后停在 1。派发前结束为 0 次。两种时序未领取唤醒均为 0 |
| 失败稿换轮、改稿或只跑另一项测试可发布 | [检查记录](../../../apps/pi-mcp/src/runner/steps.mjs)按规范化相对路径摘要区分，记录运行环境。角色业务库 v57 增加逐项检查和结算顺序。[发布判断](../../../apps/backend/src/storage/conversation/engineering-jobs.ts)从当前冻结摘要反查同一角色、任务和扩展的前序版本。独立六轮实验覆盖失败、原样继续、无关检查、改后未验、全部复验和从旧稿另开分支。只有补齐检查的版本可启用，同一字节版本可复用结果 |
| 结束通知丢失导致查询仍在运行，取消覆盖已完成 | [工程宿主](../../../apps/backend/src/mcp/managed-engineering.ts)在原连接上按工程号和本轮私有标识查证，通知、查询、定时补查和停止共用条件结算。拦下完成通知后查询和随后取消均读回已完成。无法确认的在途派工按结果未知处理，不重复执行 |

扩大测试时发现将所有终态写入与回复合并会破坏既有故障恢复。已保留原断言和决定先落盘的语义，工程等待仍与回复原子提交。主进程复跑后端定向 113 项、工程桥与协议 4 项以及类型检查均通过。旧库没有逐项证据的失败或未知结果不能靠一项新测试清除。迁移包保留工程历史，不迁移本机草稿授权。

### 9.2 设置版本、代办与工作流

- 两个写者使用同一版本保存，恰有一次成功。用户追加 B 并授权 Pi 后，旧页面和旧代办回写均被拒绝。代办仅修改 A 的输出上限，B 与显式授权不变。桌面轮询保留新成员与程序位置草稿，核对新版本后仍需显式提交。
- 同一份节点目录中人物图正常，背景图缺第 7 号节点，参考图未绑定。全部检查返回未就绪，指定人物通过，修复草稿通过。代办按服务侧目录编号和原图摘要修改单个绑定。可选图层、设置校验、探测、试画和正式出图复用有效分支选择。
- 进一步复查全局设置时发现默认模板探测遗漏所选型号。现已同时覆盖服务保存值与临时草稿，补测草稿不落库。桌面测试按现行直接添加流程核实取消或创建后回到来源编辑器，保留型号和工作流反馈。

工程池 HTTP 保存需传 `expectedRevision`，代办替换成员和局部修改也需传读时版本。旧代办仅切换调度方式的调用保留兼容。主进程独立复验了同版本竞争、授权保护、多工作流选择和全局默认模板。冲突返回 HTTP 409，影响显式授权的变更需要用户处理。

### 9.3 对话与工程共用模型计量和执行器目录

- [用量解析](../../../apps/backend/src/model/stream-usage.ts)按请求保存四种协议的累计读数。主进程将同一份拆分到字节的响应分别送入对话和工程代理，两端都得到输入 100、输出 20、缓存 8、推理 4。明确选择 OpenRouter 时两边均读取样例费用 0.125 美元，通用兼容连接忽略该费用。回归覆盖 Gemini 跨帧和错误终态。这些数字来自离线样例。
- [清单注册器](../../../apps/pi-mcp/src/registry.mjs)由宿主与工程服务共用。独立构造清单缺失、损坏和可选适配器缺失的目录，健康的 Codex 仍可解析。发布构建单独检查内置适配器完整性。共享文件工具采用原文唯一匹配、无重叠的编辑，产品 SDK 仅在 Pi 适配器内加载。
- 真实 Pi 工作者联调发现写入回执漏掉文件名，已恢复相对路径并保留原断言。复验后端专项 139 项。Windows 暂存时校验后端、工程子包中的注册器和源文件，四处 SHA-256 相同。

### 9.4 执行接口、存储与计划查询

[会话宿主](../../../apps/backend/src/application/conversation/turn-host.ts)只传递模型、任务步骤、工具调用和检查点能力。[工程工具宿主](../../../apps/backend/src/application/conversation/engineering-tool-host.ts)在执行时取得当前资源和授权。模型调用、内部工具回执、消息分段读取、恢复记录拆到[会话存储目录](../../../apps/backend/src/storage/conversation/)，沿用同一事务。主进程复核发现房间工具事件误走直聊外键、预先绑定函数无法跟随宿主切换。已改由宿主回调，补验房间、重启、回滚和调用归属。

按任务取近期尝试，再按回执类型核验。主进程在相同夹具下逐次计数，表中顺序为 1、8、16 步。数字仅代表 SQL 语句数。

| 操作 | 改造前 | 本次复验 |
| --- | --- | --- |
| 读取尚未尝试的计划 | 2 / 9 / 17 | 2 / 2 / 2 |
| 读取全部通过的计划 | 3 / 17 / 33 | 3 / 3 / 3 |
| 检查待满足的要求 | 5 / 19 / 35 | 4 / 4 / 4 |

[计划查询测试](../../../apps/backend/tests/unit/task-plan-queries.test.ts)另验混合回执及签审正文共 6 条语句，核对旧成功记录不能覆盖新尝试。新库和 v56 升至 v57 的库均使用 `idx_execution_tasks_task` 按任务号查询。缺失必需索引时结构校验报错。

[依赖检查](../../../apps/backend/tests/unit/architecture-boundaries.test.ts)已加入常规单测。主进程另扫后端与工程子包的 332 个实现文件，识别出 1,188 条本地运行时依赖，未解析项和运行时环均为 0。加入纯类型引用后仍有 7 组环。创作材料到应用层的 8 条引用和场景规划到应用层的 1 条引用精确登记，未登记的同类运行时引用会触发测试失败。后续迁出一个就删除对应条目，评审时禁止扩大豁免。

### 9.5 主进程验收与适用范围

开发子代理按批自测，主进程独立执行故障注入、配置交错、成对协议样例和 SQL 计数，再用 Node 24.22.2 在 Windows x64 上复跑最终实现。专项与全量有重叠，不累计统计。

| 检查 | 结果 |
| --- | --- |
| 后端 | 两套类型检查通过。常规测试 1,245/1,245、交付测试 5/5，均无跳过。完整离线门禁 21/21，运行期间源码未变，真实服务调用 0 次 |
| 仓库 | `node scripts/verify.mjs fast` 8/8。工程服务 27/27、桌面壳 51/51、渲染器 397/397，均无跳过。渲染器检查与构建通过，UI 无新增偏差 |
| Windows 暂存 | 本地依赖重新生成后端与 Windows 暂存包。Node 校验、SQLite、sharp 和两侧 koffi 加载通过。复制到仓库外临时目录后验证启动、对话、扩展与工具、关停回收 |
| Electron 专项 | 在最终实现上逐项复跑 `engineering-executors`、`settings-media-sheet` 和 `workflow-real-backend-chain`，3/3 通过。工程页用 Tab、空格和 Enter 操作授权与版本确认，昼夜两套主题在 1440×840、1280×800、720×540 均通过，窄窗顺排无横向溢出 |

工作流链路使用真实后端与本机模拟服务，覆盖添加、返回编辑器、生成和取消。媒体设置专项早期一次头像像素断言失败，保留原判据，单独执行和最终串行复跑均通过。未跑全套 Electron、真实模型账单、外部 CLI 账号、真实 ComfyUI、多平台安装或用户数据迁移。状态文档、会话存储文件、生成的角色令牌样式和前端构建分块仍有体积提示，未调高检查阈值。

本机离线报告目录为 `test-results/backend-acceptance/p5-2026-12-13T14-27-06-378Z-7d898c8d`，独立复核脚本与输出位于 `test-results/backend-rollout-20261213/`。长期回归使用仓库内的测试，可按[后端开发规范第 7 节](../../specs/backend-development.md#7-提交与验收清单)重跑。

## 10. 依赖方向与类型循环治理（DL-261）

以 `a9f0091` 为基线，按批完成开发、自验和主进程独立复验。各批专项有重叠，表内测试数量不相加。扫描范围是 `apps/backend/src` 与 `apps/pi-mcp/src` 下的 TypeScript、JavaScript 和 MJS 实现文件，不含声明和测试。

| 验收点 | 实现文件 | 适配与技能模块反向加载应用层 | 同方向仅取类型 | 含类型的循环组及文件数 | 主进程专项 |
| --- | ---: | ---: | ---: | --- | --- |
| 改造前 | 332 | 9 | 12 | 19、13、8、5、3、2、2 | 基线复核 |
| 第一批 | 336 | 9 | 12 | 19、13 | 146/146 |
| 第二批 | 339 | 0 | 9 | 19、13 | 172/172 |
| 第三批 | 341 | 0 | 9 | 19 | 133/133，补预览断言后 29/29 |
| 第四批 | 344 | 0 | 9 | 无 | 扩大复验至 159/159 |

### 10.1 各批的实际改动与复核

1. **工程、HTTP、存储、召回和附件**。抽取[工具租约接口](../../../apps/backend/src/mcp/engineering-tool-lease.ts)，工具代理只取得冻结的两个操作和撤销信号。慢请求读完后重新验证任务，租约仍由模型代理持有。路由共用[服务声明](../../../apps/backend/src/http/api-services.ts)，分路由在编译期选择依赖。任务状态、附件种类和检索分词各保留一份定义。首轮并发专项有一例直聊工程请求未在时限内送达。未改断言，单独复验 12/12，扩大复验 146/146。
2. **系统 Skill 与场景规划**。角色 Markdown、材料协议、回读与配图标识进入领域层，文件发布和解码进入基础设施层。[场景模型调用](../../../apps/backend/src/application/media/scene-plan-runner.ts)负责维护、重绑、登记、计量和释放。覆盖登记失败零请求、流中取消、拒绝自动画图和手动图层限制。两种 Schema 及普通、选择性样例的校验输出字节数与 SHA-256 均与基线一致。正式构建的独立脚本检查并发行书店样例，导出的角色卡、世界书与清单通过仓库脚本回读。关系发展型原稿、本地来源与正式打包副本的 SHA-256 均为 `46f0054874c4df718187cd5cac1235d5474d6e97a2d76a7aae711f2670225496`。
3. **材料导入**。[内部材料数据](../../../apps/backend/src/application/transfer/import-material.ts)和[宿主依赖](../../../apps/backend/src/application/transfer/material-import-host.ts)分开。整包读取仍在迁移服务。对 16 个变更后仍在原路径的导入导出模块，统一第二批移动的导入路径与换行并移除注释后，转译的 JS 与基线一致。新增图片和日记登记时机与实际文件核对，八类材料的 HTTP 识别与预检检查内部对象和目录泄漏。沿用原预览凭据、冲突、批次与恢复记录，未修改 SQL 或数据库版本。
4. **会话装配**。[会话上下文](../../../apps/backend/src/application/conversation/conversation-internal-types.ts)从 47 个成员收至 42 个，以类型完整的对象一次装配。执行和调度分别提供四项、九项操作，按需委派给同一组实例。代办只接三项会话操作，房间共用发言与座位快照。去掉九处提示词测试中伪造上下文的类型断言。验证构造时无恢复与调度，显式恢复后待答消息只回复一次，并复核任务续行、晚到工具、原房间失效、阶段试演与关停。

### 10.2 架构检查与独立核数

[架构测试](../../../apps/backend/tests/unit/architecture-boundaries.test.ts)通过 TypeScript 语法树建图，使用 Kosaraju 算法检查运行时图与合并类型的图。已删除所有反向值引用和循环组豁免。第四批拆分期间曾在过渡代码上直接拦下 17 个文件的循环，拆分完成后同一检查通过。仍保留的 9 对纯类型引用来自工程 MCP 的 8 对及官方 Skill 的 1 对。按文件对精确核对，禁止新增、失效登记和转为值导入。

主进程另用 TypeScript 5.9.3 在内存编译并以 Tarjan 算法计算强连通分量。最终可静态解析的本地运行时文件对 1,191，和编译后的结果一致。另有 594 对只取类型，合计 1,785 对。两张图均无环，没有缺失的本地目标。变量决定的加载目标不计入静态图，另跑工程子包 27/27 和后端离线加载回归。文件数量增加与依赖方向变化不代表性能提升。

### 10.3 最终验收与范围

主进程在 Windows x64、Node 24.22.2 上运行后端类型检查、正式构建与系统 Skill 打包。后端常规测试 1,254/1,254，完整离线门禁 21/21，含复核类型检查、交付测试 5/5、全量测试、进程启动及恢复场景。门禁前后源码摘要一致，真实服务调用 0 次。仓库快速检查 `node scripts/verify.mjs fast` 4/4，文档与仓库卫生检查均无错误。[后端开发规范](../../specs/backend-development.md)已补充接口归属、装配顺序、材料读写、场景规划和架构检查范围。

常规测试与门禁均未报告跳过用例。Windows 拒绝创建文件符号链接，迁移包路径用例只执行了目录拒绝分支。本轮未进行真实上游、用户数据迁移、Electron 端到端或跨平台安装验收。状态看板、会话存储文件和生成的角色令牌样式保留既有体积提醒，未修改阈值。

本机独立扫描、专项复验和产物回读记录位于 `test-results/backend-layering-20261213/`，完整报告位于 `test-results/backend-acceptance/p5-2026-12-13T15-41-11-039Z-1502420a/summary.json`。
