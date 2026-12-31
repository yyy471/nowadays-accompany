# 存储、记忆与自主执行规范

> 按需核对业务行为与接口约束。历史验收步骤仅供参考，按[本次风险](./testing.md)选测。涉及 `apps/backend/src/{bootstrap,security,storage,domain,application,mcp,skills,http,cli}` 与 `apps/desktop/renderer/src/{App.tsx,pages/{Home,Conversation,Settings}.tsx,conversation/{ChatPane,use-window-session}.ts}`
> **覆盖关系**：整合 [170](../archive/01-backend-prototype/p1-01-contract.md)（角色与存储）、[174 §1～§7 与 §9～§14](../archive/01-backend-prototype/p2-01-memory-agent-contract.md)（记忆、Agent 与本地 MCP／Skill）、[186](../archive/01-backend-prototype/p3-autonomy-development-guide.md)（自主执行）、[190](../archive/01-backend-prototype/p4-recovery-acceptance-report.md)（启动崩溃恢复）、[196](../archive/01-backend-prototype/backend-capability-gap-plan.md)～[199](../archive/01-backend-prototype/p5-gaps-review-fix-record.md)（`GAP-01`～`GAP-06`）、[278 §4](../archive/06-workflow-simplification/project-workflow-simplification-fix-plan.md#4-第一次配置与对话恢复)（首次配置与对话恢复）及 [306 记忆恢复修复](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#26-306-补修独立复验) 的现行规则。

---

## 1. 适用范围、边界分工与上游决定

### 1.1 适用范围

1. **分库存储与密钥保护**：`<app-root>` 目录结构、全局 `app.sqlite` 与每角色独立分库（`business.sqlite`／`execution.sqlite`／`workspace/`）、SQLite PRAGMA 与事务迁移策略、`SecretCipher` 静态密钥封装与跨库提交顺序。
2. **角色实例与初始化**：角色列表（`GET /v1/roles`）、创建及 4 步初始化、幂等重试、设定修订号、当前状态乐观锁，以及工作空间与历史目录维护。
3. **节点执行、工具链与能力补齐**：对话与自主活动共用节点循环、`ModelPort` 的四种协议与 `continuation` 续轮、慢工具自动转后台（`GAP-01`）、角色任务决定（`GAP-02`）、`unknown` 核查补录（`GAP-03`）、本地 stdio MCP 越界防护、Agent Skills 按需加载与随包脚本执行（`GAP-05`）。
4. **记忆形成、检索与演化**：四类后台整理触发与同角色单批串行队列、模型绑定继承（`DL-124`）、按模型容量分批与超长分段（`GAP-04`）、`FTS5 trigram` ＋短词 `LIKE` 混合检索、100 轮低召回精炼、工作空间 Markdown 日记读写与码点分段（`GAP-06`）以及事件／摘要纠错。
5. **自主执行与崩溃恢复**：优先队列与 `nowadays-autonomy` 自定义窗口、`autonomy_budget` 每日点数／工具预留与次日零点恢复、以及进程重启后的完整启动恢复链。
6. **首次配置引导（`278 §4`）**：桌面空白态创建角色、模型绑定返回、`开始对话（先恢复活动）` 与对话页 `waitReason` 就地恢复入口。

### 1.2 边界分工（不在此处重复）

- **角色活动三态、资源绑定／影响分析、模型维护窗口与删角色删资源流程**：见 [角色配置、全局资源与活动守卫规范](./role-config-and-activity.md)。
- **窗口消息快照与游标、1 秒正在输入状态、`submissionId` 提交去重、句段切分、SSE 事件流与过场图**：见 [对话演出、输入状态、SSE 与过场图规范](./conversation-performance-and-scene-images.md)（原 `174 §8`）。
- **TTS 桥接、ComfyUI 文生图与服务凭据细则**：见 [TTS 与生图服务接入规范](./tts-and-image-services.md)。
- **桌面设计令牌与 CLI 逐条用法**：见 [前端设计规范](./frontend-design-system.md) 与 [后端 README](../../apps/backend/README.md)。

### 1.3 上游产品决定（[161 持续决策记录](../digital-life-direction-decisions.md)）

| 决定编号 | 核心约束 | 工程落点与当前边界 |
| --- | --- | --- |
| [DL-01](../digital-life-direction-decisions.md#dl-01-产品中心nowadays-是数字生命的载体)～[DL-06](../digital-life-direction-decisions.md#dl-06-agent-核心采用-nowadays-自有-typescript-节点循环) · [DL-47](../digital-life-direction-decisions.md#dl-47-数据隔离每个角色独立-sqlite-数据库) | Nowadays 为中心、单角色独立分库＋工作空间、多窗口独立上下文、全角色共享长期记忆、自有 TypeScript 节点循环 | `<app-root>/data/roles/<roleId>/`＋`execution.sqlite`；无分枝回档（`DL-54`） |
| [DL-07](../digital-life-direction-decisions.md#dl-07-自主活动属于核心设计目标)～[DL-14](../digital-life-direction-decisions.md#dl-14-角色工作空间独立持久保存默认位于-nowadays-所在目录) · [DL-35](../digital-life-direction-decisions.md#dl-35-mcp支持外部工具接入)～[DL-39](../digital-life-direction-decisions.md#dl-39-扩展分工外部工具统一-mcp方法知识采用通用-skill) · [DL-274](../digital-life-direction-decisions.md#dl-274-远程-streamable-http-mcp-接入边界与配置方式) | 自主活动为核心目标；外部工具统一 MCP、方法知识用通用 Agent Skills；仅启停开关，不加权限审批 | 支持本地 stdio MCP 与远程 Streamable HTTP MCP（无鉴权/静态请求头，走统一出站代理，不兼容旧 HTTP+SSE 与 OAuth 跳转） |
| [DL-48](../digital-life-direction-decisions.md#dl-48-状态更新角色自主提出局部变化核心校验保存)～[DL-53](../digital-life-direction-decisions.md#dl-53-工具异常明确失败自主处理结果未知先核查) · [DL-58](../digital-life-direction-decisions.md#dl-58-skill-脚本第一版支持执行内容与环境由用户负责) | 状态局部浅合并并程序校验；新用户消息优先进入下轮决策；工具未知先核查补录；Skill 内容／环境用户自担 | 内部 `state_update`、`tool_reconcile`、`skill_run` |
| [DL-16](../digital-life-direction-decisions.md#dl-16-记忆基础以经历事件组织记忆关联原始证据)～[DL-30](../digital-life-direction-decisions.md#dl-30-重启恢复结合当前情况重新评估安排) · [DL-100](../digital-life-direction-decisions.md#dl-100-记忆并发修改旧结果不覆盖新版本受影响内容重新处理) | 证据→事件→100 轮低召回日摘要＋工作空间 Markdown 日记；模型判语义、程序校验版本号并保存，保留全部原始证据 | 纠错只改事件／摘要并写修订；不改原始对话与工具观测（`DL-57`） |
| [DL-101](../digital-life-direction-decisions.md#dl-101-新消息替代旧回复新决策重新组织回答原任务与工具独立延续)～[DL-111](../digital-life-direction-decisions.md#dl-111-混合模型调用按发起目的计一次后续工具分别归属) | 插话替代前台回复但不中断原任务／已派发工具；自主任务每次模型与外部工具调用各扣 1 点（每日 200／不限，本地零点重置），用户任务与记忆维护豁免 | `autonomy_budget` ＋ `autonomy_tool_reservations` |
| [DL-116](../digital-life-direction-decisions.md#dl-116-真实模型首轮联调p2-完整链路具备后单独验证) · [DL-124](../digital-life-direction-decisions.md#dl-124-记忆整理模型默认继承对话模型支持角色单独绑定)～[DL-127](../digital-life-direction-decisions.md#dl-127-整理容量按可用上下文分批超长记录分段且原文完整保留) | 记忆继承对话模型或独立绑定；失败后台退避重试且**不自动换模型**；按模型可用容量分批分段 | `ModelBindingResolver.resolveMemory` ＋ `MemoryService` 序列化预算校验 |
| [DL-183](../digital-life-direction-decisions.md#dl-183-全局设置页提供持久-token-消耗统计) | 全局持久 Token 消耗台账按 7 类模型请求累计；删角色与删模型服务保留历史；一次性回填本机历史且单角色导入不叠入本机账单；采用大整数防溢出与只读展示 | `app.sqlite` V12（`token_usage_records`、`token_usage_meta`）＋ `TokenUsageService` ＋ `GET /v1/usage/tokens` |

---

## 2. 存储布局、Schema、核心接口与错误码

### 2.1 应用目录与 SQLite 分库规范

由 [config.ts](../../apps/backend/src/bootstrap/config.ts#L6-L89) 与 [role-storage.ts](../../apps/backend/src/storage/core/role-storage.ts#L8-L72) 约束数据路径：

| 路径 | 职责与版本 | 关键约束 |
| --- | --- | --- |
| `<app-root>/data/app.sqlite` | 全局索引库（V22） | `engineering_settings` 单行存储调度模式、有序成员、默认执行器和配置修订号，默认优先级与空列表。`engineering_executors` 记录本机执行器启停、程序路径及允许成员。总开关复用内置工程资源的 enabled。存角色索引、活动状态、预置身份、资源与加密凭据、内置资源首次绑定进度（`builtin_resource_seeds` 记录待写入的资源 ID，角色分库写入后清空该字段并保留播种记录）、删除队列、单角色迁移的基线／选择记录／发布日志，以及全局持久 Token 用量台账（`token_usage_records`、`token_usage_meta`，含本机历史一次性回填；删除角色或模型服务保留名称快照，不随单角色迁移导入外部历史，`DL-183`） |
| `<app-root>/secrets/master.key` | 本地主密钥盒（AES-256-GCM `v1`） | [secret-cipher.ts](../../apps/backend/src/security/secret-cipher.ts#L20-L100) `0o700` 目录／`0o600` 密钥文件，竞争写使用 `flag: "wx"` |
| `.../roles/<roleId>/business.sqlite` | 角色业务库（V69） | 保存身份与首次启用资格、窗口消息、任务、执行与计量、记忆证据、自主安排、外观与媒体、普通角色对话批次及消息归属。阶段候选与入场标识见 V47，工具的作用类型、触发原话与明确次数见 V48。检索派生缓存、滚动摘要状态和网页原文送达区间分别由 `memory_search_embeddings`、`window_context_states`、`web_reading_deliveries` 保存。 |
| `.../roles/<roleId>/execution.sqlite` | 节点检查点库（`EXECUTION_SCHEMA_VERSION = 2`） | `execution_checkpoints` 按执行编号与步号保存完整状态、下一节点与保存时间 |
| `.../roles/<roleId>/workspace/` | 角色独立工作空间 | 本地 MCP 根目录；日记落盘 `diaries/YYYY-MM-DD/<diaryId>.md`；外观／语音／过场图分置同级 `appearance/`、`voice/`、`scene-images/` |
| `.../roles/<roleId>/tool-images/` | 工具图片临时存储 | 按需创建，文件保留 24 小时。启动时和每小时清扫过期的受管文件，过期后即使尚未清扫也不可读取 |
| `.../roles/<roleId>/browser/` | 角色浏览器本机 Profile | 首次使用创建，Cookie、会话和标签恢复清单独立保存，不参加导出或迁移 |

- `file:` 凭据的请求路径和真实路径均须在应用根目录内。根下的 `data/`、内部 `secrets/`、`runtime/`、主密钥、会话令牌和 SQLite 文件不可用作凭据。只读取单链接普通文件，打开后复核文件身份。
- 工作空间 MCP 的读写与内容检索只处理单链接普通文件。覆盖写在同目录独占创建临时文件，写完后原子替换。文本读取上限为 1,000,000 字节，截断时保留完整 UTF-8 字符。

- **统一 PRAGMA 与强校验**（[schema-verify.ts](../../apps/backend/src/storage/core/schema-verify.ts) · [schema-business-verify.ts](../../apps/backend/src/storage/core/schema-business-verify.ts)）：全部连接强制开启 `journal_mode = WAL`、`foreign_keys = ON`、`busy_timeout = 5000`。打开时在同一事务内校验 `user_version`、必需表、索引（含部分索引 `WHERE`）、必需列以及 `memory_search_fts`（FTS5 `trigram`），缺任一项直接 fail-closed；跨库变更通过 [transaction-group.ts](../../apps/backend/src/storage/core/transaction-group.ts#L14-L45) 的 `runWithDecisionCommit` 由 `app.sqlite` 先提交，从库失败留待读侧过滤或启动清理。

**模型接入（DL-259）**　V22 在 `token_usage_records.diagnostics_json` 记录可用的耗时、费用与故障摘要，在 `model_test_capabilities.reply_complete` 区分连通与回复完整性。旧数据没有的指标留空，旧版仅凭图片请求成功得出的识图支持恢复为未知。目录能力摘要按配置和凭据摘要分隔存入 `app_meta`。角色工作流副本复用角色生图配置的 `workflow_json`，版本标记区分多用途配置与历史单图。

**工程终态与续行（DL-195、DL-258）**　`engineering_jobs` 登记模型服务和型号，历史记录允许为空。V56 增加执行器、版本、派工键与摘要、来源轮次、用途、审查轮、续接方式、授权选项、验收项、输入输出摘要和测试状态。旧工程按 Pi 解释。跨机迁移只携带可移交的工程事实，移除本机工作路径、派工授权和私有会话。工程链凭这些字段取得模型续用权和资源删除保护，`engineering_wakes` 保存唯一的 `pi:<jobId>`。宿主核对专属 stdio 连接、工程号与本轮随机值后接收终态，事务内同时更新 running 记录、摘要和 wake。终态包括 completed、failed、cancelled、timed_out 和 interrupted_unknown。宿主按轮撤销模型与工具两个不同的令牌，同时关闭后续请求。已派发的共享工具继续结算到原角色库的 tool_calls 与 tool_results；最后一项结算后按父任务状态释放续用关系。启动时将未核实的 running 工程结算为 interrupted_unknown，保留原草稿供核查。

主角色交出工程后的首轮回复与父任务的 `AWAITING_ENGINEERING_JOB` 等待态一起提交。调度器先处理用户消息，再为仍在工程等待态的父任务创建续行执行，同一父任务下所有待决工程均结束后，在同一事务领取该批回执并唤醒一次。角色停机保留回执，恢复后按相同优先级领取。已显式结束或取消的父任务只归档结果。用户委派沿原任务、原对话窗口和 user_chat 计量交付；自主委派沿自主窗口、额度与活动记录处理，由角色通过 autonomy_share 决定是否分享。

### 2.2 核心 HTTP API 与 CLI 约定

日常操作 CLI 通过本地 HTTP 使用下表中的接口。角色迁移使用单独的离线维护命令，与后端进程共用安装排他锁。HTTP 默认监听 `127.0.0.1:3210`，JSON 上限为 `1 MiB`，错误格式为 `{ error: { code, message, details? } }`。见[路由](../../apps/backend/src/http/routes.ts)、[日常 CLI](../../apps/backend/src/cli/commands.ts) 和[单角色迁移命令](../../apps/backend/README.md#7-单角色迁移)。

| 组别与路由 | 核心字段／查询 | 说明与典型校验／错误码 |
| --- | --- | --- |
| `GET /v1/health` | — | 返回服务存活与版本 |
| `GET /v1/roles` · `POST /v1/roles` · `POST /v1/roles/:roleId/initialize` | `displayName`, `definition{text,payload?}`, `state?` | 列表含 `status`(`initializing`/`ready`/`failed`) 与 `defaultWindowId`；初始化幂等重试（`ROLE_INITIALIZATION_FAILED`、`ROLE_NOT_READY`） |
| `GET /v1/roles/:roleId` · `PATCH /v1/roles/:roleId/definition` · `GET/PUT /v1/roles/:roleId/state` | `expectedRevision` / `expectedVersion` | 受活动守卫的写路径校验详见规范 #1；版本冲突返回 `409 REVISION_CONFLICT` / `STATE_VERSION_CONFLICT` |
| `GET /v1/roles/:roleId/executions/:executionId` · `GET /v1/roles/:roleId/tasks` · `GET .../tasks/:taskId` · `POST .../tasks/:taskId/finish` | `finish` 传 `{status:"completed"|"failed", endReason}` | `finish` 幂等重放；已按另一终态结束返回 `409 TASK_STATE_CONFLICT` |
| `GET /v1/roles/:roleId/autonomy` · `GET/PUT .../autonomy/budget` · `GET/POST .../wakes` · `DELETE .../wakes/:wakeId` · `GET .../activities` · `GET /v1/roles/:roleId/feed/actions` | `dailyLimit`（`1..1_000_000`）, `unlimited`, `wakeAt`, `intent`, `taskId?`；各动态／自主列表支持 `limit`（默认 `100`，最大 `500`）和 `offset`（默认 `0`） | 写预算受角色活动守卫；过去时间 `400 AUTONOMY_WAKE_TIME_PAST` |
| `POST /v1/roles/:roleId/memory/search` · `GET/PATCH .../events/:eventId` · `GET .../evidence/:evidenceId` · `GET/PATCH .../summaries/:summaryId` | `query`/`types`/标签/`dateFrom`/`dateTo`/`limit`; 纠错必带 `expectedVersion` | 手动查询不写 `memory_recalls`；版本过期返回 `409 MEMORY_VERSION_CONFLICT`；区分空列表与 `500 MEMORY_QUERY_FAILED` |
| `GET/POST /v1/roles/:roleId/diaries` · `GET/PATCH /v1/roles/:roleId/diaries/:diaryId` | `content`, `eventIds?`, `occurredAt?`；`PATCH` 传 `mode`（`append`\|`rewrite`）, `content`, `eventIds?` | 创建或更新均写原子临时文件改名落盘并同步索引；读取 `:diaryId` 同步刷新 Markdown 哈希快照（文件缺失 `500 DIARY_FILE_MISSING`） |
| `GET /v1/roles/:roleId/memory/status` · `GET/POST /v1/roles/:roleId/memory/batches` | `limit?`（默认 `50`，最大 `200`）、`offset?`（默认 `0`） | `GET` 查询状态与批次；`POST .../batches` 登记 `manual` 触发并做去重（角色删除中返回 `409 ROLE_DELETING`，否则异步返回 `202 { triggerId, duplicate }`；`MEMORY_BATCH_CONFLICT` 仅用于后台 `runBatch` 并发锁） |
| `GET /v1/usage/tokens` | `range=today\|7d\|30d\|all`、`roleKey?`、`category?`、`modelKey?` | 全局只读 Token 消耗统计（7 类用途／角色／模型／本机自然日，计数以十进制整数字符串返回，未回报用量单独计数）；非法查询返回 `400 INVALID_QUERY` |

上述分页列表的 `offset` 范围为 `0..1_000_000_000`，按既有创建时间倒序分页。各页是独立读取，分页期间记录变化可能使结果重叠或暂时遗漏；动态页按标识去重并在后续刷新时重新读取。

动态页「接下来」按服务返回的 `canCancel` 展示取消操作。仅允许尚未领取、没有关联任务或活动且意图非空的普通明确安排。取消接口在更新时复用同一判定，首次激活、额度恢复、任务续行和内部反思均不可取消。已被其他执行领取的安排不能被旧页面撤销。

动态页读取角色的 `autonomy/wakes`、`autonomy/activities`、`tasks`（均带 `view=feed`）及 `feed/actions`。安排、活动与对话行动均在筛选可见记录后分页。`autonomy/activities?view=feed` 除已验证主动分享、明确安排与额度续接外，亦纳入包含具体有效行动的反思／共玩／观察等自主活动（`role-exchange:*` 除外），基于 `tool_calls`／`tool_results` 与内部工具回执投影结构化 `origin` 与 `actions` 列表（纯 `autonomy_schedule` 且无分享／无其他具体行动时不另建重复卡片）；内部唤醒指令、活动 `summary` 和任务 `goal` 由原业务接口保留。`GET /v1/roles/:roleId/feed/actions` 在非自主窗口且非 `autonomous` 执行上投影角色的具体可见行动（支持分页与跨角色姓名解析；忽略纯文本闲聊、纯内部只读查询、纯 `autonomy_schedule` 及对话中产生的 `state_update` 状态／服饰更新，后者仅在自由生活自主活动中保留）。活动正文通过 `sharedMessage` 返回，校验主窗口、助手发送状态、主动分享事件及所属活动；已软删除的分享不返回正文，若该活动来自明确安排、额度续接或包含具体行动，仍保留活动展示。角色导入与旧库回填沿用同一主动分享来源校验。普通活动列表可用 `includeSharedMessage=1` 附加已校验的分享原文，缺失时为 `null`。

### 2.3 本领域主要错误码（[errors.ts](../../apps/backend/src/domain/errors.ts#L17-L510)）

| 分类 | HTTP 状态与错误码 |
| --- | --- |
| 存储与初始化 | `400 INVALID_ROLE_ID`、`404 ROLE_NOT_FOUND`、`409 ROLE_NOT_READY`、`500 ROLE_INITIALIZATION_FAILED`、`500 STORAGE_ERROR`、`500 SCHEMA_MIGRATION_FAILED`、`500 FTS5_UNAVAILABLE` |
| 执行、任务与工具 | `404 TASK_NOT_FOUND`／`EXECUTION_NOT_FOUND`／`TOOL_CALL_NOT_FOUND`／`TOOL_RESULT_NOT_FOUND`、`409 EXECUTION_NOT_RUNNING`／`EXECUTION_SUPERSEDED`／`TASK_ENDED`／`TASK_STATE_CONFLICT`／`TOOL_RESULT_CONFLICT`／`TOOL_CALL_STATUS_CONFLICT`、`400 INVALID_TOOL_CALL_REFERENCE` |
| 记忆、日记与 Skill | `404 MEMORY_EVENT_NOT_FOUND`／`MEMORY_SUMMARY_NOT_FOUND`／`DIARY_NOT_FOUND`／`SKILL_NOT_FOUND`、`400 INVALID_MEMORY_CORRECTION`／`SKILL_FILE_INVALID`、`409 MEMORY_VERSION_CONFLICT`／`ROLE_DELETING`（`MEMORY_BATCH_CONFLICT` 为后台 `runBatch` 并发锁）、`500 MEMORY_OPERATION_INVALID`／`MEMORY_QUERY_FAILED`／`DIARY_FILE_MISSING`、`502 MEMORY_CAPACITY_EXCEEDED` |
| 自主与模型调用 | `400 AUTONOMY_WAKE_TIME_INVALID`／`AUTONOMY_WAKE_TIME_PAST`／`AUTONOMY_SHARE_EMPTY`、`409 AUTONOMY_BUDGET_EXHAUSTED`、`500 MODEL_BINDING_MISSING`／`MODEL_CREDENTIAL_UNAVAILABLE`、`502 MODEL_REQUEST_FAILED`／`MODEL_TOOL_ARGUMENTS_INVALID`、`504 MODEL_REQUEST_TIMEOUT` |

---

## 3. 核心机制、状态机与约束

**结算补记与恢复。** 自角色业务库 V59、应用库 V23 起，本机角色调用结算事务记录 `pending_model_usage`。全局 `pending_token_usage` 持久接收后才可确认角色待办，按 `sourceCallId` 幂等入账，并与全局待办清除一并提交。启动和读取用量时恢复。删除或覆盖角色前先移交待办，单角色迁入不复制本机补记队列。DL-183 的一次性历史回填保持独立。

**检查点格式。** 每行可独立恢复，保留原始 JSON 行。新写入的大型消息数组仅在能节省空间时按 `zlib-v1` 无损压缩，解压受原始字节数和 16 MiB 上限约束，超大输入按原格式保存。读取使用 [CheckpointStore](../../apps/backend/src/storage/conversation/checkpoint-store.ts)，损坏时不得以空上下文续跑。节点 `done` 不等于业务已提交，不据此清除历史。

### 3.1 角色创建与 4 步初始化

[RoleService](../../apps/backend/src/application/role/role-service.ts#L66-L153) 创建角色按顺序执行：(1) `app.sqlite` 插入 `initializing` 索引与初始 payload；(2) `role_activity` 默认设为 `stopped`（`268 §4`：先配置模型再显式开始）；(3) 创建角色目录、初始化 `business.sqlite`／`execution.sqlite` 并生成默认 `main` 窗口（`source="nowadays"`）；(4) 标记 `ready`。任一步失败记录错误信息为 `failed` 并抛出 `ROLE_INITIALIZATION_FAILED`，后续 `POST /v1/roles/:roleId/initialize` 幂等补齐缺失结构。

### 3.2 Agent 节点执行、慢工具转后台与任务链决策（`GAP-01`～`GAP-03`、`GAP-05`）

按 DL-256、DL-257，直聊、自主活动和群聊使用同一套[任务生命周期](../../apps/backend/src/application/conversation/task-lifecycle.ts)。[单段执行器](../../apps/backend/src/application/conversation/turn-engine.ts)接受模型、工具、检查点和打断能力，默认运行自研节点循环。工程交办挂在原任务下。暂停、尚未收齐的工程回执、未通过的验收与未交付的签审正文会阻止正常完成。群聊保留原房间、发言和版本，原发言已作废时暂停，禁止改投私聊。

角色业务库 v55 持久化 `task_plans` 和 `task_step_attempts`。一条委托至多登记一份计划，步骤按顺序用同一任务的实际回执或隔离评审验收。原调用状态未知时先核查原回执。外部工具的参数不混入内部步骤编号。计划正文交付从已通过的最后一次候选快照直接提交。迁移时源机的签审和正文不可作为目标机的交付凭据。[实际调用格式与恢复说明](../archive/09-role-runtime-and-transfer/agent-task-orchestration.md#9-实施接口与验证)

直接对话按 DL-241 由角色判断何时接话、查自己的经历、回看原话或检索已知世界书。按消息编号回读时，可同时查看同一窗口的邻近发言和可能相关的更正，并核对说话人、渠道和先后。双方为本次事务约好动作且时机已到时，角色可以通过绑定能力直接执行。意图有疑时向用户问清。操作记录关联原消息、执行及真实结果。重新生成已结算的直接回复时沿用原回执。结果未知时可用同一任务内随后成功的只读回执核查，通过稳定的调用编号或唯一匹配的引用补录。补录保留原状态、原操作与核查回执的关联，阶段复核据此读取实际结果。[开发与验收](../archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#128-主动查阅履约与桌面验收2026-12-09)

在直接对话中，角色主动使用 `memory_query` 或 `history_lookup` 核对一件事时，同一次查阅可以同时提供原话、后续更正和有关的已知世界书条目。每段原话标明发言人、现场或短信渠道、时间以及可回查的消息编号。世界书按角色的知情范围和本轮剩余额度投递。资料有歧义或缺页时，角色可以继续下钻或向用户问清。[只读查证合并](../archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并)

按 [DL-269](../digital-life-direction-decisions.md#dl-269-群聊主线阶段证物三档策略)，群房库 V4 单独保存主线阶段证物策略及修订。默认 `isolated`。三档都按实际见证关系回流记忆，席位独立演进。允许主线处理时，封存事务登记投递，角色库 V65 在授权镜像写入后按卡修订、主线入口、可达规则及原件指纹去重。独立复核通过后，`allow_main_review` 等待用户核对来源并确认，`allow_main_auto_apply` 可以自动推进。提交时复查当前策略、当事人、场合、锁定、冲突和来源权限。降档收紧在途授权，升档不追溯历史。原件撤销、手动换段或锁定使未提交建议失效。角色事务完成后确认房间投递，重启只补未确认项。v1 迁移包保留生效后的窗口阶段，跨房候选、来源关联和消费回执留在源机。执行库仍为 V2。见[群聊主线复核](../../apps/backend/src/application/conversation/room-stage-evidence-service.ts)。

群房库 V5 的[短期交互](../../apps/backend/src/storage/conversation/room-interaction-store.ts)按原棒修订和目标分行，冻结见证者，不复制原话。只在整棒完成时登记、应答、拒绝或过期。撤回和重演撤销旧来源，并恢复由该修订关闭的交互。发言活跃度取最近八条有效棒次。交互与活跃度仅供本房间选人，不创建 `CharacterThread`，不进入角色迁移包。公开导演只读全员共同见证的信息。按所选渠道的参与人数限制自动接棒，旁白计入，点名不计。见[发言漏斗](../../apps/backend/src/application/conversation/room-speaker-funnel.ts)。

群房库 [V6](../../apps/backend/src/storage/conversation/room-schema.ts) 新增 `room_player_inputs`，只在玩家明确写入现场心声时保存原稿，供本人回看。公开棒次只存可见部分，纯心声没有见证者，不触发接话。撤回同时删除对应原稿。旧房间升级不改写已有发言。调度状态按房间记录故事起点、各渠道参与范围、上次见面的见证名单和共享书修订。读取旧房间时忽略历史手选记忆引用，下次正常保存时移除。新发言在领取时固定渠道，重演使用原快照，下一棒重新核对名单。手机发言不复制现场账本。返场时成员范围扩大，未共同见证的旧账本仅供撤回恢复。

角色库保存后台阶段候选和该次入阶段的标识。模型节点检查点记录起笔时的阶段与卡修订。恢复同一执行时，续写沿用其演出阶段。现场或短信回复的历史快照保存 `replyStageId`，供演出回放和语音标注读取。[执行入口](../../apps/backend/src/application/conversation/conversation-execution-runner.ts) · [场景快照](../../apps/backend/src/storage/conversation/scene-ledger-store.ts)

- **节点执行与恢复**。模型节点有待调工具时进入工具节点，否则结束。工具节点完成后通常回到模型，触发切段、暂停或熔断时转入收尾。角色互聊已交付则直接结束。任务单段默认最多 15 轮，收尾轮只交付文字。每个完成节点原子写入一个检查点，第一步为 1。恢复时读取原执行的最新步，若下一节点为 `done`，用已保存的结果完成业务提交，模型调用次数为零。[执行循环](../../apps/backend/src/application/conversation/agent-graph.ts)
- **旧库升级**。打开 V1 执行库时在原文件内创建 V2 表，保留原表及其记录。旧执行没有 V2 节点检查点时，按已有中断恢复流程重新评估，已登记的工具回执继续作为业务事实。[检查点存储](../../apps/backend/src/storage/conversation/checkpoint-store.ts)
- **模型续轮与主对话上下文前缀缓存（`DL-202`、`DL-223`）**。[ModelPort](../../apps/backend/src/model/protocols.ts) 统一适配 `openai-chat`、`openai-responses`、`anthropic-messages` 与 `google-gemini`；同一模型绑定中保留可合法续传的厂商 `continuation` 块，配置变更则切回归一化历史；上游请求异常或提前 EOF 直接报错并保留已收到增量，**不自动切换其他模型**。主对话与工具续轮默认采用 `128,000` 输入 / `10,000` 输出 token 预算（显式透传有效输出上限；旧 `maxInputChars`/`maxOutputChars` 配置保留字符单位），通过 [context-budget.ts](../../apps/backend/src/application/conversation/context-budget.ts)、[agent-context.ts](../../apps/backend/src/application/conversation/agent-context.ts) 与 [window-context-cycle.ts](../../apps/backend/src/application/conversation/window-context-cycle.ts) 装配上下文。
  - **缓存（DL-239）**：BP1 对应工具定义与渠道共用的核心设定，BP2 对应当前渠道的静态预设和演出规则，BP3 仅放窗口滚动摘要（约 800 字，空则省略），BP4 位于已提交公开历史尾部。Anthropic 最多使用四个断点。当轮状态、世界书与召回证据在历史之后注入。
  - **服饰（DL-237）**：当轮提供当前服饰锚点，角色需要其他服饰时调用 `wardrobe_list`。
  - **历史周期（DL-223）**：保留 60 条，按 20 条步长滚动。新摘要覆盖全部待移出历史后，原子切换版本与左边界；与摘要冲突时以已纠错的长期事件和原始消息为准。
- **工具图片回执**。外部 MCP 与登记回执的受管工具可返回含 `type: "image"`、`mimeType`、`data` 的内容块。先由[回执适配器](../../apps/backend/src/application/conversation/tool-image-receipt.ts)处理图片。只校验前四张，每张最多 8 MiB，单次累计 16 MiB，每张最多 16,777,216 像素。校验规范 Base64、PNG/JPEG/WebP 文件头与 MIME 一致性，并完整解码。成功图片以随机编号落盘，回执与检查点只留轻量引用和脱敏文字，忽略结构化镜像。调用失败、无效或超限时保留原因提示，工具原状态不变。
  - [文件访问](../../apps/backend/src/infra/tool-image-files.ts)从角色路径和受管编号定位，拒绝目录联接、符号链接和多硬链接文件。回读时复核大小、期限和 SHA-256。
  - [续轮投影](../../apps/backend/src/application/conversation/tool-image-projection.ts)供直聊、自主和群聊共用。只处理末尾工具组或原任务紧邻的后台回执，按现有模型图片策略缩放后在工具组外附加一条瞬时消息。历史回查不重新发图。模型不支持视觉或引用失效时以文字说明，未知能力模型拒图时沿用同一轮纯文本回退。聊天附件和立绘仍走 `view_image` 的原有来源与授权。
- **工具目录与本地 MCP 隔离**（[agent-tools.ts](../../apps/backend/src/application/conversation/agent-tools.ts#L48-L1552)）：
  - **内部工具**：`memory_{search,event,evidence,summary,summary_evidence,correct_event,correct_summary,diary}`、`diary_write`、`state_update`、`autonomy_{schedule,share}`、`skill_{read,run}`、`task_{progress,pause,finish}`、`tool_reconcile`。
  - **本地 stdio MCP** 使用同一入口与握手名 `nowadays-local-tools`。默认或 `--mode workspace` 仅注册 `workspace_read`、`workspace_write`、`workspace_search`，沿用实际路径与最近存在祖先的工作空间边界检查。独立资源显式传入 `--mode command` 时仅注册 `command_run`。它从工作空间内的目录直接启动命令（`shell: false`），以当前用户权限运行，可访问工作空间外文件。两个资源分别遵循 DL-59／DL-71 的开关语义。[本地 MCP 服务](../../apps/backend/src/mcp/local-server.ts)
  - `workspace_read` 最多读取 1,000,001 字节。响应包含至多 1,000,000 字节的 UTF-8 前缀、文件总大小及截断标志。
  - 后端启动普通 MCP 服务时仅向 SDK 提供资源显式配置的环境，SDK 补齐平台默认项。角色调用与设置探测分别以实际角色工作区、临时探测目录覆盖配置中的 `NOWADAYS_WORKSPACE`。命令子进程另建环境，含解析后的 `NOWADAYS_WORKSPACE` 和以当前 Node 目录开头的 `PATH`。Windows 可继承 `SystemRoot`、`ComSpec`、`PATHEXT`、`TEMP`、`TMP`，其他平台可继承 `HOME`、`TMPDIR`、`LANG`。
- **内部步骤幂等（`executeInternal`）**：[executeInternal](../../apps/backend/src/application/conversation/agent-graph.ts#L1005-L1061) 生成稳定步骤键 `tool:<executionId>:<round>:<index>:<name>`，执行副作用前先写 `tool_started` 凭据并记自主计量；恢复或重放遇到仅开始凭据时归档 `unknown / PROCESS_INTERRUPTED`，不重复写日记或外部副作用。
- **慢工具自动转后台（`GAP-01`／`R04`）**：[executeExternalTracked](../../apps/backend/src/application/conversation/agent-graph.ts#L756-L955) 默认以 `DEFAULT_TOOL_FOREGROUND_WAIT_MS = 2000` 毫秒为前台窗口（包含 MCP 二次握手）。超时而当前执行未停止时，切换工具调用模式为 `background`、追加 `tool_backgrounded` 流事件、结束当前前台图等待同时保留用户消息认领与 `task_resource_continuations`；后台结算由 [handleBackgroundToolSettled](../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 用全新数据库句柄重查任务状态并排队续行。若超时前已被新消息替代，则不再转后台，等待该调用自然收尾。
- **任务暂停、继续、结束与 `unknown` 补录（`GAP-02`／`GAP-03`／`R01`～`R02`）**：`task_pause` 与 `task_finish` 在回复提交同一事务中写入 `executions.task_decision_json`，由 [applyCommittedTaskDecision](../../apps/backend/src/application/conversation/conversation-execution-runner.ts) 落实暂停（保留原任务号与 `task_resource_continuations`）或终结（触发记忆整理）；未声明决策按 `completed / 回复完成` 收尾。`tool_reconcile` 经 `resolveToolCallReference` 将模型 wire ID 映射到业务 `toolCallId`，并在事务内强制校验 `requireReconciledFromUnknown`（`pending`/`running`/已定案调用一律拒绝为 `409 TOOL_CALL_STATUS_CONFLICT`），冲突结论报 `TOOL_RESULT_CONFLICT`。
- **Skill 按需与脚本执行（`GAP-05`／`R03`）**。上下文仅加载 `SKILL.md` frontmatter 元数据。`skill_run` 定位已启用包内的 `.js`／`.mjs`，通过 Node `--permission` 授予包目录读权限和工作空间读写权限，禁止派生子进程。普通角色以包目录为 `cwd`，工作空间为角色目录下的 `workspace/`。Pi 的 `cwd` 与工作空间均为当前工程目录。脚本环境仅含 `NOWADAYS_SKILL_DIR`、`NOWADAYS_WORKSPACE` 以及 Windows 上存在的 `SystemRoot`。用户插话后，已派发脚本继续运行至结束或 `SKILL_SCRIPT_TIMEOUT`，结果归原调用。[脚本定位](../../apps/backend/src/skills/skill-library.ts) · [执行入口](../../apps/backend/src/application/conversation/agent-tools.ts)

Skill 包目录与可写工作空间须位于互不包含的目录中。两者实际路径相同或嵌套时，`skill_run` 返回 `SKILL_WORKSPACE_PATH_CONFLICT`。这一检查防止工作区写权限同时覆盖包内文件。

### 3.3 记忆形成、容量预算、检索与主客观演化（`GAP-04`、`GAP-06`、`306`）

- **原文与见证（角色业务库 V63）**　[经历锚点](../../apps/backend/src/storage/memory/experience-reference-store.ts)按原件修订保存来源、参与者、时间及内容哈希。原话仍从消息、互聊、工具观测或群聊镜像读取。历史镜像缺少见证名单时只确认该分库角色本人见证。摘要、日记、反思及回查回执都不增加独立原件数。
- **单聊和群聊的记忆衔接（V73）**　群聊封存时将手机或同场渠道记入原件的 `room_channel`，旧记录保持空值。手机消息只能证明当时的发言。角色在群里可以延续与玩家的相处节奏，[本地判断](../../apps/backend/src/application/memory/room-memory.ts)只依据有效双向往来及本人同渠道回复是否一贯简短。私人往事由角色另行判断。玩家在单聊追问时，可在长期整理前从最近 40 条已封存的完整群聊发言中补充同房间至多三条相关摘录，逐条核对玩家和该角色的见证权、原件修订与内容哈希。点名时只依据双方共同见证过的历史房名定位同一房间。重名、未知房名、跨房话题匹配并列或该房间没有符合条件的近况时，不借用其他房间的发言。单聊中只问上次当面说了什么，或明确追问私聊，不自动补群聊原话。在单聊的剧情时钟下，带剧情时间的群聊依据须能确认不晚于当前时刻，原文摘录、整理后的事件和工具回查使用同一判断。
- **群聊中的私人记忆**　玩家无需选消息。[角色本人](../../apps/backend/src/application/memory/room-private-memory.ts)可以在有新私聊、话题重新相关、听众或场合变化时想起近况、偏好和约定。最近 64 条主窗口消息用于本地筛选，牵挂、偏好、事实和事件索引可以定位更早的单聊。只取[核验过的双人原件](../../apps/backend/src/storage/memory/room-private-memory-store.ts)，检查交付、版本、作者、见证、剧情时间和正文哈希。排除附件、引用、他人发言、心声、工具、自主活动和无输入的故事续写。手机消息不证明曾在现场。混合来源的整理文本不随索引带入。
- **角色取舍**　仅当事角色绑定的对话模型通过一次无工具调用看到至多六段摘录和公开近况。结合性格、关系阶段、听众和场景，可以略过、只影响做法、提及适合公开的普通往事或留到独处。判断不可用时照常接话。公开发言模型至多得到一条简短提示。提及前复核原件及听众，带提示时不派外部任务。候选和提示不作为世界书触发词，不交给导演、同伴、群聊摘要或公开场记。角色实际说出口或做出来的内容按原有见证范围流转。
- **回到单聊**　取舍依据仅在本人执行记录中保存引用与去重摘要。留待私聊的意图只在玩家下次主动找本人时复核。无输入的故事续写不会收到或消耗这条提示。群聊须已封存，原件仍有效，且玩家与本人都在场。可以同时回顾同一房间的共同经历，正在追问另一房间时不插入。是否接着聊仍由本人决定，不主动发消息。
- **同伴相识（V74）**　[同伴记忆](../../apps/backend/src/application/memory/peer-memory.ts)按稳定角色编号查找自己确实见证的已封存发言。无需先整理，也不靠群成员名单或同名转述建立关系。切换群聊时按当下同伴的身份相认，分别提示手机与现场的往来。单聊明确点名时，可补充与玩家共同见证的近况。姓名有重叠时优先匹配全名，重名时不猜测。用户已指明群聊或追问私人对话时，不另补同伴近况。旧群原话不进入新群、导演或世界书检索。
- **个人印象和多人约定**　每位角色各自在群聊和互聊的整理批次中可给出 `peerUpdates`。以完整原件的发言人和见证者核实当事人。邀请、共同答应、反悔、改约与履行按当事人实际说法区分。改约须各方重新表态，变更通过 `previousId` 接续，只读现行版本。未看到履行记录不等于没有履行。语义取舍由模型判断，系统校验参与者、来源、前态和时间，不按互动次数改变关系。
- **披露与撤回**　[角色业务库](../../apps/backend/src/storage/memory/peer-memory-store.ts)保存本人理解、当事人、原件编号和指纹。每次读取核对原文、修订、渠道、见证和时间，任一前置来源失效则整条变化不再使用。原来的听众范围不能覆盖新场合时，最多沿用本人有依据的相处分寸，不附事件、私约或原因。角色间私约只在该二人的互聊中接续。无须改动普通记忆查询的跨房权限。
- **共同计划（V75）**　`peer_memories.preparation_quote` 只接受本人在当前约定或原提议中亲口认领分工的原话。改约后须重新认领，旧库升级不会补写分工。筹备前[核对计划](../../apps/backend/src/application/memory/peer-plan.ts)双方分别整理的现行约定，要求当事人一致、每个人至少有一条双方都引用的相同确认。初次达成时允许各自多引一条本人的分工原话，另一方也须持有对应的有效原件。改约仍须完整版本链一致。剧情时钟下的分工不按现实时间触发。群聊发言前复核已用的版本和原件。
- **同批接续**　同一批里从提议谈定的分工合为一条约定。后续出现改约、履行、取消或印象变化时，用 `localKey` 临时标识前面的更新。只有本批已核验并写入的唯一编号才能充当 `previousId`，后续必须引用新发言。跨批仅可引用本次提供的 `peerHistory`，失效、重名、未写入的前序记录不能作为行动依据。
- **长期关系（V75）**　`peer_memories.understanding` 可记录本人仍有疑问、已弄清原委或愿意和解。澄清和和解接续旧印象，须有双方后来的新发言。交谈时的相处分寸与自主联系共用最近一次有效的明确表态，普通见闻和对方单方面的示好都不能解除本人的边界。[共同往来](../../apps/backend/src/application/memory/peer-relationship.ts)只提示同一群里三人均说过话且相互见证的名字，当前听众也须见证那几次发言。真实往来间隔供角色判断是否生疏，时间和次数不自动改写关系。
- **角色关注线（V66）**　[宿主](../../apps/backend/src/application/memory/character-thread-service.ts)按实际原话的发生时间计算衰减。短期身体和情绪关注最长保留 24 小时。剧情期限保留原词，不生成现实唤醒。每轮直聊最多两条相关关注线，自主活动最多一条。仅预算保留且模型接受的材料进入冷却，反复未回应则降权并延长间隔。承诺不随时间自动完成，放弃或履行须有新原话，历史保留变更时间与依据。
- **后天相处偏好（V67，DL-271）**　[整理与反思](../../apps/backend/src/application/memory/learned-preference-service.ts)只能提交候选。按角色、主体、作用域与规范化属性和对象归并。至少三条可回查、跨日或来自三个独立事件的原话才可生效。投影前复核来源、听众、抑制和作者设定，冲突时撤下。锁定项不被后台改写。用户改卡触发复查，自动链路只读作者设定。两类提示均在每轮动态尾部按预算取舍。
- **故事进度（V68）**　[续写](../../apps/backend/src/application/conversation/story-progress.ts)从当前窗口正式历史、已确认且没有待核差分的场景字段及仍可见的活跃关注线重建。中断只取已发布的完整语句。进度独立于阶段卡，动态尾部提示保留玩家选择。新玩家消息落库时一并取消未领取的续写。
- **世界书激活（V68）**　旧条目沿用关键词匹配。可选 `channels` 限定渠道，`activation` 配置词元或精确匹配、必需词、排除词、延迟、延续和冷却。角色按直聊窗口或群房及书库版本隔离状态，仅成功对话推进轮次。每轮重验权限和条件，按实际送达结算，裁掉的条目不启动延续或冷却。递归默认关闭，显式启用后最多两层，按条目去重，共用 6 条、4,000 字符上限。
- **后台巩固（V69）**　反思可通过 `memory_write(action="rethink")` 提交有上限的事实、关注线和相处偏好候选及未解冲突。[宿主](../../apps/backend/src/application/memory/memory-rethink.ts)回查可见原话，分别走现有准入和去重，未解冲突不自动裁决，不据此改卡、改锁或强制写日记。
- **用户管理（DL-271）**　`GET /v1/roles/:roleId/learned-preferences` 返回可管理项及原话摘要。对单项发起 `PATCH`（`locked`）或 `DELETE` 均须提交 `expectedRevision`，冲突返回 409。删除、递增版本、写入抑制、撤销旧候选共用一个事务。候选写入与升格前均重查，同一主体和作用域下，语义键相同或整组原件指纹相同都不能自动恢复。
- **双时间事实**　[宿主](../../apps/backend/src/storage/memory/memory-fact-store.ts)校验新增、更新、删除和不变建议。事实适用区间与系统持有该认知的区间分开记录，均为左闭右开。剧情坐标只在剧情域内排序。计划、推测和转述不能随日期推进自动变成事实。用户纠错与锁定优先，撤销的事实不由后台恢复。
- **可见性与失效**　[授权](../../apps/backend/src/domain/experience-visibility.ts)分别判断知情、私人使用和对外披露。公开场合核对全体在场者与受话人，未获授权的内容从模型输入隔离。撤回原件与登记失效任务在同一事务完成。[重算](../../apps/backend/src/application/memory/memory-invalidation-service.ts)保留独立证据仍能支持的事实，撤下混有失效来源的旧文本，剩余依据重新整理。更正解读保留原话，切换阶段或修订卡片会使旧阶段候选失效。
- **直接对话末轮（DL-204，待落地）**。最新可操作轮暂缓整理，同一窗口接受新一轮后放行转为只读的上一轮。已有触发方式都按已放行的范围执行；已放行轮继续只读。见 [开发方案](../archive/02-desktop-ui-and-relations/demo-dialogue-settings-development-plan.md)。
- **触发、串行与模型继承（`DL-223`）**：证据在消息入库与工具结算时写入 `evidence_records` 并按当时配置时区固定 `experience_date`。同一角色经 `idx_memory_batch_single_running` 与 [MemoryRuntime](../../apps/backend/src/application/memory/memory-runtime.ts#L60-L413) 双重约束保持单批串行且不阻塞聊天。单窗口热聊保留最新 `60` 条消息底数暂不提前整理，待处理消息达 `80` 条（`60 + 20`）时触发 `message_threshold` 仅整理滑出底数的最早部分（默认 `20` 条）；单窗口距最后一条消息停歇满 `24` 小时且存在未整理消息时触发 `idle` 整理该窗口全部未整理消息并重新计数（不清空窗口最近原文）；任务进入 `completed`/`failed` 或晚到工具结果补记触发 `task_end`，另支持 `manual`。非主角色完成长期记忆整理后，将其已整理且未投递的直接对话按窗口合并为 1 批推送给主角色观察（替代原 3 秒静默推送）。模型通过 `resolveMemory` 取启用的 `memory_model`，未单独绑定则继承 `chat_model`；缺绑定、角色删除中或模型维护时保留触发与进度、暂不调度；失败按 `[30s, 2m, 10m, 1h]` 退避（之后维持 1 小时），**不自动换模型**；角色目录暂时缺失或 `SQLITE_BUSY` 时暂停轮询并保留启动恢复标记（[283 §26](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#26-306-补修独立复验)）。
- **容量分批与严谨 JSON 校验（`GAP-04`／`R06`）**：[MemoryService](../../apps/backend/src/application/memory/memory-service.ts#L112-L345) 在绑定模型声明 `maxInputChars`／`maxOutputChars` 时，按完整请求（系统提示 ＋ `1000` 骨架冗余 ＋ 候选元数据 ＋ JSON 转义后证据分段 `memory_evidence_segments` ＋ 输出预留）核算预算并在发送前复检 `assertRequestCapacity`；未声明时使用保守默认（`DEFAULT_MEMORY_BUDGET_CHARS = 24_000`、`DEFAULT_OUTPUT_RESERVE_CHARS = 4_000`、`requestOverheadChars = 2_000`）。每子批校验严格 JSON schema 后原子提交并推进证据状态，任一操作失败整批回滚（已提交前序子批保留）。
- **混合检索与实际召回**。角色可按关键词、日期、人物和地点取回经历、日常摘要与日记。检索先登记候选，模型接受请求后按实际出站内容更新送达状态。自动概况、工具结果与原任务续行共用这套规则。同一次执行读同一条只计一次，容量裁掉的正文、仅供回查的编号及人工查找均不增加计数。[检索服务](../../apps/backend/src/application/memory/memory-query-service.ts) · [上下文裁选](../../apps/backend/src/application/conversation/agent-context.ts)
- **可选 Embedding 检索与回填**。向量缓存按所选资源、端点、协议、服务商和模型区分，切换配置或维度失配时可按新向量空间重算。后台回填仅在活动角色上运行，停机、删除和关机中止批次并等待结算。服务维护时检索可回退 FTS5，删除所选服务时同步清除选择。[Embedding 设置](../../apps/backend/src/application/memory/memory-embedding-settings.ts)
- **低频经历精炼**。自创建或最近补充至少经过 100 个决策轮，且近 100 轮实际召回至多一次的活跃事件可供整理器精炼。同日事件可归入日常摘要。精炼后，普通检索通过摘要或单独保留的珍惜细节、兴趣、承诺、实践及相关成长线索找到这段经历。原始事件、各次理解及证据仍可按编号核查。升级和角色迁移按同样规则重建索引。[记忆存储](../../apps/backend/src/storage/memory/memory-store.ts)
- **日记文件与主观分离（`GAP-06`、`DL-225`）**　角色用 `memory_write(action="diary")` 新建、追加或重写 Markdown，HTTP 入口为 `POST /v1/roles/:roleId/diaries` 和 `PATCH /v1/roles/:roleId/diaries/:diaryId`。追加以当前文件为准，追加和重写均合并 `eventIds`。读取详情和 `memory_query(action="diary")` 时按 SHA-256 刷新手改内容的快照与索引。分段按 Unicode 码点切片，默认 4000、上限 20,000。角色 `state_update` 仅在决策提交事务内按乐观锁浅合并，后台整理不可直接修改当前状态。纠错只改事件或摘要并写 `memory_revisions`。
- **日记写入恢复（角色业务库 V62）**　新建和更新可传 `operationId`。角色工具从宿主调用标识派生，同号同参数重放返回该篇日记，参数变更报 `DIARY_OPERATION_ID_CONFLICT`。同篇日记只允许一笔未决操作。[写入日志](../../apps/backend/src/storage/memory/diary-write-journal-store.ts)先保存完整目标正文、事件和原始哈希，同目录临时文件刷新后原子替换，复验目标哈希后记为 `file_committed`。快照、关联、FTS 更新与 `completed` 在同一事务提交，清空日志正文并保留回执。
- [恢复器](../../apps/backend/src/application/memory/diary-write-recovery.ts)重新校验工作空间路径。文件已达到目标时只补缺失的数据库记录，仍为旧内容或准备时就缺文件的新建、显式重写可发布已准备的完整正文。第三种内容记为 `conflict` 并保留原文件，重放返回 `DIARY_WRITE_CONFLICT`。发布前失败记为 `failed`，替换后数据库提交中断留待启动或下次日记读写恢复。

### 3.4 自主活动调度与统一额度预算（`186`＋`190`＋`DL-224`＋`DL-225`）

HTTP、CLI 与主角色工具修改每日额度时遵循相同的[输入规则](../../apps/backend/src/domain/role-activity.ts)。只切换无限状态会保留原限额，关闭无限后恢复原限额。指定限额时应为 1 至 1000000 的整数，超界不得更改原值与开关。

角色库 V58 在 `roles` 合并待反思的整理通知。V69 的 [反思机会](../../apps/backend/src/storage/conversation/reflection-opportunity-store.ts)复用自主唤醒的单一定时器和执行槽，领取与消费标记在同一事务内。空闲与整理后反思避让已有安排，晚间反思可与未来预约并存，按角色、本地日期唯一，仍须通过当日活动、日记新鲜度、静默、输入、角色、资源和额度检查。只有含真实直接输入或故事续写的整理可再次触发整理后反思。

V69 的[主动分享](../../apps/backend/src/application/conversation/autonomy-service.ts)按候选编号持久化，输入期间只回执 `scheduled`，发送前复查对话修订、真实来信、已解决话题、停止要求、时效、依据及当前渠道。消息、活动链接与 `delivered` 回执一并提交，重启仅重查待投递项。角色互聊仅参与方可见，转述不得升级为玩家自述。自主互聊按最近一次玩家输入限制再次发起。

**角色自己的心事**　[独处日记](../../apps/backend/src/application/conversation/recent-personal-entry.ts)只供本人回想。普通角色在桌面主窗的日常单聊里被问到近况，或收到玩家归来的问候时，可以想起过去 24 小时内最近一次独处新写的一篇短日记。普通问候只承接上次来信之后的新记录。只取没有关联事件、写入和活动均已核实、正文未被改动且能完整放入一条记忆概况的原文。它占一个空余名额，遇到更明确的话题或玩家有待关心的近况时让位。被模型接收后，同一篇不再因寒暄自动出现。另有明确话题或角色主动查阅时仍按原有权限检索，群聊与角色互聊不接收私人正文。

日记、私下打算与真正发出去的话分开核对。角色可以不提，玩家也不因此知情。[独处回顾](../../apps/backend/src/storage/conversation/autonomy-record-store.ts)只从实际发布的原话节选，待发和未发只显示状态。安静结束不生成聊天正文，已经确认的状态更新仍随执行提交。反思分段时沿用同一次活动，最后一段再结算。中断时，已经写入或仍可由写入日志恢复的日记由原操作负责，不另起一次反思重复写。没有产生副作用的失败仍可按原策略重试。

**关心的时机**　[近况](../../apps/backend/src/application/memory/concern-capture-service.ts)来自同一窗口里玩家自己的陈述。按原话确定有效期，估算时段只用于调度。开放问候和独处时可以带入一件仍有效的近况，隔日当面重逢有动作时也可以想起身体近况。已有原话、明确拒谈、另有牵挂或上下文放不下时，不额外提示。整理形成的同一件事不再作为另一条主动话头。角色自行决定是否提起，玩家也能重新提起。

只有背景进入模型请求且本轮完成，才记为已考虑。直聊里实际发布的问句、独处时实际送达的关心按台词核对原件，转题后另问的事不占用上一个话题的机会。同一原件换一次独处也不重复追问。主动关心遵守本地 23 时至次日 7 时的静默期，真实委托独立复核。仅主角色 `xiacheng` 能在有效授权内用手机答复核对近况，撤权后停止使用。手机按单条投递记录核验已送达的主动短信，后续独处收尾失败不撤销这条消息。

角色配置从记忆状态读取待整理数与最近批次。没有运行批次时，失败或待整理达到 80 条才显示「重新整理」，沿用手动批次接口与失败退避。

角色用 `autonomy_schedule` 自选未来时间。省略 `taskId` 会建立独立计划，显式带上当前任务编号可在到期后续做原任务。活动中转入后台的工具完成后，后续执行产生的主动分享归回当时的活动，主窗口消息与活动链接同时保存。首次思考选择安静结束时，系统保存私有活动记录。在既有安排之外，所有已启用且有模型与额度的角色支持三类克制反思唤醒：空闲防断链（无待执行安排且空闲 3～5 小时，本地 00:00～07:00 静默）、记忆整理后顺势思考（热聊整理完成后等待距最后直接对话静默满 10 分钟并合并同段长聊，24 小时静默整理可直接触发）以及每日 21:00～23:00 日终回顾（仅当天有互动且未写日记或末篇日记后有新互动、且静默满 10 分钟时触发）；自主反思的 Layer 4 自动注入今日日记状态与最近历史标题、今日事件（最多 8 条）及今日直接对话近期摘录（最近 50 条、上限 10,000 字）。

- **优先级与窗口**：调度优先处理待处理用户消息 → 到期或中断后待续任务（含带原 `taskId` 唤醒）→ 到期 `autonomy_wakes`；自主推进使用懒创建的 `nowadays-autonomy` 自定义窗口，仅当角色显式调用 `autonomy_share` 时向主窗口写入主动消息并推送 SSE。
- **额度口径与跨日预留**：[AutonomyService](../../apps/backend/src/application/conversation/autonomy-service.ts#L35-L475) 默认每日 `200` 点（可设 `unlimited`），在本地零点随 `localDate` 重置且不累计余额。**只有 `autonomous` 来源执行与其工具调用扣点**；由带原 `taskId` 唤醒续跑的 `origin="user"` 任务沿用 `user_chat / counted=0`（`198 R05`）。外部工具在连接建立前按派发时刻写入 `autonomy_tool_reservations`；实际派发立即提交（跨日重启补记仍归原 `localDate`），未派发失败则退还预留；额度耗尽时 `pauseForBudget` 保留原任务进度并自动安排次日零点 `budget_resume` 唤醒（`AUTONOMY_BUDGET_EXHAUSTED`）。

### 3.5 启动崩溃恢复顺序（`app.ts`＋`P4`＋`198 R01`＋`306`）

启动先取得安装排他锁，按全局发布日志收敛中断的角色迁移，再初始化预置角色、记忆和调度服务。后续服务按以下顺序处理上次退出的状态。[启动实现](../../apps/backend/src/bootstrap/app.ts)
1. `recoverDiariesOnStartup()` 逐个就绪角色处理未决日记，禁用模型整理也会执行。单个角色损坏或文件冲突不阻断启动。随后 `memoryRuntime.recoverOnStartup()` 将 `running` 批次标记 `failed (PROCESS_INTERRUPTED)`，回退未提交的 `processing` 证据，保留已提交子批与待处理触发。目录暂不可用则登记 `pendingStartupRecoveryRoles` 待就绪后补救。
2. `conversation.recoverOnStartup()` 逐角色检查 `execution.sqlite` 可续跑检查点生成 `resumableIds` → 清理中断 `model_calls` → `reconcileInterruptedInternalTools()` 将 started-only 内部操作归档 `unknown` 并按原日期补账 → `reconcileToolReservations()` 结算工具预留 → `recoverInterruptedExecutions()` 把非续跑执行转为失败／中断并按最新流标记分段保存半截输出为 `interrupted` 消息 → 将遗留外部工具标为 `unknown` → `reconcileCommittedGaps()` 应用尚未落实的 `task_decision_json`（按同任务最新执行择一且排除已有更晚主执行或续行记录的历史旧暂停，`198 R01`）→ 将仍为 `active` 的自主／用户任务重新入队恢复；进程启动恢复 `blockedWindows` 时排除以 `PROCESS_INTERRUPTED` 结算的异常，避免重启后锁死窗口；
3. `activity.reconcileStartup()` 收敛无在途工作的 `stopping` 记录 → `resourceService.reconcilePendingDeletions()` → `sceneImages.recoverOnStartup()`（保留 `auto`+`queued` 恢复调度、将 `auto`+`generating` 结算为 `SCENE_IMAGE_GENERATION_OUTCOME_UNKNOWN`，其余未结束任务结算为 `SCENE_IMAGE_INTERRUPTED`）→ `roleDeletion.reconcilePendingDeletions()`。

对话启动恢复还会检查角色库中未完成的阶段候选。可重试的技术失败有次数上限。恢复的裁决在同一事务内重核当前卡修订、入阶段标识、消息锚、阶段锁及最新有效证据。期间收到更正时读取更新后的原话。[阶段复核](../../apps/backend/src/application/conversation/stage-progression-verifier.ts)

### 3.6 首次配置引导与对话恢复流（`278 §4`）

1. **空白态创建角色**：[Home.tsx](../../apps/desktop/renderer/src/pages/Home.tsx#L75) 与 [Conversation.tsx](../../apps/desktop/renderer/src/pages/Conversation.tsx#L382-L386) 在无角色时渲染 `创建角色` 按钮打开 [Settings.tsx](../../apps/desktop/renderer/src/pages/Settings.tsx#L224) 新建表单；新建后角色活动默认 `stopped` 以便先配置绑定。
2. **对话模型绑定与启动入口**：在角色配置「模型 → 对话」选中保存服务与模型名（`Settings.tsx#L600-L602`）且存在已启用 `chat_model` 后，展示 `开始对话（先恢复活动）`／`开始对话` 按钮，必要时调用 `/activity/resume` 并跳转到对话页（[App.tsx#L155](../../apps/desktop/renderer/src/App.tsx#L155)）。
3. **对话页 `waitReason` 与失败回复就地恢复**：[ChatPane.tsx](../../apps/desktop/renderer/src/conversation/ChatPane.tsx) 与 [use-window-session.ts](../../apps/desktop/renderer/src/conversation/use-window-session.ts) 区分等待与拒绝态：`MODEL_MISSING` 提供 `配置对话模型`＋`重试`；`ROLE_STOPPED` 与发送被拒（`ROLE_ACTIVITY_STOPPED`）保留当前草稿并提供 `恢复活动` 按钮；`WINDOW_BLOCKED` 提示当前窗口不可继续；当回复在生字或恢复前失败且快照／`execution_failed` 给出当前 `failedReply`（或重启前遗留未回 `awaitingReply`）时，桌面端就地显示恢复横幅并提供 `重新回复`，经 `POST .../messages/:messageId/retry`（`{ executionId }`）以原 `submissionId` 重派，不复制用户消息、不重派已保存半截回复对应工具、不丢失本地输入草稿。
4. **已知实现与目标差异**：当前从 `Conversation` 点击 `配置对话模型` 进入设置再点 `开始对话` 会重置到该角色的 `defaultWindowId`（因切页卸载 `ConversationPage`，未保留原自定义子窗口 ID），属于 `283 §3` 标出的待联调项之一。

---

### 3.7 首次自主思考与模型上下文（DL-161、DL-164）

**已确认的下一版主对话契约**见 [DL-202](../digital-life-direction-decisions.md#dl-202-主对话-token-预算完整角色设定与按整理周期追加历史)。下文字符预算描述当前实现；切换为 token 预算、稳定前缀及分周期历史的实施状态见 [410 R2-14](../archive/07-documentation/second-round-strict-audit-backlog.md#r2-14-主对话上下文与前缀缓存)。

新建角色在自己的业务库登记一次首次思考资格。首次显式启用且对话模型就绪后，调度器在同一事务登记唤醒并消费资格。角色可选择行动、安排以后再做或继续等待。用户消息优先，额度与分享入口沿用 §3.4。凭据稍后就绪和进程重启都可补办资格。V22 及更早库中的已有角色升级后沿用原来的生活进度。

每次回复、办事与恢复续轮都按本次绑定的协议计算最终请求体的 UTF-16 字符数。未配置时总容量为 128,000，输出预留为 4,096。工具定义、附件和原生续轮块计入容量。优先保留必要人设、状态、本轮要求、任务目标和当前步骤引用的证据。历史消息或回执可用 `history_lookup` 在当前窗口或任务中搜索、按编号分页取原文。最低必需输入仍超限时产生 `MODEL_CONTEXT_EXCEEDED`，该轮没有模型调用或扣点。任务跨轮累计用量继续按 DL-157 计算。[请求选择实现](../../apps/backend/src/application/conversation/agent-context.ts)

### 3.8 网页原文与续读（DL-162、DL-163）

[内置浏览器](../../apps/backend/src/mcp/browser/tools.ts)按 MCP 稳定命名规则暴露五个工具。browser_open 打开公网 HTTP(S) 网页，browser_tabs 列出、切换或关闭标签。browser_read 提供正文、可见控件短编号和 offset/maxChars 续读，只有正文送达区间登记为阅读证据。browser_act 按文档内编号交互，browser_screenshot 只截当前视口，走工具图片回执。常逛清单沿用工作空间 Markdown。禁止自动下载。遇登录墙、验证码或人机校验须停止尝试并告知用户。允许普通浏览和轻量收藏，禁止支付、改密和账号安全操作，自主活动未经明确委托不得公开发帖、评论或发私信。

本地 MCP 可返回 HTTP(S) 文本资源或带页面来源、版本与可定位原文的结构化结果。原始工具回执保存预取内容。只有最终生成请求被提供方接受时，其中实际携带的原文区间才成为角色的阅读证据。每段记录 URL、页面版本、UTF-16 起止偏移、原文、工具及模型调用归属。明确拒绝的请求、仅有网址的结果和输入摘要均不推进位置。重叠阅读在同一页面版本内去重，换版和跳读保留各自区间。

角色通过 `web_reading` 的 `positions` 查询读过的版本和区间，通过 `read` 按工具编号和偏移继续阅读。记忆形成、事件证据和历史回查使用已送达原文。历史库升级会撤下尚未整理的预取证据，保留已形成的事件和引用。[网页证据实现](../../apps/backend/src/storage/conversation/web-reading.ts)

### 3.9 单角色迁移（DL-165、DL-166）

角色迁移包 v1 沿用[固定表清单](../../apps/backend/src/application/transfer/role-transfer-data.ts)。目标机仅从可核实的原件重建 V63 经历引用、参与者和衍生关联。v1 不携带独立事实版本及其锁定、事实来源表或本机待重算队列，不从当前房间成员推断历史见证人。

V66 关注线与历史、V67 偏好与抑制各为一组可选扩展。缺少整组的旧包仍可导入。随选定时间线迁移的关注线、偏好及锁定状态必须能用直聊原件重建并通过权限和内容校验，依赖群聊见证的投影留在源机。删除项仅迁移抑制记录。预检和安装都并入目标机已保存的删除选择，回退旧时间线同样受语义键和原件指纹限制。

V68 的 `worldbook_activation_states`、`story_progress_projections` 和 V69 的 `reflection_opportunities`、`proactive_share_candidates` 属于本机运行态、可重建投影或待核验队列，不进入 v1 角色包与时间线指纹。

角色包导出前先恢复源机未决日记，按实际打包的 Markdown 字节校准日记快照。目标库重建检索索引，`diary_write_journal`、操作回执及写入临时文件不随包迁移。导入预检只读，遇到本机未决日记会提示先恢复。

用户可在关闭后端后导出一个角色，预检包和目标服务，选择时间线并导入。版本化包保存角色业务事实（含可选 `role_scene_references` 与空表时的 v1 时间线指纹兼容）、任务用量、工作空间笔记及受管素材。目标安装按其本地服务编号和用途重新绑定，用自己的密钥调用，缺失映射保持待配置。导入后角色处于停止状态，已派发但尚未决算的执行保留可查事实。目标启动前先恢复中断的发布。

同一身份的两条时间线按持久化事实和共同基线比较。发生分化或证据不足时，预检要求用户明确选择。选择沿用本机只保留已有记录，采用包则发布该包的完整时间线。确认前会重验本机、包和服务映射。原包可留作独立副本。[操作与返回状态](../../apps/backend/README.md#7-单角色迁移)

迁移包导入和导出使用同一 256 MiB 最终 UTF-8 文件上限，包含 JSON 结构和 Base64 素材。HTTP 预检和应用各自读取并校验一份包，操作内的角色身份、活动守卫、令牌与发布均基于当次快照。

### 3.10 成长记忆与跨窗口讲述（DL-167～DL-181）

整理器在事件修订中保存逐条说法。每项可回查证据、来源时间和整理时间。用户原话、角色已经讲过的话都要与对应说话者的真实消息片段匹配，短引文保留句子语境。角色推断、尚未知的部分、过去的感受与后来的理解各有归属。普通摘要仍可检索，老记录保留原有证据。

实践经验记录适用情境和实际结果，同一方法按来源时间选择当前可检索的版本，旧版本仍可回查。相关经历可以在事件详情中双向追溯。值得珍惜的细节及搁置中的兴趣能在低频精炼中保留。角色怎样行动和是否开口，由当下对话或自主活动决定。

自动召回从当前用户消息、明确承接的前文或当前任务步骤取得查询词，命中时带经历日期与相关片段。仅为核对已讲范围时，`history_lookup(scope="spoken")` 可查同角色其他用户可见窗口的回复；中断只计确实发出的部分，独处窗口的想法留在原处。[实现与验证](../archive/09-role-runtime-and-transfer/long-dialogue-quality.md)

经历详情的原始证据包含成功的跨角色记录查询时，从本角色保存的工具调用投影 `consultedRoleId`。经历页用该字段标示「查询所得」，并优先打开对应回执。证据归属仍是实际调用角色，存量经历直接从原始证据识别（DL-214）。

要核对用户本人说过什么，角色可用 `history_lookup(scope="user_quote")` 按关键词或消息、证据编号查找。原话保留发言人、时间与对应记录。当前执行及来源窗口须同属该角色的本机直接对话，且当时处理过相应发言。记忆整理仍在排队时也能回查。正常对话按需使用这项工具。

桌面在「关系 → 经历」提供事件、日常摘要及历史关键词查找入口。用户可以修改正文，并明确选择要替换或撤下的线索。未选择的线索继续有效，替换文本注明更正来源。每次保存校验版本，冲突时用户可对照最新记录保留草稿。事件、摘要及原始消息各有自己的出处，人工更正和角色自行纠正分别写入修订记录。

构造文本模型请求时，来自其他业务本地日期的聊天消息带上发送日。选中跨日消息时，系统另给出一次本轮当地日期，供角色理解原话中的“今天”“昨晚”。日期说明随被选中的消息一起计算上下文容量。业务消息、展示文字和原文回查保留当时的内容。发送日只标明说话的时间，事件发生时间仍看当时所说的内容及其证据。

### 3.11 世界书与个人经历（DL-182、DL-227、DL-241）

DL-242 的地点条目另带可选 `place`，可设置明确地点别名、通用背景类别和一张专属图。舞台在实际换场时解析启用且角色已知的地点，按标题或明确别名定位。普通关键词继续用于正文召回。编辑端支持 PNG、JPEG、WebP 单帧图片，每张最多 2 MiB。带地点条目的单本导出采用 `nowadays-worldbook-v2`，图片随书携带；纯文字旧书可沿用 v1。角色库按内容哈希保存图片，句段保留当时的资源引用，模型上下文只使用文字。[地点背景专项](../archive/05-model-settings-and-dialogue/worldbook-location-backgrounds.md)

世界书归属角色实例（按 `role_id` 隔离保存在独立 `role_worldbooks`）。作者可按书、条目分别启停，并标记“角色已知”或“仅作者可见”。匹配本次收到的新消息或当前任务目标，关键词支持别名。对话历史、角色刚生成的答复、另一条世界书的正文都不会自行触发下次匹配。命中条目进入当次可选上下文，各轮共用同一角色的数据。未命中时无世界书常驻段落。

角色主动查询时可以使用从经历或原话中找到的实体名或别称。`worldbook_lookup` 只投影本角色当前修订中启用且标为 `known` 的书与条目，提供条目来源、修订及正文。主动与自动命中共享一次执行最多 6 个不同条目、4,000 字符的预算，每次实际模型请求还受其上下文余量约束。读到过的同一条目只占一份额度。历史工具记录保存查阅引用，正文在有效范围内按实际请求投递。[世界书匹配](../../apps/backend/src/domain/worldbook.ts) · [模型上下文](../../apps/backend/src/application/conversation/agent-context.ts)

桌面入口为「角色配置 → 世界书」（按 DL-245 使用独立标签、书本切换、条目清单与详情，编辑沿用三段式弹窗，支持热生效写入与单本 JSON 导入。导出统一从「设置 → 角色管理」勾选世界书，每本书分别写入一个 JSON）。通过世界书页面主动导入 JSON（支持 SillyTavern 独立世界书字典或数组格式、含 `character_book` 角色卡 JSON 及 Nowadays 世界书导出 JSON）经预览确认后直接加入当前角色的书库。选择「加入草稿」时可先编辑再保存；未明确标注知情范围的常规关键词条目默认归为“角色知道”，依赖正则、常驻或选择条件的条目保留导入但默认停用并说明原因，缺关键词、正文为空或正文超 1800 字条目跳过并在导入明细中列出。仅在尚无独立记录时，带 `character_book` 的旧角色卡兜底解析未标注条目先放作者区（`author_only`），原始卡片保留。单本世界书不设最大条目数上限（保留每角色最多 16 本、单条关键词 1–16 个且单个 ≤ 64 字、书名/标题 ≤ 80 字、正文 ≤ 1800 字），支持搜索筛选、别名、条目启停与保存冲突提示。

一次主模型调用的条目使用记录带书、条目、版本、调用及触发消息标识，区分实际提供与因预算省略。世界书使用记录接口以 `executionId` 查本次执行的去重条目，追加 `modelCallId` 可核对某次模型请求实际收到的设定。对应的消息证据可以从个人记忆事件回查。条目提供给角色只说明设定可用，角色是否亲历、曾向谁讲过、某条传闻是否获证实，仍需按消息和事件证据判断。

### 3.12 普通角色对话批次与查阅来源（DL-186）

普通角色完成一轮用户来信时，回复、已处理来信和批次锚点在源角色库同一事务提交。按 DL-223，普通角色的长期记忆整理完成后，按窗口合并并投递本批已整理、尚未投递的直接对话。条数包含实际处理的来信与对应回复。启动时重读待投递批次，主角色库用 `batchId` 作 `wake_id`，登记后确认源端。唤醒目标携带源角色、窗口、批次编号、序号范围、条数和完成时间。调度、活动态和额度沿用自主唤醒规则。

主角色可忽略批次，也可调用 `app_role_records_query` 的 `messages` 分支，按 `roleId`、`windowId`、`batchId` 读取批次成员。序号区间为 `(afterSeq, upToSeq]`，分页沿用同一批次或上界，并以 `nextAfter` 继续。跨角色查阅回执进入主角色的工具结果证据，保留源角色、窗口、原消息编号、发言时间与查阅时间。引述中的发言只有原窗口内的身份。

### 3.13 角色间会话、存证与动态（DL-187）

普通角色的[自主互聊](../../apps/backend/src/application/conversation/peer-contact.ts)与内置主角色的发起权限分开。双方都见过对方的群发言，且开着自主反思、处于可用状态、有剩余额度、避开静默时段时，反思结束后可获得一次单独的联系机会。每人滚动 24 小时最多一次开场机会，最近已有其他会话时暂缓。任一方希望保持距离时不发起。普通联系轮换候选，再次联系须有新往来或用户来信。机会十分钟内有效，派发前复核双方和来源。角色可不联系、不回复或主动结束，双方最多共六轮。每轮按原自主模型与工具的实际调用扣点。

没有用户新来信时，共同筹备和久别重联也可使用同一额度，优先考虑已认领的分工。一次计划版本对每名同伴最多提供一次筹备开场。曾有双向私聊且至少 30 个现实日没有共同往来的熟人，可凭同一组共同见闻获得一次重联机会，双方不能轮流重复触发。沉默也消耗机会。筹备和重联产生的私聊不能自行触发下一轮筹备。

筹备开场只提供本人设定、时间、原约定、自己的分工与已写材料。接话时沿会话编号复核同一份约定，各自读取自己的记录。双方可核对本版约定中共同见证的群聊片段，保留时间、分工和未定条件。普通互聊不加载其他多人约定。任一侧在等待期间撤回依据，旧回复停止发出。

角色可通过 `role_chat_reply.preparation` 在正文后附上独立成果，最多 400 字符。只能写出当下能完成的内容，不代办现实事务，不自动标记履约。[机会记录](../../apps/backend/src/storage/memory/peer-outreach-store.ts)只保存依据、关联会话与材料长度。双方会话已完成、同步且原件有效时，作者可在原群约定的当事人齐聚且无新听众时使用自己的成果。正文、对方回复、私下约定及其成果均不随之公开。

普通互聊模型只看本人角色设定、当前时间、双方可知道的经历与本次会话。只提供固定对象的 `role_chat_reply`，不提供用户对话、日记、其他角色私聊、管理工具或额外世界书检索。普通互聊同样保留双方记录，用户可在动态页的「往来」查看。未发出的想法不进入往来。

主角色通过 `app_role_chat_start` 指定另一角色、话题和开场白。每次发起分配独立 `sessionId`，开场计第一轮，默认最多 6 轮，可指定 2～12 轮。接收方在自己的自主预算和用户消息优先队列内用 `role_chat_reply` 发言。显式结束或达到上限时双方记为 `completed`。停止、额度耗尽或未作答的原因可在会话详情读取。

双方的业务库各自保存显示名快照、会话和按序发言，每轮拥有独立 `exchangeId`。发起方先保存决策及待同步标记，接收方在同一事务保存发言、证据及下一轮所需的唤醒，启动时可重放。封口时双方各自在本库登记记忆整理触发，整理器按持有者视角处理 `role_exchange` 来源，保留发言角色与时间。不同互聊按会话分批整理。直接对话中的用户以「用户」标记，互聊中按该轮的发言者归属。

仅主角色发起的会话沿用话题和对方最新一轮发言做召回。为衔接尚未整理的近期对话，角色还可参考自己在本机直接窗口已发表的相关回复摘录。摘录携带发言时间，占用该次互聊的可选上下文。发言只能证明当时说过，核对具体事实时应保留来源与不确定性。

`GET /v1/role-exchanges` 按开始时间倒序返回去重摘要，支持 `from`、`to`、`limit` 和 `offset`。`GET /v1/role-exchanges/:sessionId` 返回该次会话和按轮次排列的完整记录。动态页在「全部」和「往来」中按会话展示，单方删除后沿用另一方的存证和姓名快照。

### 3.14 动态待回复与任务续行（DL-208，待落地）

角色已发出的直接对话消息与任务等待关联后，动态页显示「等你回复」及活动进度。动态详情和对话回复同一提问时只写入一条答复记录。服务端接收答复后同步结束本次等待并按原任务编号恢复执行，任务进度继续在动态详情展示。见 [开发方案](../archive/02-desktop-ui-and-relations/demo-dialogue-settings-development-plan.md)。

## 4. 已验证范围、未实现／未验证边界与验证命令

### 4.1 覆盖边界矩阵

| 类别 | 范围与依据 |
| --- | --- |
| **已通过离线／本机假端点独立复验** | • P0～P5 全部后端链路（[184](../archive/01-backend-prototype/p2-06-acceptance-report.md)、[188](../archive/01-backend-prototype/p3-independent-review.md)、[190](../archive/01-backend-prototype/p4-recovery-acceptance-report.md)、[195](../archive/01-backend-prototype/p5-independent-review.md)）<br>• `GAP-01`～`GAP-06` 离线能力补齐（[198 第三轮复验](../archive/01-backend-prototype/p5-capability-gaps-independent-review.md#r01-第三次补修的独立复验) 关闭 `R01`～`R06`）<br>• 任务结束记忆整理与存储／目录异常恢复（[283 §26](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#26-306-补修独立复验)）<br>• 首次自主思考、网页送达证据、单次上下文与角色迁移见 [401](../archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md)，当前全量计数见[验收基线](../STATUS.md#验收基线与命令) |
| **后续决定与候选** | • `DL-115` 远程 Streamable HTTP MCP（排期于桌面端收口后）<br>• [196 管理与体验候选](../archive/01-backend-prototype/backend-capability-gap-plan.md#管理与体验候选)的其余候选（取消待处理消息、资源归档、MCP 测试连接、全局端口／目录 GUI 设置、诊断导出包、离开期间未读摘要、消息附件／图片理解、定时一致性备份与恢复）<br>• [196 `OPS-01`～`OPS-04`](../archive/01-backend-prototype/backend-capability-gap-plan.md#同类功能排查)（失败执行主动重试入口、窗口当前执行聚合快照、按角色独立暂停自主活动开关、任务／活动／日记游标分页与筛选） |
| **已实现但待真实服务／端到端独立验收** | • `278 §4` 首次配置完整链路、自定义子窗口返回、重连恢复等待状态与模型失效重验（见 [279 §3](../archive/06-workflow-simplification/workflow-simplification-two-pass-review.md#3-第三轮端到端复核) 与 [283 §27](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#27-文档迁移与-292-第-67-节独立复核)）<br>• 非历史 DeepSeek Anthropic Messages 之外的真实模型服务兼容、真实上游流式中断＋续传恢复、真实第三方 Skill 环境依赖<br>• `toolForegroundWaitMs`（原型默认 `2000ms`）按真实工具延时校准、多后端并发与更广泛 SQLite 损坏场景 |

### 4.2 可运行验证命令

```powershell
# 1. 后端类型检查与全部正式单元测试（须 Node 24；离线模型与本地工具样例）
cd apps/backend
npm run typecheck
npm test

# 2. 后端 P0～P5 + 离线完整 21 步验收脚本（报告输出到根目录 test-results/backend-acceptance/）
npx -y node@24 scripts/verify/accept-offline.mjs

# 3. 桌面渲染器检查/单测 + 桌面壳单测（electron-executable.cjs 从 apps/desktop 解析，无需根 node_modules）
cd ../desktop/renderer
npm run check
npm test
npm run build
cd ..
npx -y node@24 --test tests/unit/*.test.cjs

# 4. 仓库级分层门禁、文档链接与仓库卫生巡检
cd ../..
npm run verify:unit
node scripts/check-docs.mjs
node scripts/check-repo-hygiene.mjs
```

---

## 5. 遗留问题、源码索引与归档溯源

### 5.1 遗留问题与后续入口

- `278 §4` 首次配置、返回来源窗口与断线等待原因尚未经过端到端独立复验（参见 [STATUS.md](../STATUS.md#当前待办) 与 [283 §3／§27](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#27-文档迁移与-292-第-67-节独立复核)）。
- E2E 启动依赖隔离（`292-R08`）已切到优先解析 `apps/desktop/node_modules/electron` 并保留环境变量与开发机根目录兜底，已在无根目录 `node_modules` 的干净隔离目录实测通过（见 [292 §8～§9](../archive/06-workflow-simplification/remaining-deletion-maintenance.md#8-292-r05292-r08-补修与自验生图停用拦停跨页探测样图失效预览服饰归属与-e2e-依赖解析)），独立复验及真包交付进度见 [状态页](../STATUS.md)。
- 远程 MCP（`DL-115`）、备份／恢复／诊断／失败主动重试（`196` 候选与 `OPS`）按 [STATUS.md](../STATUS.md) 优先级推进前逐项确认产品决定。

### 5.2 主要源码索引

| 分层 | 核心文件 |
| --- | --- |
| 启动、配置与加密 | [config.ts](../../apps/backend/src/bootstrap/config.ts) · [app.ts](../../apps/backend/src/bootstrap/app.ts) · [secret-cipher.ts](../../apps/backend/src/security/secret-cipher.ts) |
| 存储引擎与事务 | [schema.ts](../../apps/backend/src/storage/core/schema.ts) · [role-storage.ts](../../apps/backend/src/storage/core/role-storage.ts) · [checkpoint-store.ts](../../apps/backend/src/storage/conversation/checkpoint-store.ts) · [transaction-group.ts](../../apps/backend/src/storage/core/transaction-group.ts) · [app-store.ts](../../apps/backend/src/storage/core/app-store.ts) · [role-store.ts](../../apps/backend/src/storage/role/role-store.ts) · [conversation-store.ts](../../apps/backend/src/storage/conversation/conversation-store.ts) · [memory-store.ts](../../apps/backend/src/storage/memory/memory-store.ts) · [autonomy-store.ts](../../apps/backend/src/storage/conversation/autonomy-store.ts) |
| 角色、节点执行与工具 | [role-access.ts](../../apps/backend/src/application/role/role-access.ts) · [role-service.ts](../../apps/backend/src/application/role/role-service.ts) · [conversation-service.ts](../../apps/backend/src/application/conversation/conversation-service.ts) · [agent-graph.ts](../../apps/backend/src/application/conversation/agent-graph.ts) · [agent-tools.ts](../../apps/backend/src/application/conversation/agent-tools.ts) · [model-binding-resolver.ts](../../apps/backend/src/application/resources/model-binding-resolver.ts) · [local-server.ts](../../apps/backend/src/mcp/local-server.ts) · [client.ts](../../apps/backend/src/mcp/client.ts) · [skill-library.ts](../../apps/backend/src/skills/skill-library.ts) |
| 记忆、自主与通信 | [memory-service.ts](../../apps/backend/src/application/memory/memory-service.ts) · [memory-runtime.ts](../../apps/backend/src/application/memory/memory-runtime.ts) · [memory-query-service.ts](../../apps/backend/src/application/memory/memory-query-service.ts) · [autonomy-service.ts](../../apps/backend/src/application/conversation/autonomy-service.ts) · [routes.ts](../../apps/backend/src/http/routes.ts) · [errors.ts](../../apps/backend/src/domain/errors.ts) · [commands.ts](../../apps/backend/src/cli/commands.ts) |
| 桌面首次配置入口 | [App.tsx](../../apps/desktop/renderer/src/App.tsx) · [Home.tsx](../../apps/desktop/renderer/src/pages/Home.tsx) · [Conversation.tsx](../../apps/desktop/renderer/src/pages/Conversation.tsx) · [Settings.tsx](../../apps/desktop/renderer/src/pages/Settings.tsx) · [ChatPane.tsx](../../apps/desktop/renderer/src/conversation/ChatPane.tsx) · [use-window-session.ts](../../apps/desktop/renderer/src/conversation/use-window-session.ts) |

### 5.3 归档与独立复核溯源

- **P1 角色与存储**：[169 P1 开发文档](../archive/01-backend-prototype/p1-role-storage-development-guide.md) · [170 P1 契约](../archive/01-backend-prototype/p1-01-contract.md) · [171 实现记录](../archive/01-backend-prototype/p1-implementation-record.md) · [172 独立复验](../archive/01-backend-prototype/p1-independent-review.md)
- **P2 记忆、Agent 与本地 MCP／Skill**：[173 开发文档](../archive/01-backend-prototype/p2-memory-agent-development-guide.md) · [174 P2 契约](../archive/01-backend-prototype/p2-01-memory-agent-contract.md) · [180 回复链记录](../archive/01-backend-prototype/p2-05-agent-conversation-record.md) · [184 整体验收](../archive/01-backend-prototype/p2-06-acceptance-report.md)
- **P3 自主推进**：[186 开发文档](../archive/01-backend-prototype/p3-autonomy-development-guide.md) · [187 实施记录](../archive/01-backend-prototype/p3-autonomy-implementation-record.md) · [188 独立复验](../archive/01-backend-prototype/p3-independent-review.md)
- **P4 崩溃恢复**：[190 验收报告](../archive/01-backend-prototype/p4-recovery-acceptance-report.md) · [191 修复记录](../archive/01-backend-prototype/p4-recovery-fix-record.md)
- **P5 交付与 GAP-01～06 能力补齐**：[193 交付指南](../archive/01-backend-prototype/p5-prototype-delivery-guide.md) · [195 整体复核](../archive/01-backend-prototype/p5-independent-review.md) · [196 缺口计划](../archive/01-backend-prototype/backend-capability-gap-plan.md) · [197 实施记录](../archive/01-backend-prototype/p5-capability-gaps-implementation-record.md) · [198 独立复核](../archive/01-backend-prototype/p5-capability-gaps-independent-review.md) · [199 修复记录](../archive/01-backend-prototype/p5-gaps-review-fix-record.md)
- **操作链路简化与记忆收口**：[278 §4 首次配置](../archive/06-workflow-simplification/project-workflow-simplification-fix-plan.md#4-第一次配置与对话恢复) · [279 端到端场景](../archive/06-workflow-simplification/workflow-simplification-two-pass-review.md#3-第三轮端到端复核) · [283 §26 记忆复验／§27 文档与待测](../archive/06-workflow-simplification/workflow-simplification-independent-review.md#26-306-补修独立复验)
