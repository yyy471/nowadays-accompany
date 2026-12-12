# 外部工程 Agent 统一接入设计与验收

2026-12-12 · [DL-258](../../digital-life-direction-decisions.md#dl-258-外部工程-agent-统一接入) · 后端与本机工程进程

**Pi SDK、Codex CLI 和 Claude Code CLI 已共用一个受托管的工程 MCP 服务与工程模型池。** 主角色决定委派给谁、验收什么、是否继续和发布。执行器处理一轮工程，用哪个模型由宿主在兼容的池成员里选定。

[第 11 节](#11-六步实施与主进程复核)记录交付结果、DeepSeek 接入、复验命令和范围限制。现行行为以[工程服务契约](../../specs/role-config-and-activity.md#36-受托管工程-mcpdl-195)为准。第 1 至 9 节保留实施前方案和验收目标，第 10 节保留早期原型证据。

| 先解决的问题 | 建议 |
| --- | --- |
| 现有开发专用连接池能否复用 | 可以。沿用 `EngineeringPool`、模型服务、真实凭据解析、回环代理和用量账本。池里每一项是服务与型号的组合。Codex 筛 Responses，Claude 筛 Messages，Pi 沿用现有协议范围。 |
| 用户已经在 CLI 登录，是否还要配 API | 走工程池时只需在 Nowadays 配置可用的模型服务并加入工程池。若已配置兼容成员，只需绑定执行器。CLI 的个人登录与订阅额度单独管理，首版不读取，也不在池耗尽时改用个人账号。 |
| 是否要装三个 MCP 并复制三套模型配置 | 保留一个内置工程资源。Pi 随包提供，两个 CLI 取本机程序。各产品的启动方式、事件解析、兼容能力与续接逻辑放在独立适配器中。 |
| 现有角色需要改什么 | 主角色只看到五个工程操作及当前可选执行器。读 Skill、制卡、写世界书和日常聊天继续用现有角色任务机制。 |
| 能否多轮分工 | 支持同一父任务下的编写、独立审查、修复、复验。每轮新建工程记录，跨产品只交接受控的草稿版本和验收意见。 |

## 1. 实施前的入口与改动边界

以当前工作树的实际入口为依据。设计沿用 [DL-195](../../digital-life-direction-decisions.md#dl-195-受托管工程-mcp-与后台开发子代理)、[DL-201](../../digital-life-direction-decisions.md#dl-201-pi-使用独立工程模型消耗池) 和 [DL-256、DL-257](../../digital-life-direction-decisions.md#dl-256-角色任务的统一执行与按需复核)。

| 当前代码 | 已有能力 | 改动边界 |
| --- | --- | --- |
| [装配入口](../../../apps/backend/src/bootstrap/app.ts#L432)、[角色工具](../../../apps/backend/src/application/conversation/agent-tools.ts#L194)、[MCP 客户端](../../../apps/backend/src/mcp/client.ts) | 唯一主角色席位、隐藏内置资源、单独发现工程工具、按任务刷新 | 注入一个工程服务。保留普通 MCP 排除规则。客户端只识别受托管服务的身份和协议版本。 |
| [ManagedPi](../../../apps/backend/src/mcp/managed-pi.ts) | 每角色连接、派工、目录、15 分钟租约、任务登记、取消、终态通知、最近步骤 | 提取 `ManagedEngineering`。仅它能签发工程、决定归属和结算。 |
| [工程池](../../../apps/backend/src/mcp/engineering-pool.ts#L146)、[模型转发](../../../apps/backend/src/mcp/model-proxy.ts#L70)、[模型回执](../../../apps/backend/src/mcp/model-receipt.ts) | 有序成员、优先或轮询、维护与冷却、鉴权、流式转发和计量 | 增加按执行器筛选、租约归属和通用回执。按线协议解析一次，避免按产品复制代理。 |
| [工具代理](../../../apps/backend/src/mcp/tool-proxy.ts#L58)、[Pi 共享工具](../../../apps/pi-mcp/src/extensions/shared-tools.mjs) | 继承父任务可用的 Skill 与外部 MCP、隐藏敏感配置、复用回执、结算自主额度 | 宿主保留授权和调用记录。Pi 通过 SDK 注册，CLI 通过专用 stdio MCP 桥使用相同能力。 |
| [MCP 服务](../../../apps/pi-mcp/src/server.mjs#L18)、[子进程](../../../apps/pi-mcp/src/worker.mjs#L42)、[进程树](../../../apps/pi-mcp/src/process-tree.mjs) | 现有四个 `pi_task_*` 操作、进程回收、SDK、草稿围栏、受限测试 | 公共服务保留进程与目录管理。Pi 适配器只保留 SDK 会话、参数映射和事件翻译。 |
| [工程仓库](../../../apps/backend/src/storage/conversation/engineering-jobs.ts#L19)、[恢复](../../../apps/backend/src/application/conversation/conversation-recovery.ts)、[派工方](../../../apps/backend/src/application/conversation/conversation-execution-runner.ts) | 工程与父任务关联，终态和唤醒同事务落库，按来源恢复或取消 | 扩展现有工程记录和幂等键。沿用 `AWAITING_ENGINEERING_JOB`，不增加另一套角色队列。 |
| [发布工具](../../../apps/backend/src/application/role/admin-tools.ts#L1120)、[扩展宿主](../../../apps/backend/src/application/extensions/extension-host.ts) | 主角色选择工程草稿或手工草稿，由扩展宿主加载 | 现有 `publishTarget` 只核对角色与目标。建议为工程稿加入终态和交付版本核对，保留手工草稿入口。 |

## 2. 目标架构

```text
主角色的现有任务链 taskId
  └─ 五个工程操作
      └─ ManagedEngineering  宿主内的唯一工程服务
          ├─ EngineeringJobs  父任务、轮次、回执、唤醒
          ├─ EngineeringPool  按执行器筛选和分配一个成员
          ├─ 工程工作区       草稿、验收证据、冻结版本
          └─ 一个内置 MCP 客户端
              └─ 受托管工程 MCP 服务  stdio
                  └─ 每个 job 一个隔离的执行进程
                      └─ 选择一个适配器
                          ├─ pi       Pi Coding Agent SDK
                          ├─ codex    codex exec
                          └─ claude   claude -p

执行进程的模型请求  →  本机模型代理  →  已配置的上游模型服务
执行进程的工具请求  →  授权工具桥    →  草稿操作、Skill、常规外部 MCP
工程终态           →  原父任务      →  主角色验收、退修或发布
```

MCP 在这里有两个方向。对主角色，内置服务接收委派并立即交回 `jobId`。对 CLI，宿主提供一组只属于该工程的操作。两个方向使用不同工具目录和授权，禁止从工程内部再调用派工或发布。产品自身只要能以受控方式启动、收发任务和返回结果，就可以接入。对方无需原生提供 MCP 服务端。

沿用 [后端分层设计](./backend-architecture-review.md) 的角色决策接口。Pi Core 作为角色决策的对照实验与这里的 Pi Coding Agent SDK 分开。新增 CLI 不改变直聊、群聊和自主活动的决策循环。

### 模块落点

- `apps/backend/src/mcp/` 以现有文件改名、提取接口。`managed-engineering.ts` 负责工作流，`engineering-pool.ts` 负责选择，`model-proxy.ts` 和 `tool-proxy.ts` 负责数据通道。`storage/conversation/engineering-jobs.ts` 仍是工程事实来源。
- 初期保留 `apps/pi-mcp` 的包位置、启动方式和打包路径。在包内拆出 `runner/`、`workspace/`、`bridge/` 和 `adapters/<id>/`。服务进程管理握手和进程树，每次执行单独创建 worker。后续可单独迁移包名，无需同时迁移用户配置。
- 宿主与服务共享一份带版本的消息及能力定义。宿主只依赖通用结构。适配器只存在于工程服务包，按目录生成可信静态清单。运行时不扫描角色目录、Skill 或用户项目来加载适配器。
- 适配器目录、执行器设置和模型池是三类信息。安装产品增加可选能力，启用产品允许派工，绑定兼容成员决定能够使用的 API。三者分别显示状态。

## 3. 角色可见的操作与工程生命周期

### 3.1 一套工具

| 工具 | 模型可给的参数 | 返回与限制 |
| --- | --- | --- |
| `engineering_task_start` | `extId, prompt, executorId?, acceptance?` | 在当前任务创建第一轮。省略执行器用用户默认值。返回 `jobId, executorId, state, title`。 |
| `engineering_task_status` | `jobId` | 返回最近一步、耗时、终态、可取消性。等候用既有唤醒机制，模型无需循环查询。 |
| `engineering_task_result` | `jobId` | 从宿主记录读结果、变更清单、测试回执、草稿摘要、诊断、可否继续。CLI 退出后仍可查。 |
| `engineering_task_continue` | `jobId, prompt, purpose?, executorId?, reviewJobId?` | `jobId` 指输入草稿所属轮次。`purpose` 取 `revise` 或 `review`，默认修订并沿用原执行器。可引用同一输入版本的审查意见。返回全新 `jobId` 和实际续接方式。 |
| `engineering_task_cancel` | `jobId` | 只停这一轮。重复取消返回已知状态，取消父任务才停整条链。 |

`executorId` 只能从宿主返回的可用项中选择。默认建议为 Pi。用户明确指定产品时优先遵守，无兼容资源时说明原因。首版不额外引入按自然语言猜测执行器的路由模型。`acceptance` 是限长文字清单，不能带命令。其他参数严格校验。模型无权提交工作路径、可执行文件、环境变量、任意命令行、原生会话号、身份、上游地址和密钥。

`continue` 由宿主将草稿、审查、权限和续接条件解析成新的派工请求。服务内部复用 `start`。对来自旧检查点的四个 `pi_task_*` 名称保留转换，旧 `start` 固定使用 Pi，重放不会因默认执行器改变而改派。新工具目录只公布通用名称。已有结果查询、取消和发布按原权限核对归属，不能因为当前缺少兼容模型而无法关闭正在运行的任务。

### 3.2 一轮的事务边界

1. 角色工具入口从实际执行记录取得 `roleId / taskId / executionId / windowId / origin`，房间沿用发起执行的 `roomId`。核对主角色席位、任务状态、工具授权、执行器就绪与预算。重复进入先按宿主工具调用号查原派工，参数有变化则拒绝。
2. 选择执行器和模型成员，为这一轮创建 `jobId`。准备工作区，签发短期授权，登记工程、输入版本、调用号和权限快照。登记失败释放未派发的资源。跨数据库和文件系统采用可清理的预备目录与补偿，避免假设它们处于同一个 SQLite 事务。
3. 经私有 `_meta.nowadays` 传输受控启动数据。服务校验协议版本、连接和 `jobId`，启动隔离 worker 并立即应答。启动明确拒绝才清理本次空目录。发送后丢失应答，先按原号查证，无法证明未执行时记 `interrupted_unknown`，保留草稿。
4. 只接收所属连接、当前轮次的事件。宿主记录有界进度，模型代理记录每次上游调用，工具代理记录每次实际派发。服务端回收进程树并报告终态。宿主校验后以 `WHERE status='running'` 结算及写唯一唤醒，重复通知、旧连接及晚到成功不得覆盖既定结果。
5. 同一父任务的待决工程收齐后，由现有调度器唤醒一次。对话回原窗口，群聊回原房间，自主活动回原通道。取消或已结束父任务收到的晚到结果只归档。工程成功不会自动发送角色消息、修改长期记忆、发布或结束父任务。

保留 `running → completed | failed | cancelled | timed_out | interrupted_unknown`。准备、编写、测试和审查等只作为进度或用途。`completed` 表示执行回合正常结束。`verification` 单列 `not_run / passed / failed / unknown`，保留检查项、退出码与对应版本。测试失败可以进入退修，执行器说“全部通过”不能代替测试记录。

### 3.3 通用适配器契约

以下为接口草案。运行时可在原生 ESM 包使用 JSDoc，协议边界用共享 schema 校验。

```ts
type AdapterManifest = {
  id: string
  displayName: string
  protocolVersion: 1
  driver: "sdk" | "cli"
  modelProtocols: ModelProtocol[]
  capabilities: {
    nativeResume: boolean
    workspaceModes: ("review" | "edit")[]
    tools: ("workspace" | "skill" | "mcp" | "shell")[]
    modelOptions: ("maxTokens" | "contextWindow" | "thinkingLevel")[]
  }
}

interface EngineeringAdapter {
  readonly manifest: AdapterManifest
  probe(runtime: ProbeRuntime): Promise<ProbeResult>
  validate(input: ResolvedJob): Compatibility
  run(input: ResolvedJob, runtime: JobRuntime): Promise<AdapterResult>
}
```

- `probe` 使用本机程序版本、帮助与能力探测，区分未安装、版本不兼容、缺少隔离能力和可用。探测不登录、不发模型请求。`validate` 只读校验选中的协议、模型参数、工作模式和续接能力，返回原因码。清单与实际探测能力取交集。
- `ResolvedJob` 只含已解析的任务、受限工作区、模型名和选项、本机端点、可用工具、预算及时限、可选的私有续接引用。适配器可通过受控接口取得本轮凭证，不能取得上游密钥或数据库连接。
- `JobRuntime` 统一提供 `spawn`、`signal`、`emit`、`workspace`、`modelEndpoint`、`toolBridge`。适配器用它创建子进程、向 stdin 提交任务、翻译事件。超时、取消和父进程断开由公共运行器兜底。`status / result / cancel` 全部由公共层实现。
- 标准事件含 `jobId, seq, at, kind`。`kind` 取 `started / progress / tool_started / tool_finished / diagnostic / artifact`。单轮事件按序去重，缺失时回读快照。`AdapterResult` 提交正常结束或失败、摘要、私有会话引用、诊断。任务唯一终态由宿主写入。
- 新增同类产品时仅在 `adapters/<id>/` 增加清单、适配器、离线事件样例和契约测试。构建时拒绝重复 ID 和不识别的协议版本。设置页和角色目录从清单取值。若新产品需要全新的模型协议、鉴权或权限种类，先扩展相应公共接口，再接入适配器。

### 3.4 宿主与服务之间的握手

1. MCP 建连后，宿主校验受管服务身份和协议版本。通过内部只读能力查询取得 `{ protocolVersion, executors, capabilitiesRevision }`。查询走私有控制通道，普通角色工具清单只含第 3.1 节的五个操作。执行器未安装时仍能读取状态和历史。
2. 宿主按清单筛选成员，用不包含凭据的备选参数调用服务预检。服务执行适配器的 `validate`。只有通过预检，宿主才登记新工程并签发本轮授权。启动时再次核对版本和能力修订号，防止探测到启动之间 CLI 被更换。只读预检不能消费轮询名额。
3. 派工消息的公开部分只包含任务参数，私有部分带 `{ version, jobId, executorId, attemptId, expiresAt, workspace, modelEndpoint, toolAccess, resumeRef? }`。`attemptId` 由宿主生成。重发相同接单消息返回原记录，内容不一致则拒绝。保存用于比对的业务参数摘要，排除密钥和可轮换租约。
4. 进度和终态通知使用 `notifications/nowadays/engineering-progress` 和 `notifications/nowadays/engineering-terminal`。按原 MCP 连接实例、`jobId` 和 `attemptId` 三者匹配。服务重启无法凭旧 ID 接管新任务。终态通知丢失时可以按原号读回结果，查不到时保持未确认。早于启动应答的终态同样由已登记记录接收，迟到的启动应答不能把它改回运行中。

## 4. 使用现有工程模型池接 API

### 4.1 协议和计费

| 工程池服务协议 | Pi SDK | Codex CLI | Claude Code CLI |
| --- | --- | --- | --- |
| `openai-chat` | 可用 | DeepSeek 官方根可走 Responses | DeepSeek 官方根可走 Messages |
| `openai-responses` | 可用 | 首版唯一入口 | 跳过 |
| `anthropic-messages` | 可用 | 跳过 | 首版唯一入口 |
| `google-gemini`，含当前 Vertex 路线 | 可用 | 跳过 | 跳过 |

表中可用表示有对应协议入口。上游还须支持所选模型、流式事件、工具调用格式和必要请求头。仅能回答普通文本的兼容端点可能在工具调用、长上下文或缓存上失败。模型名称不能证明协议。首版不增加 Chat、Responses、Messages 互转，也不把工程池指向角色对话绑定。

用户在「模型服务」里保存真实地址与凭据，在「工程」里把服务及具体型号加入有序池，给各执行器勾选允许的成员。若目前只有 Gemini，Pi 可以继续用。要用另外两项，需有支持 Responses 的服务和支持 Messages 的服务。同一家网关若提供两种协议，可在现有模型服务中分别配置对应入口。无需在 CLI 内再保存同一把密钥。

使用工程池时，请求费用归属该服务所用的上游 API 账户。首版不导入个人登录、不代管订阅凭据，也不无提示地动用 CLI 自带额度。未来若需要「使用本机账号」，另设显式认证模式，同时说明宿主不能保证同等的计费可见性、型号锁定和网络控制。[Claude Code 网关计费说明](https://code.claude.com/docs/en/llm-gateway)与[Codex 自定义模型提供方配置](https://learn.chatgpt.com/docs/config-file/config-reference)说明了两者的接入方式。

### 4.2 分配算法

建议扩展 `EngineeringPool.discover / allocate`，统一接收 `roleId, taskId, executorId, purpose, requiredCapabilities`。就绪检查与实际分配使用同一筛选函数，只有真正分配才推进游标。

1. 校验受托管总开关、主角色绑定、执行器开关、版本与能力。DL-71 下，原链已取得的本机授权可沿用到原链结束。不能借 Pi 原任务的授权启动已关闭的 Codex 或 Claude。
2. 取有序池，按执行器允许列表、模型协议、必需选项和资源状态求交集。允许列表引用 `resourceId + 规范化型号`，沿用 `keyOf` 规则。规格来自模型服务，设置不能声明虚假的协议。区分永久不兼容、临时冷却、维护、未安装和未配置。
3. 当前 `chainModels` 仅回读服务和型号，并以同键覆盖池成员。改为记录执行器、成员及必要选项的本机授权快照。原链续用不能丢失 `maxTokens / contextWindow / thinkingLevel`，也不能获得新增的系统权限。成员删除、协议变更和真实凭据失效按当前资源状态明确报错。
4. 优先级模式取第一条就绪成员。轮询模式按 `executorId` 各记一个上次成功分配的成员键。故障冷却沿用全局成员键，默认 180 秒，429 给出更长有效 `Retry-After` 时以其为准。维护不计入源故障。CLI 缺失、版本错误、用户取消、工具错误和草稿测试失败不触发源冷却。
5. 一轮固定一个执行器、一个服务和一个型号。上游失败结束本轮，下一轮再按池策略选择。已经派发的命令、工具或写入不因断线自动重放。明确选定的产品缺少可用成员时返回原因与可选项，禁止静默切到其他产品。跨产品接手必须有明确的新派工。
6. 选项按能力协商。Pi 沿用 `resolveModelSpec`。CLI 只映射该版本和该型号已支持的选项。影响硬上限或权限的条件无法落实时阻止启动。提示性质的偏好可显式标记未采用，回执列出实际配置。不能向用户谎报已限制开销。

**混合池示例**　假设池依次为 A（Gemini）、B（Responses）、C（Messages）、D（Responses）。各执行器获准使用全部兼容成员。优先级模式下 Pi 取 A，Codex 取 B，Claude 取 C。B 返回 429 后，本轮 Codex 失败，下轮可以用 D。Pi 在冷却期间也跳过 B。若 C 被停用且没有同协议候选，新的 Claude 工程显示无兼容成员，其他执行器照常工作。

### 4.3 转发与记账

```text
宿主选出服务和型号，签发绑定本轮的短期租约
    ↓
Codex   POST /v1/internal/model-proxy/responses                  Authorization Bearer <本轮租约>
Claude  POST /v1/internal/model-proxy/v1/messages?beta=true      x-api-key <本轮租约>
Pi      按现有 SDK apiFlavor 访问各自的受限路由
    ↓
模型代理核对本机来源、唯一鉴权头、路由、查询串、有效期和精确型号
    ↓
领取服务调用，按当前同一版配置取址取密，维护及已验证路由规则继续生效
    ↓
上游 SSE → 通用协议回执 → token_usage_records → 原任务与工程详情
```

- `baseUrl` 统一是 `http://127.0.0.1:<临时端口>/v1/internal/model-proxy`。客户端自己拼协议后缀。不得把真实上游地址或永久 API Key 写进 CLI 配置、命令行、工作树、日志或会话包。代理重建上游请求头，继续使用 `CredentialResolver`、网络代理和超时限制。
- 现有 `PiModelProxy.issue` 的令牌同时控制模型和工具。生产建议同一 `jobId` 下分开签发模型、工具作用域，绑定角色、父任务、执行器、服务、型号、协议和期限。模型令牌不可访问工具，工具令牌不可调模型。用量与截止时间由宿主控制，任意一条终止路径统一吊销。
- 每次真实出站先登记唯一 `sourceCallId` 再结算，保留已有的 `dialogue / autonomy` 分类。新增 `executorId / jobId / taskId` 归属，旧 `pi:*` 行不改。新调用号统一 `engineering:<uuid>`。CLI 声称的用量只用于核对，不再加一次。断流保留实际部分用量和未知状态。代理拒绝的请求不产生上游用量。
- 不放开任意路径和模型别名。新 CLI 若引入模型目录、压缩、计数、旁路小模型等请求，需逐项确认协议、权限、费用和降级方式。首版仅支持经验证的推理路径。不能满足时明确报 `ENGINEERING_ENDPOINT_UNSUPPORTED` 或 `ENGINEERING_MODEL_MISMATCH`，不主动尝试个人登录。

## 5. 三个适配器的具体实现

### 5.1 Pi

沿用现有 `@earendil-works/pi-coding-agent`、`createAgentSession`、动态模型注册、`SettingsManager` 和关闭自动重试的配置。保留 Chat、Responses、Messages、Gemini 及 Vertex 的型号处理。把 `workspaceTools` 中的路径校验、读写和 `draft_test` 抽成可独立使用的操作，Pi SDK 只包装其工具定义。`shared-tools.mjs` 调用相同的宿主工具代理。

继续按工具开始、结束事件生成步骤，将 SDK 最后一条助手消息与 `stopReason` 转成通用结果。现有 `SessionManager.inMemory` 随 worker 结束释放。首版声明 `nativeResume=false`，继续开发时加载上轮草稿、目标和复核意见，重新建 SDK 会话。保留现有 Pi 默认权限与产品行为。

### 5.2 Codex CLI

采用官方[非交互模式](https://learn.chatgpt.com/docs/non-interactive-mode)的 `codex exec --json`。按[配置参考](https://learn.chatgpt.com/docs/config-file/config-reference)在单独的 `CODEX_HOME/config.toml` 写入本机服务。提供方设置不写入草稿内的项目配置。只向本轮进程注入 `NOWADAYS_ENGINEERING_TOKEN`。以下为已验证的核心配置，端口和工程工具桥由宿主填入。

```toml
model_provider = "nowadays"
approval_policy = "never"
web_search = "disabled"

[model_providers.nowadays]
name = "Nowadays"
base_url = "http://127.0.0.1:<port>/v1/internal/model-proxy"
wire_api = "responses"
env_key = "NOWADAYS_ENGINEERING_TOKEN"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0

[agents]
enabled = false

[features]
shell_tool = false
multi_agent_v2 = false
```

- 使用 argv 传 `exec --sandbox read-only --json -C <受控目录> -m <型号> -`，任务从 stdin 输入。仅对已验明由宿主管理的非 Git 临时目录附加 `--skip-git-repo-check`。按本轮工具清单注册必需的 `mcp_servers.nowadays`，允许写入时通过草稿工具桥操作。`approval_policy` 只决定是否交互，不能单独保证隔离。
- 按 JSONL 处理 `thread.started`、`turn.started`、`item.*`、`turn.completed` 和 `turn.failed`。`thread_id` 仅保存为宿主私有引用。续接使用 `exec … -C <目录> --sandbox read-only … resume <指定ID> -`。原生恢复可能继承原目录、可写根和权限，必须在 `resume` 之前重设并复核。禁用 `--last`。
- 本机版本会将模型元数据缺失报告为 `item.completed` 内的 `error`。保留诊断，结合模型是否精确命中、能力是否满足、回合终态、进程退出码和宿主回执判定。不得按日志里出现的单个单词判断成败。缺失元数据会影响上下文和工具选择，生产需按型号探测真实兼容性。
- 本机禁用 shell 与子代理后仍能见到资源查询、图像查看、目标操作等内置工具。生产需检验实际工具集合和目录可见范围，无法满足工作区策略时禁用该组合。仅靠进程所在目录或 `read-only` 不足以证明文件读取受限。

### 5.3 Claude Code CLI

采用 [Claude Code 非交互模式](https://code.claude.com/docs/en/headless)，通过 [Messages 网关](https://code.claude.com/docs/en/llm-gateway-protocol) 连接宿主。进程环境设置独立的 `CLAUDE_CONFIG_DIR`、`ANTHROPIC_BASE_URL=<本机代理根>` 和 `ANTHROPIC_API_KEY=<本轮模型租约>`。清除个人账号、其他云厂商与备用令牌相关的继承变量。

- 以 `-p --bare --restricted --permission-mode dontAsk --tools "" --strict-mcp-config --mcp-config <受控清单> --allowedTools <本轮工具名> --output-format stream-json --verbose --model <型号>` 启动，stdin 输入任务。空字符串是独立参数。按 [CLI 参数说明](https://code.claude.com/docs/en/cli-reference)，显式注入的 MCP 仍有能力执行操作，必须由宿主限定工具和权限。
- 在本机测试中将 `ANTHROPIC_DEFAULT_HAIKU_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL` 和 `ANTHROPIC_DEFAULT_OPUS_MODEL` 均指向本轮型号。禁止备用型号与未授权的后台调用。最终以代理核验的请求为准。保留 Messages 所需的 `anthropic-version`、支持的 `anthropic-beta` 和 `?beta=true`。可选的 `count_tokens` 路由尚未接入。
- 从 `system.init` 取得 `session_id`，解析 `assistant / user` 中的工具调用和结果，要求最终 `result.subtype=success` 且未标记 `is_error`。按明确 ID 传 `--resume <id>`。不用最近一次会话。命令输出可能包含历史累计成本，沿用宿主逐次计量。
- 关闭可选网络功能和自动更新。网关只覆盖指定推理路径，不能证明所有外连已被阻断。网络策略要在进程边界落实，不能把环境变量当作完整的网络隔离。

## 6. 工程工作区、共享工具与安全

### 6.1 公共能力

| 能力 | Pi | 两个 CLI | 一致性要求 |
| --- | --- | --- | --- |
| 草稿查询与修改 | SDK 工具包装 | stdio MCP 工具 | 调同一套 `read / write / edit`。宿主指定工程根，检查实际路径、目录联接、符号链接和硬链接，拒绝越界。审查用途仅给读权限。 |
| 测试 | `draft_test` | 同一实现的桥接调用 | 复用当前 Node 权限、文件类型、超时和输出限制。测试在隔离副本中运行，按原输入版本记录结果。 |
| Skill | 按需读或运行 | `skill_read / skill_run` | 只传可见摘要和不透明 ID，沿用父任务授权。需执行脚本时单独检查权限，审查轮不发运行权限。 |
| 一般 MCP | SDK 动态注册 | 宿主生成的 MCP 工具目录 | 宿主认证服务身份并筛选，回执经过清洗和幂等处理。重名时用可逆的本轮映射表，兼顾 CLI 对名称长度与字符的限制。 |
| Shell | 沿用原用户授权 | 首版建议关闭 CLI 原生 Shell | `allowShell` 是权限上限。任意命令须被单独授权并有隔离与进程回收保障。普通草稿编辑和受限测试无需开启 Shell。 |

- 将 `PiJobTools` 的服务身份排除及禁止名称同步覆盖旧名称与 `engineering_task_*`。阻断再次派工、管理设置、发布、桌面接管、私有接口与未批准的命令。按真实资源身份、原工具名和本轮允许列表判定，不能依赖改过的展示名。审查轮仅开放已知只读能力，未知外部工具默认不传。
- 桥只代理宿主审核过的工具，按 `jobId + 连接命名空间 + 原调用号` 保存调度键。保留同一次调用的重试键，重启后不能把新的 MCP 序号当成旧调用。已登记同键同参取原回执，参数冲突拒绝。只有本地自增号且无法判断副作用是否发生时，先查证记录，禁止自动重试写入。已派发但未确认的结果标为 `unknown`。
- 本轮的工作目录与私有配置分离。保留 [ExtensionFiles](../../../apps/backend/src/application/extensions/extension-files.ts) 的 `0-pi-jobs/<jobId>/<extId>` 作为兼容存储，路径仅由服务生成。会话、临时授权和 `steps.json` 放在发布树之外。保留现有最近 50 条步骤，工具参数、尾部输出与错误先脱敏再限长，禁止原样展示终端输出或推理内容。

### 6.2 运行器

本机发现只读探测产品存在性并解析可信的绝对可执行路径。Windows 可从 npm 启动脚本定位真正的 `.exe`，Node 项目则用已验证的运行时与固定入口。无权解析的脚本提示用户在本机配置，不通过字符串拼接交给 shell。进程使用 `shell:false`、`windowsHide:true` 和最小环境，禁用不受控的项目钩子、自动导入、个人插件和其他 MCP。模型无法修改程序路径、进程参数模板或配置目录。

进程树、超时、信号、stdout 行大小、stderr 总量、空闲和总调用次数均由公共运行器控制。CLI 配置目录不随草稿导出。运行器检查工作区和网络隔离能否落实，尤其要覆盖 Windows 子进程、桥进程和工作区外读取。达不到时返回 `ENGINEERING_ISOLATION_UNAVAILABLE`。临时租约短时有效，防止工具和脚本继承模型租约。不能声称本机临时目录已构成操作系统沙箱。

## 7. 多轮精修、独立审查和发布

### 7.1 三种工作方式

- **首次执行**　沿用原扩展工程准备逻辑。宿主提供所需的最小需求、允许访问的材料与验收条件，不向 CLI 复制整段角色对话、私人记忆或个人配置。
- **按版本继续**　所有适配器都必须支持。上轮退出、子进程回收后，宿主按安全相对路径和文件内容生成稳定摘要，记录源版本、变更清单与测试结果。排除内部目录、凭据和会话。通过冻结副本构造新轮次的工作区，原版保持不变。跨执行器、独立审查、会话缺失及权限变化时走这条路径。
- **按原生会话继续**　可选优化。只在同角色、同一有效父任务、同目标、同执行器、同一兼容版本、同模型绑定、同权限范围、同一可验证目录且独占时启用。CLI 会话 ID 放在受管本机存储，每轮发新租约。对必须复用固定目录的 CLI，用独立的会话工作副本，每轮结束冻结到独立的 `jobId` 目录。复用前重新核对内容摘要、根目录和权限。首版若仅支持一轮一目录，可直接用版本续接。

输入的 `jobId` 必须属于当前角色及当前父任务，目标扩展由源工程推导。续接用持久化的 `parentJobId` 表示，不改变原轮终态。`reviewJobId` 必须指向审查同一版输入的已完成工程。原会话在派发前就不可用且有可信快照时，可明确返回 `continuationMode=artifact`。已派发后发生异常则保留现场，先查证副作用。

### 7.2 从用户需求到发布的例子

假设用户说“做一个显示近期纪念日的桌面扩展，空数据也要能打开。先让 Codex 写，Claude 独立检查，再修到通过。”全程只有一个角色任务。

| 工程 | 主角色动作 | 输入与产出 |
| --- | --- | --- |
| J1 | `start(extId, executorId=codex)` | Codex 实现并自测。宿主冻结版本 H1。 |
| J2 | `continue(J1, purpose=review, executorId=claude)` | Claude 新会话只读 H1 和验收条件。若发现空数组访问异常，写出复现条件和证据，不写 H1。 |
| J3 | `continue(J1, purpose=revise, reviewJobId=J2)` | 回到 J1 的执行器。修订 H1，补空数据测试，形成 H2。J2 只提供审查意见。 |
| J4 | `continue(J3, purpose=review, executorId=claude)` | 按 H2 复验，H1 的签审不能沿用。主角色可以额外调用系统试用能力。 |
| 交付 | 主角色调用现有 `app_extension_publish_work(jobId=J3)` | 宿主核对 J3 归属、H2、检查项和发布权限，把同一版本交给 `ExtensionHost`，读取实际发布回执再回复用户。 |

一般小修改可以一轮完成。是否增加独立审查由父任务的要求与风险决定。没有通过验收时，主角色在剩余预算和轮次范围内退修。重复失败且没有新证据、预算耗尽或需要用户取舍时，保留草稿并明确剩余问题。制卡原有的多轮审稿仍由制卡流程承接。

发布时必须使用已核实的不可变文件集，校验与交付使用同一份内容，避免校验后目录又被修改。拒绝从审查轮、进行中、未确认、已取消或摘要不一致的工程直接发布。历史草稿仍然可读，若缺少摘要，重新检查并生成新候选版本，避免把既往草稿当成已通过验收。沿用手工制作入口，不给 CLI 单独的发布通道。

### 7.3 异常与取消

| 条件 | 处理 |
| --- | --- |
| 找不到 CLI、协议不匹配、缺少权限 | 派工前返回 `ENGINEERING_EXECUTOR_UNAVAILABLE`、`ENGINEERING_NO_COMPATIBLE_MODEL` 或具体能力错误，附可用产品和原因。避免产生空任务。 |
| 服务已接单，启动应答丢失 | 按原调用号和工程号查证。禁止自动新建另一轮。同一服务保留有界的已接单索引，持久化事实以宿主库为准。 |
| CLI 退出为 0，但无成功终帧、代理失败或没有有效模型回执 | 明确失败时记 `failed`。执行后果不明时记 `interrupted_unknown`，保留已有文件、用量和诊断。 |
| 到期、用户取消、角色停止 | 宿主先禁止新调用、吊销本轮租约，再通知拥有该任务的连接终止进程树，等待清理。已派发的外部操作只查结果。连接断开时宿主也要有超时兜底。 |
| 进程崩溃或宿主重启 | 沿用现有恢复规则，未确认工程归档为 `interrupted_unknown`。本机检查草稿、旧进程与未提交工具回执，不自动重跑。 |
| 工程成功但测试红灯 | 记录 `completed + verification=failed`。交还主角色修订，禁止拿失败的测试作为发布证据。 |

## 8. 配置、存储与迁移

### 8.1 用户设置和主角色代办

保留 [工程设置与事件路由](../../../apps/backend/src/http/routes.ts#L209)。建议在设置返回中增加 `defaultExecutorId` 和 `executors[]`。下例仅展示配置字段，型号与资源 ID 是示例。完整的成员清单只有一份。

```json
{
  "enabled": true,
  "mode": "priority",
  "allowShell": false,
  "defaultExecutorId": "pi",
  "members": [
    { "resourceId": "svc-r", "modelName": "response-model", "enabled": true },
    { "resourceId": "svc-m", "modelName": "message-model", "enabled": true }
  ],
  "executors": [
    { "id": "pi", "enabled": true, "allowedMembers": null },
    { "id": "codex", "enabled": true, "allowedMembers": [
      { "resourceId": "svc-r", "modelName": "response-model" }
    ] },
    { "id": "claude", "enabled": true, "allowedMembers": [
      { "resourceId": "svc-m", "modelName": "message-model" }
    ] }
  ]
}
```

- `allowedMembers=null` 表示接受全部兼容成员，`[]` 表示未分配。以上是用户已启用两项 CLI 的示例。旧配置迁移后默认 Pi 沿用原池，CLI 只显示探测结果，等待用户显式启用和分配。全局启用仍取自同一受管工程资源与主角色绑定。执行器开关与工程总开关分别判断。
- `GET /v1/engineering/settings` 返回安装情况、版本、支持协议、兼容成员数、就绪原因和重试时间。`PUT` 支持部分更新，验证引用和重复项。保留旧客户端不带新增字段的写入。删除池成员应同时提示受影响的授权，禁止把失效的空列表改成全选。
- 本机可显式重新探测版本。探测只读、无费用。真实上游试调单列并说明会消耗额度。`GET /v1/engineering/jobs` 与 `GET /v1/engineering/events` 的快照加入执行器、用途和轮次。保留当前取消路由及其旧别名。只返回用户需要的信息，绝对路径和会话目录不交给角色模型。
- [主角色设置工具](../../../apps/backend/src/application/role/admin-settings.ts#L46)的 `engineering_get` 可读安全摘要。`engineering_save` 现有严格白名单只接受 `mode / members`，继续保持。由用户决定可用产品、默认项、本机路径、成员授权和 Shell 上限。主角色可按任务在获准的范围内指定执行器，不能通过改池成员为关闭的产品恢复权限。

### 8.2 数据变化

| 位置 | 建议增量 | 旧数据和迁移 |
| --- | --- | --- |
| 应用库 [schema-app](../../../apps/backend/src/storage/core/schema-app.ts) | `engineering_settings` 增默认执行器与配置修订号。新增 `engineering_executors` 存本机开关、程序引用与允许成员。账本增加可空的工程、执行器和父任务字段。 | 实施前为 V20，本次迁移至 V21。保留总开关、池顺序、轮询模式、成员参数、既有凭据引用。不要按三个产品复制服务或密钥。 |
| 角色业务库 [schema-business-base](../../../apps/backend/src/storage/core/schema-business-base.ts) | `engineering_jobs` 增 `executor_id, executor_version, dispatch_key, parent_job_id, purpose, review_job_id, continuation_mode, input_digest, output_digest, verification`。可变长的检查证据分表或置于受管目录。 | 实施前为 V55，本次迁移至 V56。旧行按 Pi 解释。为非空 `dispatch_key` 建按角色和原工具调用号唯一的索引。`engineering_wakes` 保留原行与唯一性，不因换前缀再次唤醒。 |
| 本机私有状态 | 按工程保存有效链授权、工作区引用和受限的原生会话句柄。过期、父任务结束或角色删除时清理。短期令牌仅驻内存。 | 不把明文授权、CLI 会话、凭据、本机路径或私有配置加入角色包。 |
| [角色迁移](../../../apps/backend/src/application/transfer/role-transfer-data.ts#L139) | 允许迁移执行器展示名、轮次、结果与可移交摘要，导入只作历史。 | 继续把迁移中的未完成记录转为未知。空 `work_dir` 或导入的记录不能恢复本机授权，也不能定向发布本机目录。 |

资源别名 `nowadays-pi` 随旧安装继续解析到同一个受管服务。若引入新服务名，两者都受隐藏和禁用规则保护，复用旧资源 ID 与绑定。兼容处理集中在注册和反序列化边界。同步检查 [动态记录](../../../apps/backend/src/storage/conversation/feed-actions.ts)、工具描述、任务提示、角色删除、停止与导入回放，清除对 `pi_task_*` 前缀的业务依赖。新旧服务通过协议版本握手，旧服务只公布 Pi 能力，不能接收 CLI 工程。

## 9. 实施次序与验收

| 次序 | 交付内容 | 验收条件 |
| --- | --- | --- |
| 1 | 保留现有启动命令，把 `ManagedPi`、服务端和 worker 分离出公用服务、契约、进程运行器、Pi 适配器 | 只有 Pi 时旧工程设置、四个旧工具重放、手工发布、进度、取消、原窗口与自主回执全部保持。不得同时运行两套调度器。 |
| 2 | 数据迁移、执行器清单、兼容筛选、租约作用域、通用计量与回执 | 旧库可升级。混合池按协议分配，游标独立，故障冷却共享，停用后只有原链可续用。错型号、越权路由、跨工程和伪造通知均被拒绝。 |
| 3 | 提取工作区操作、测试和受限工具桥 | 三种执行器共用目录检查。只读审查不能写文件、执行脚本或借其他工具派工。重放只执行一次。中断后的未知写操作不会被再次发送。 |
| 4 | Codex CLI 和 Claude Code CLI 适配器、版本检测、配置隔离与事件翻译 | 使用两款本机 CLI，分别通过模拟上游验证正常流、终帧缺失、拒绝鉴权、辅助请求、超时、进程树退出和工具失败。验证全过程不依赖个人配置。 |
| 5 | 草稿冻结、跨产品审查、按版本续接和有条件的原生续接 | 完成第 7 节示例。旧稿不被覆盖，审查不继承编写者会话，测试失败不能直接发布。原生续接失败不会导致重复开发，重启后可查到原工程。 |
| 6 | 设置、进度、诊断、工具文案和打包收口 | 旧安装升级只启用原有 Pi 配置。模拟第四个执行器只增加适配器目录和测试。按产品覆盖真实 API 与 Windows 安装环境，单独留证并独立复核。 |

建议先保持 Pi 为默认，采用按执行器逐个开放的方式。未达到兼容要求的产品显示具体缺口。回退时只关闭新派工，已有任务按 DL-71 完成或被用户取消，保留历史、回执和草稿。切回 Pi 不需要重新配置任何模型服务。

### 设计时的验证清单

1. 纯离线测试用可控 CLI 替身、脚本化上游和模拟时钟。覆盖并发任务、同一会话抢占、进程丢失、错序终态、重复调用、配置变更、限额、冷却、损坏 JSONL、未知事件、流式用量、重启及迁移。不把真实 CLI 安装列为普通 CI 前提。
2. 可选本机验收验证真实 CLI 的版本与能力。重点测实际可见工具、隔离目录外读取、环境变量继承、模型与工具的令牌隔离、取消后的残余进程和晚到回执。检查安装包无 npm 全局路径假设。
3. 真实服务联调按用户指定的工程池成员，分别验证首次调用、工具回合、上下文压缩与续接，核对模型、真实费用和失败处置。再用同一份小型扩展需求对比首轮通过率、修复轮数、耗时和用量。独立复核后再判定能否默认开放。

## 10. 2026-12-12 本机设计验证

### 范围与复现

在 Windows 使用 Node 24、当前后端源码、Pi Coding Agent SDK 1.6.1、本机 Codex CLI 0.172.0 和 Claude Code 2.1.332。两款 CLI 实际运行，模型服务由本地程序生成 SSE 响应。使用临时应用库、角色、工程目录、个人目录替身、随机测试凭据和回环地址。未使用用户真实 API 密钥或付费模型，也未改用户 CLI 配置。

从 `apps/backend` 使用 Node 24 运行以下 Pi 基线检查。本机 CLI 探针与原始记录位于本地忽略目录 `test-results/engineering-agent-design/`，不随仓库分发。探针的第二条命令以两个已安装的真实程序绝对路径为参数。复核脚本还会读取第一条检查保存在 `test-results/nowadays-engineering-design-pi.log` 的日志。

```text
node --import tsx --test tests/integration/pi-wire-protocols.test.ts tests/integration/pi-shared-tools.test.ts tests/integration/engineering-settings.test.ts tests/integration/engineering-dispatch.test.ts tests/integration/pi-lease.test.ts
node --import tsx ../../test-results/engineering-agent-design/probe-draft.mjs codex <codex.exe> claude <claude.exe>
node ../../test-results/engineering-agent-design/verify.mjs
```

临时脚本为每个产品单独配置一个兼容成员，调用真实 `EngineeringPool.allocate` 和 `PiModelProxy.issue`，每轮签新租约。首次由脚本化上游要求 CLI 调用测试桥。桥经 `PiToolProxy` 查工具并以相同调用号重复请求两次。后端只派发一次本地样例 MCP。续接时用上一轮原生会话 ID，第二个受控工具在临时目录调用原 `workspaceTools` 写入固定算术测试、回读并用 `draft_test` 运行。最终以回执标记、实际文件、账本和退出状态交叉核对。

| 观察项 | Codex CLI | Claude Code CLI |
| --- | --- | --- |
| CLI 到宿主 | `/responses`，Bearer | `/v1/messages?beta=true`，`x-api-key` |
| 实际上游路径 | `/v1/responses` | `/v1/messages?beta=true` |
| 首次及指定 ID 续接 | 两轮退出码 0，均为 `turn.completed` | 两轮退出码 0，均为 `result.success` |
| 续接证据 | 同一个 thread，首个请求含上一轮答复与工具结果 | 同一个 session，首个请求含上一轮答复与工具结果 |
| 工具去重 | 提交 2 次，派发 1 次，角色库 1 份成功回执 | 提交 2 次，派发 1 次，角色库 1 份成功回执 |
| 原 Pi 的草稿写入、读取和受限测试 | 固定样例通过，结果进入后续请求 | 固定样例通过，结果进入后续请求 |
| 模型代理与计量 | 4 次成功流式请求，4 条账本记录 | 4 次成功流式请求，4 条账本记录 |
| 错型号与撤约 | 两轮合计 4 次 403，上游增加 0 次 | 两轮合计 4 次 403，上游增加 0 次 |

Pi 相关五个测试文件共 **28 项通过，0 项失败**。两个 CLI 最终一组共 **4 个真实进程回合、8 条成功模型记录、8 次拒绝、2 次实际外部工具派发**。检查 stdout 和 stderr 没有发现测试令牌或模拟上游密钥。旧账本使用 `pi:` 前缀，印证了增加执行器归属的必要性。Codex 两轮均报告隔离目录中缺少测试型号元数据，仍取得预期协议回执，已列为适配诊断。

**证据边界**　本次验证复用了当前模型与工具代理，并通过测试桥复用了 Pi 草稿工具。原型没有经由生产 `ManagedPi` 启动两个 CLI，也没有把它们注册为用户可选的正式执行器。测试桥只允许固定样例。尚未验证混合池自动筛选、拆分后的令牌、生产级文件与网络隔离、真实上游兼容性、自然语言编程质量、跨产品发布和异常恢复。以上为实施前自验，不能替代产品验收。

本次运行 `node scripts/verify.mjs fast` 通过 8/8 项，包含后端 1,185 项测试。`check-docs.mjs` 与 `check-repo-hygiene.mjs` 均为零错误。`STATUS.md`、`conversation-store.ts` 和 `character-tokens.css` 的既有大小预警保留。

## 11. 六步实施与主进程复核

**2026-12-12，Windows x64，Node 24.22.2。** 三名 6.3 Astra medium 子代理分工开发，主进程整合宿主并用独立样例核对派工、实际文件、回执、用量、界面和进程退出。

### 11.1 用户入口与协议选择

在「设置 → 工程」保留一个工程模型消耗池。新安装和旧配置默认用 Pi。使用 CLI 时先选模型服务和型号加入池，再展开产品，检测版本、选定允许的成员并启用。可设置默认执行器，或让主角色在本轮指定。只想给某一款产品使用某一服务时选「仅选中的成员」。个人 CLI 登录信息、模型服务密钥和其他产品的程序配置各自独立。普通 MCP 页面不会多出三个服务。

实测使用一份 DeepSeek 官方 Chat 服务，型号 `deepseek-flash`。在[协议路由](../../../apps/backend/src/mcp/engineering-route.ts)中保留兼容的原协议，仅在官方 Chat 根且执行器需要不同协议时选用对应地址。兼容性由包内清单声明。官方支持的入口见 [Responses API](https://api-docs.deepseek.com/zh-cn/guides/responses_api/) 和 [Anthropic API](https://api-docs.deepseek.com/zh-cn/guides/anthropic_api/)。第三方网关例如 [OpenCode Go](https://opencode.ai/docs/go/)有自己的地址和鉴权，不能把网关凭据改投 DeepSeek 官方服务。

| 实际执行器 | 真实请求路径 | 请求成功 | 输入 / 输出 Token | 文件核验 |
| --- | --- | --- | --- | --- |
| Pi SDK 1.6.1 | `/chat/completions` | 2/2 | 4,701 / 62 | 写入后读盘相符 |
| Codex CLI 0.172.0 | `/responses` | 2/2 | 15,429 / 130 | 写入后读盘相符 |
| Claude Code CLI 2.1.332 | `/anthropic/v1/messages?beta=true` | 2/2 | 3,781 / 68 | 写入后读盘相符 |

三个真实小任务均经正式宿主和工程服务。每项各一次工具调用和一次最终回复，共 6 次可能计费的请求，账本合计输入 23,911、输出 260。仅发送固定验收样例。复用本机已配置的官方服务凭据，未改用户模型服务、工程池、CLI 登录或默认选择。以上统计只覆盖本组实测，费用以服务账单为准。联调后把协议选择从产品名改为清单能力，并补强路由检查，使用离线协议测试和本机 CLI 复验，未再次请求付费服务。

### 11.2 六步交付

| 步骤 | 落点与复核 |
| --- | --- |
| 1. 统一委派 | [ManagedEngineering](../../../apps/backend/src/mcp/managed-engineering.ts)只装配一个实例，席位、取消、任务等待与发布都接入它。旧宿主名为同一实例的别名。角色看到五个 `engineering_task_*` 操作，继续请求由宿主解析为新一轮。旧四个名称仅供恢复。 |
| 2. 共用模型和记账 | [EngineeringPool](../../../apps/backend/src/mcp/engineering-pool.ts)按清单、授权、硬限制、状态和原链选择，执行器独立轮询，同一成员共享冷却。应用库 V21、角色业务库 V56。模型与工具使用不同短期令牌，账本记录工程、执行器、父任务和实际协议。 |
| 3. 工作区与授权 | [工作区目录](../../../apps/pi-mcp/src/workspace/catalog.mjs)提供统一读写、隔离副本测试和按调用编号去重。共享工具另经宿主代理。只读轮只授予 `read`，输入及输出摘要必须一致。检查跨目录、硬链接、未知副作用、重放和未授权调用。 |
| 4. 两款 CLI | [公共运行器](../../../apps/pi-mcp/src/runner/cli.mjs)负责参数化启动、清洁环境和事件上限。[适配器目录](../../../apps/pi-mcp/src/adapters/)分别处理原生会话、权限、参数及终态。真实程序配模拟上游分别试验断流、401、取消和超时，八项均仅到达上游一次，均未成为可发布稿。 |
| 5. 多轮与发布 | [冻结与复制](../../../apps/backend/src/application/extensions/extension-files.ts)按相对路径及内容形成摘要。派工幂等键复用原编号，异参拒绝。接单应答丢失先向原连接查证。输入稿、审查意见、修复稿与发布候选按摘要关联。旧稿被篡改、拿错审查版本及失败测试均阻断相应操作。 |
| 6. 设置与交付 | [工程执行器设置](../../../apps/desktop/renderer/src/components/config/EngineeringExecutors.tsx)、后台进度、近期结果和[官方手册](../../../apps/backend/assets/skills/nowadays/references/settings.md)已更新。Windows 暂存资源复制到仓库外后，在无全局 Node 路径的环境中启动，找齐三份清单，Pi 工程、扩展、离线对话和关停通过。 |

### 11.3 多轮样例与复现

以下使用本机真实程序、隔离库和脚本化回环上游。模型回答由样例固定，用来检查执行链，不能从这个样本推断模型的编程质量。

1. Codex 写入扩展，故意让 `answer` 返回 41。测试要求 42，首次验证失败，拒绝发布。版本摘要前缀为 `3c1466393694`。
2. Claude 在新上下文只读该版本，确认 41。输入不含编写者的私有会话标记，无法修改或发布。
3. Codex 按明确的原生会话续接，带回同版意见并修复，复测通过，生成 `699733438e0d`。
4. Claude 独立读回 42，旧版意见不能用于新版修订。
5. Claude 跨产品接手，按冻结稿新建上下文。
6. Claude 原生续接上一步并复测通过。主角色选中第 3 轮核验稿发布，回读 `v1` 源码得到 42。六轮成功模型请求共 16 次，两个产品各 8 次。八项异常注入另计。

从 `apps/backend` 执行 `node --import tsx scripts/verify/engineering-cli.mjs` 可复现以上样例，需已安装两款 CLI。自动化套件不要求本机预装 CLI。可选的 `node scripts/verify/engineering-live.mjs --live` 使用显式的 `NOWADAYS_LIVE_ENGINEERING_{EXECUTOR,PROTOCOL,BASE_URL,MODEL,KEY}` 环境变量，仅检查文字连通性，可能计费。未传入 `--live` 不请求真实服务。

### 11.4 实际边界

- 产品扩展点为 `apps/pi-mcp/src/adapters/<id>/manifest.json` 和 `index.mjs` 的 `run(job, runtime)`。[第四款模拟执行器测试](../../../apps/backend/tests/integration/engineering-executors.test.ts)验证只增加目录可完成清单发现、显式授权、协议分配与模块加载。它没有实现第四个商业产品。全新协议或工具命名规则需要先扩展公共转发与授权校验。
- 实际采用 MCP 服务版本 2、派工元数据版本 1 和每轮随机值。宿主直接读取随包清单。独立探测只取程序版本，不执行设计草案中的完整能力协商。进度来自运行列表与有界步骤日志。临时目录与工具白名单不能提供整机文件或网络沙箱，用户应选择可信程序。
- 发布校验区分 `not_run` 和 `passed`。未运行受限测试的工程允许主角色根据其他验收依据决定是否发布。修复和独立审查按任务需要安排，不强制所有请求走六轮。原生会话仅短期保留，已派发的失败轮不自动重跑。
- 桌面自动化覆盖两种主题、1280×800 和 720×540，无横向溢出。Tab 可移到折叠标题，Enter 展开，空格切换开关和成员。默认选择通过原生选值事件验证。取消一个工程时其余继续，全部结束后原窗只唤醒一次。关停后进程树清空，重启后保留已取消状态。
- 未验证真实上游的长上下文压缩、开放式代码质量比较、所有平台的 CLI 版本组合或完整分发包安装。Windows 验收使用打包暂存目录。

### 11.5 复核记录与注意事项

- 子代理自验后，主进程运行 `node scripts/verify.mjs fast`，8 组通过。内含后端 1,196 项、工程服务 24 项、渲染器 389 项和桌面壳 50 项。`npm run lint:ui` 无新增违规。渲染器构建成功，Vite 保留主包体积提示。
- 在 `apps/backend` 用项目自带 Node 24.22.2 单独运行 `node scripts/verify/accept-offline.mjs`，21 项通过，源码校验一致。一次并行复跑碰到打包脚本重建 `dist`，测试暂时读不到系统 Skill 样例。分开运行后 1,196 项全部通过，无跳过。此处与上一项的后端测试为同一套用例。
- `npm run prepare:win` 通过。Windows 脱仓用例逐一核对包内执行器及资源清单，以清单里的服饰标识替代早期写死的数量。Electron 专项覆盖 `engineering-executors`、`engineering-capsule` 和 `managed-backend-shutdown`。默认选项使用测试辅助函数赋值，其余开关、成员和折叠区用键盘事件验证。
- 本地忽略目录 `test-results/engineering-agent-design/acceptance.json` 汇总上述联调和自动化证据，不含模型服务凭据、会话号及用户工程目录。真实服务验证与脚本化上游分栏记录。
