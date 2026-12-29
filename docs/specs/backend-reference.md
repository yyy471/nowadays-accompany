# 后端实现参考

按需查询已有入口、接入示例和历史验收场景。本文保留整理时的方案与原章节锚点，具体路径、类名、技术选型和旧流程不约束后续实现。开发时遵循[后端开发规范](./backend-development.md)，验证范围按[测试指南](./testing.md)和本次风险决定。文中对 DL 登记、独立复验、归档与全量回归的要求仅供追溯。

## 1. 开发前先找已有入口

从用户当前可执行的动作出发，列出入口、最终写入位置、读回方法和中断后的恢复方式。确认谁持有角色库事务，谁有权重试。功能相似时先找公共步骤，把不同的数据格式和权限保留在对应处理器里。

| 新需求 | 从这里开始 | 需要保留的区别 |
| --- | --- | --- |
| 增加一种可导入材料 | [材料处理器](../../apps/backend/src/application/transfer/import-handlers.ts) → [提交器](../../apps/backend/src/application/transfer/role-module-import-apply.ts) → [跨库恢复记录](../../apps/backend/src/application/transfer/role-module-import-journal.ts) | 解析、冲突和预览按类型处理。身份迁移另有历史时间线规则 |
| 增加角色可代办的设置 | [代办工具](../../apps/backend/src/application/role/admin-tools.ts)和对应 HTTP 路由 → 同一设置用例 | 区分用户专属字段、角色可写字段和脱敏回读。只读、写入和实际探测分别声明 |
| 增加任务能力 | [角色工具目录](../../apps/backend/src/application/conversation/agent-tools.ts) → [派发规则](../../apps/backend/src/application/conversation/tool-dispatcher.ts) → [任务生命周期](../../apps/backend/src/application/conversation/task-lifecycle.ts) | 先明确副作用、验收类型、回执键、取消与重放行为。普通工具可直接完成，精修按需开启 |
| 增加创作路线 | [系统 Skill](../../apps/backend/assets/skills/nowadays/SKILL.md) → [材料组装](../../apps/backend/src/skills/authoring.ts) → [材料稿次](../../apps/backend/src/skills/material-store.ts) | 复用隔离模型轮次，单独维护专业审稿、试演、签审和用户确认。保持关系发展型原稿与语义 |
| 增加外部工程执行器 | [宿主目录](../../apps/backend/src/mcp/engineering-catalog.ts) → [工程服务注册](../../apps/pi-mcp/src/registry.mjs) → 执行器目录 | 分离产品命令与事件解析。工作区、模型来源、结算和发布由宿主管理 |
| 增加模型或工作流 | [模型目录](../../apps/backend/src/domain/model-providers.ts)、[协议适配](../../apps/backend/src/model/protocols.ts)、[角色生图设置](../../apps/backend/src/application/media/scene-image-settings.ts) | 分别验证服务连通、型号能力、有效工作流和实际生成。计量用相同原始响应作对照 |

例如加入新格式的世界书时，在来源读取器中识别输入，交给已有世界书处理器。沿用预检、重名选择、目标修订校验和提交记录。只有出现新的业务材料类型时才添加处理器。详见[材料接入](./role-materials.md)。

## 2. 分层与依赖

| 位置 | 负责 | 评审时拦截 |
| --- | --- | --- |
| `domain/` | 身份、数据结构、约束、可独立测试的纯计算 | 引入 SQLite、HTTP、SDK、宿主装配、环境变量或当前进程状态 |
| `infra/` | 通用文件发布、图片解码、进程和路径操作 | 引用应用服务或存储实现，替上层决定目标、权限或确认 |
| `skills/` | 系统 Skill 装配、创作检查、材料回读与导出 | 反向调用导入服务、绕过预览提交材料或复制协议 |
| `application/` | 跨步骤用例、权限、任务状态与事务边界 | 在不同渠道复制写入、冲突处理、计费、恢复或交付判断 |
| `storage/` | 表、迁移、查询、约束、短事务与回执的条件更新 | 反向调用路由或应用服务，在事务内等待网络、子进程或模型 |
| `http/`、`cli/`、角色工具 | 参数转换、入口授权、响应与诊断 | 绕过用例写数据库，把用户专属配置直接交给模型 |
| `model/`、`mcp/`、`scene/`、`tts/` | 厂商协议、传输、外部进程与适配 | 变更父任务状态、选择发布稿、私自切换模型或重试未知副作用 |
| `bootstrap/` | 组装、注册与释放进程资源 | 让业务模块反向获取全局容器，使用模块级可变业务单例 |

- 以每个应用实例为范围注入依赖。构造参数只暴露调用者需要的操作。新增模块使用明确接口和组合，已有实现足够时直接复用。分层检查见[架构回归](../../apps/backend/tests/unit/architecture-boundaries.test.ts)。
- 新查询优先放到对应存储模块。拆分存储时传入同一个数据库连接，保留原子事务和外键，避免为同一写入再开第二个连接。性能变更先对比业务结果，再比较查询次数与耗时。
- 旧入口只转换参数并委派。迁移路径要覆盖已有数据、旧调用名和升级后的首次重启。新增依赖方向先澄清职责，不能通过扩大历史例外清单绕过检查。

### 新增接口和共享类型

- HTTP 子路由从 [ApiServices](../../apps/backend/src/http/api-services.ts) 直接导入类型，使用 `Pick<ApiServices, "appearance">` 等声明实际使用的服务。子路由不从注册入口反向取类型。类型约束只影响编译期，需要隔离的调用者还要在装配时得到只含所需操作的对象。
- 共用记录从其定义处导入。任务状态和执行记录见[会话记录](../../apps/backend/src/domain/conversation-records.ts)，附件种类与校验共用[同一枚举](../../apps/backend/src/domain/message-attachment-kind.ts)。保持旧入口的类型转出只为调用兼容。工具函数若被下层模块使用，抽到没有上层依赖的位置，如[会话检索分词](../../apps/backend/src/application/conversation/context-terms.ts)。
- 纯类型引用使用 `import type` 或显式的 `type` 修饰符。将具体服务改写成 `Pick<具体服务, …>` 仍然会建立到该服务文件的依赖。两侧互相调用时，在使用方或独立模块声明所需的操作，装配处接入已有实现。

### 共用材料与场景规划

- 角色 Markdown 的头部、阶段、问候标识和追加哈希由[阶段解析器](../../apps/backend/src/domain/stage-card-markdown.ts)统一处理。PNG、酒馆 JSON、图片和模型辅助整理留在[整卡导入器](../../apps/backend/src/application/role/role-card-importer.ts)。创作和导入从定义处取共用逻辑。
- [材料清单](../../apps/backend/src/domain/role-module-format.ts)与[纯数据回读](../../apps/backend/src/domain/portable-materials.ts)服务于创作与正式导入。磁盘读取仍由来源入口限定范围。改动格式时重建系统 Skill，同时跑[仓库脚本](../../apps/backend/scripts/verify/check-role-materials.mjs)的两种 Schema、普通和选择性材料样例，再核对独立脚本与正式预检。
- [文件发布](../../apps/backend/src/infra/publish-files.ts)保留临时目录、排他写入、目标复核和失败清理。上层传入目标范围校验与冲突处理。[世界书图片标识](../../apps/backend/src/domain/worldbook-image-id.ts)按原始字节计算，完整解码和尺寸限制交给[图片校验](../../apps/backend/src/infra/worldbook-images.ts)。独立脚本需说明哪些校验仍须正式预检。
- 依赖[材料内部结构](../../apps/backend/src/application/transfer/import-material.ts)时仅导入类型。它可引用领域类型及从导出目录推导的模块键。读取器、处理器、媒体和衣柜共用这一份定义。公开预览按需组装，禁止直接展开含路径、文件、延迟加载函数和暂存信息的内部对象。
- 导入所需的服务在[导入宿主接口](../../apps/backend/src/application/transfer/material-import-host.ts)中声明。衣柜批次只取应用库和角色访问，恢复日志再取目录与事件。媒体和经历写入器只在创建后、写入前用 `track(file)` 登记文件。补偿仍由原日志执行。整包身份迁移专用的 `readPackage` 留在迁移服务。
- 场景提示词与返回解析放在[场景规划](../../apps/backend/src/scene/model-planner.ts)。涉及维护等待、重取绑定、调用登记、用量和释放时改[应用层调用](../../apps/backend/src/application/media/scene-plan-runner.ts)。登记失败不发请求，流中取消也要结算已有用量并释放一次。

## 3. 会话、任务与外部工程

### 会话装配与任务协作

- 在[会话服务](../../apps/backend/src/application/conversation/conversation-service.ts)中用完整的类型化对象装配[会话上下文](../../apps/backend/src/application/conversation/conversation-internal-types.ts)。构造期间不调度、不恢复、不调用模型。不要用双重类型断言或逐个回填来掩盖缺失依赖。启动后仍需绑定的附件、场景和房间调度通过既有设置方法注入，使用时再读取最新值。
- 执行器与调度器通过 `ExecutionRunnerPort`、`ConversationSchedulerPort` 协作。会话服务把操作转发给现有实例，保留参数、返回值、异步结算和取消顺序。任务发起只取[资源授予操作](../../apps/backend/src/application/conversation/task-lifecycle.ts)。流订阅与重启恢复归会话服务持有。增加协作方法时，检查现有操作是否已覆盖需求，并用行为测试约束调用时机。
- [代办入口](../../apps/backend/src/application/role/admin-services.ts)用 `listTasks`、`getTask` 和 `runMemoryPending` 访问会话。应用只转交这三项操作。模型工厂、工具目录的数据结构分别从[本轮模型](../../apps/backend/src/application/conversation/turn-model.ts)和[工具目录定义](../../apps/backend/src/application/conversation/tool-catalog-types.ts)导入，避免反向引用服务和注册器。
- 群聊共用[发言与座位快照](../../apps/backend/src/application/conversation/room-turn.ts)。角色发言只取当前任务所需的资源与结算操作。房间续行保留原发言、修订号和见证人，来源失效不得改投直聊。回归覆盖[构造与显式恢复](../../apps/backend/tests/integration/conversation-startup.test.ts)、重复重启、迟到结算、停机和房间失效。
- 现场首屏使用 `channel=scene&includePhoneState=1`，在同一事务返回分页正文和独立的短信状态 `phoneTail`。普通渠道分页不混入其他渠道的消息。
- `POST /v1/roles/:roleId/windows/:windowId/messages/search` 和 `POST /v1/rooms/:roomId/history/search` 只读检索当前窗口或房间。请求体传关键词 `query`、可选渠道 `channel`、游标 `before` 和页长 `limit`（默认 40，最多 80）。空白分词，最多 512 字、32 词。单聊可按附件类型筛选，群聊可按发言人与日期范围筛选。结果按先后顺序返回，`nextBefore` 为空表示没有更多匹配。
- 群头像在创建时可选，已有房间通过 `PUT /v1/rooms/:roomId/avatar` 提交 `metadataRevision` 和 `avatar`（方形 PNG 数据 URL，传 `null` 移除）。应用库单独保存静态 WebP 缩略图。房间目录和快照只带 `avatarId`，按房间和图片标识读取。换图或移除只推进元数据版本。
- [群聊接口](../../apps/backend/src/http/room-routes.ts)创建房间可填写公开的 `premise`、起始 `channel` 和一本 `sharedWorldbook`。创建、打开、切换视图都不调模型。发送、点名、继续和调整成员可以指定 `scene` 或 `phone`。发言沿用受理时的渠道和见证名单，预点名在下一人领取时切换。旧客户端不指定渠道的成员操作同时作用于两边，旧发言按现场回放。
- [私人记忆](../../apps/backend/src/application/memory/room-private-memory.ts)在发言角色自己的模型内判断。移除房间的手选记忆接口和授权计数。新近交流或话题、听众、场合变化可能增加一次无工具调用，超时或结果不可用时不附加提示。判断不会扩大公开记忆查询、世界书、工具或阶段证据的可见范围。详见[单聊和群聊的记忆衔接](./storage-memory-and-autonomy.md)。
- [互动故事](../../apps/backend/src/application/story/story-service.ts)的打开、续写和修订响应只返回当前卷的一页正文与前后游标。`GET /v1/stories/:id/volumes/:volume` 使用互斥的 `before` 或 `after` 序号，`GET /v1/stories/:id/thread` 支持 `before` 和 `person`。默认读取 12 轮，上限 40 轮，结果按序号递增。桌面补页携带作品版本，旧版本返回冲突，回看不更新书签。
- [房间推进](../../apps/backend/src/application/conversation/room-story.ts)与互动故事共用驻留节奏和玩家选择判定。玩家主动请角色开场时，若有故事起点和多位可发言成员，导演根据当时的处境选择首位。每次自由推进最多由旁白引入一次现场变化，随后留给角色和玩家回应。撤回或中断后从上条有效发言接续。导演只看共同见证的记录，提问、邀请和实际交办影响接话顺序，普通受话关系只保留归属。
- 两边沿用故事时间，设备时间只作消息记录。手机整条发表，禁用演出、场景写入、过场图和语音。回现场时核对上次见面的见证范围，缺席者不接收旧站位和持物。撤回恢复原快照。人物加入时沿用角色阶段及衣柜套装，单聊里临时记录的衣着和身体变化留在原窗口。
- 玩家写出「【场景：周六晚上八点十分 南河老街】」等[独立场记](../../apps/backend/src/domain/player-input.ts)时，新地点和故事时间在导演选人前生效。钟点也可写成 `20:10`。只写「【场景：三周后的周六下午】」时先更新时间，旧地点供回顾，已知陈设和持物仍保留。明确相隔多日重访同一地点时沿用固定陈设，清空旧站位和持物。同一天重复写「第三周周三」不再次截断行程。
- 现场名单决定公开记录的见证范围，动作描写不会替玩家改名单。分开行动后，同行、站位和亲眼见过的事按本幕经过判断。同一场所内保留各自最后交代的站位。个人发言只写本席的移动和持物，不能替另一位成员交接。本人提出的提议按可见原件核对同伴的直接答复，撤回后重新判断，答复本身不代表承诺或完成。
- [群聊口吻](../../apps/backend/src/application/conversation/roleplay/context/group-voice.ts)沿用当前角色、阶段和渠道的原卡投影。文风池中的口吻样例过滤私下称呼。情感驱动只辅助本人的取舍，不从性格词推导固定说法。开启防复读时只比较同一幕、同一渠道实际发出的起句，不把命中的原文写入另一人的提示或档案。手机和纯台词不提示动作。
- 接话时结合当前受话人、直接提问和同伴彼此的回应判断是否继续。玩家想旁听、换话题或逐个提问时给出相应提示。近况、心事、具体活动和物件由人物根据上下文回应。旁白只承接已发生的选择，约定和计划不能证明到场或完成。
- 现场末尾引导模型写完整场记标签，走位和拿放只更新本人的最终位置与手持状态。放下后的空手要显式写空字符串。残缺场记仍按原协议丢弃，不能靠另一席猜测或代写。
- [分段台词](../../apps/backend/src/application/conversation/room-address.ts)中间夹着明确的本人动作时，按句核对前后的点名与静默要求。场记中的地名不参与点名，动作中的读写按完整词判断。转述、朗读或说话人不明时不从这些引号里选人。群体邀请刚发出，导演准备交还且有合适人选时，可先让一位成员表态，是否接受由本人决定。已说过的邀请不会因按继续而反复派发。
- [互动与交接](../../apps/backend/src/application/conversation/room-actions.ts)按现行版本的连续发言核对同伴是否正在相互接话，玩家转向旁人时允许他们各自继续。物件交接、听清或看清另一侧的情况要按正文判断。提示只影响选人与演出，不自动转移持物、代为答应或改变见证名单。本人明确转向另一位成员提问时以实际受话人为准，重演先恢复原先的受话人。单独点名已获回复后，插话和预点名不会再次派发旧问题。
- [长线回看](../../apps/backend/src/application/conversation/room-recollections.ts)先核对当前听众的共同见证。发言和阶段复核读取最近 80 条，摘要按游标从旧到新每次最多取 60 条，失败保留进度。听众变化时只沿用最近共同记录里本人已封存、听众集合与现在完全一致的摘要和游标。阶段、衣着、站位都保持当前状态。找不到相符的进度或旧摘要缺少见证范围时，从当前共同原件重建。
- 追问旧事、切到约定当天或邀请回味时，导演和发言人可各自核对最多 4 条原话，带上时间顺序、渠道和说话人。一般问候和临行叮嘱不单独触发回看。两次同名星期到场之间，玩家在手机明确说已经是另一天时，停用旧的当日提醒。常规检索最近 512 条共同记录。明确回忆远处旧事时，按线索补查更早的原件、相邻问答与更正。连续追问可沿同一幕、同一渠道的玩家线索接续，从本轮问答之前取证。发言人的预算优先保留相关原件，只为未装入请求的原话补充引文。
- 按分句区分回忆、问候和当前请求。优先采用本条台词给出的主题，核对相关原件、接话和改口。不能根据某个动词单独认定关联。省略主题的更正只沿连续可见的同渠道对话关联，直回原件时还要核对修订。
- [随身物和行程](../../apps/backend/src/application/conversation/room-outing.ts)只在现场问起遗漏或权衡时间时核对公开经过。寄放记录不证明遗失，约定与期限只供人物判断。所有回看均取当前听众共同见证的现行已发表版本，不另存一份记忆，不扩大可接话范围、阶段证据或世界书触发范围。见[长群聊回归](../../apps/backend/tests/integration/room-recollections.test.ts)和[提议回归](../../apps/backend/tests/integration/room-proposals.test.ts)。
- 房间内禁止跨窗口查原话、网页阅读历史和管理底稿。主角色仍能在原房间派发和接回托管工程。参考获准的单聊消息时，只开放见证范围内的记忆、衣柜及世界书查询，避免旧授权随外部参数或任务笔记续用。
- [共同世界书](../../apps/backend/src/application/conversation/room-worldbook.ts)从成员书目按来源角色、书号与修订选定。只共享启用且已知的条目及地点信息。先处理个人副本冲突，再按发言人的渠道、阶段和条件激活。修订变化需要重新选择。冷却与延迟按最终交付的发言计次，同一棒工具续行不重复结算。见[房间回归](../../apps/backend/tests/integration/room-story.test.ts)和[世界书回归](../../apps/backend/tests/integration/room-worldbook.test.ts)。

### 宿主只提交一次

服务启动先取得安装锁，监听成功后独立模式才发布会话文件。停机在释放安装锁前撤回本实例的会话文件。HTTP 开始排空后拒绝新请求，返回 `503 BACKEND_SHUTTING_DOWN`，读取请求体后还要复查。保留已发出模型调用的租约释放路径。

1. 直聊、自主活动和房间共享 [TurnEngine](../../apps/backend/src/application/conversation/turn-engine.ts) 单段决策。保留来源窗口或房间发言及其修订号。返回的意图交给宿主依据现存事实裁定，执行器不得另建发布或调度循环。
2. 先持久化派工身份再外发。相同调用号、相同参数重放读取原回执，参数改变返回冲突。工具结果不明时先查原结果，不能通过新调用号重复产生副作用。
3. 按任务链管理停用资源的续用。等待工程的暂停仍属于原任务。失败、完成和取消都要收回派发能力，释放原生会话，保留已发生的消耗，避免迟到回执再次唤醒已结束任务。
4. 角色库事务记录业务事实，提交后再通知、停进程或调度。崩溃恢复应能从持久记录重算待办。房间原发言失效时不得把结果投到私聊。详见[存储与自主执行](./storage-memory-and-autonomy.md)。

### 交付必须能追溯到版本

工程宿主先撤销新调用权限，再保存首份已验证结果。角色库的 `engineering_pending_results` 暂存结果及冻结摘要，工程终态、父任务唤醒和待办清除在同一事务提交。失败后以原任务号重试本机结算，不能重派任务。重启先检查待办，确实没有结果时才归为未知。

扩展 KV 按写入版本确认异步落盘。同一批连续失败三次后保留待写状态，向显式刷新或关闭操作返回错误。再次刷新或后继写入可重试。扩展动作成功只代表修改已进入内存。

- 区分模型已回复、工程进程已结束、指定检查已通过、用户可见提交已成功。任何一项都不能代替下一项。
- 依据角色、原任务、扩展、冻结内容摘要和真实检查记录验收。只读审查轮不能作为发布稿。改稿后复核受影响的检查，同一失败稿换轮、换执行器或执行无关测试不能消除失败。保留从未运行测试的独立状态。
- 工程服务的终态通知可能重复或丢失。只在原派工身份和连接匹配时采信补查结果。无法查证的已派工操作保留 `interrupted_unknown`。禁止把私有令牌、会话标识、密钥或完整环境写入角色可见回执。
- 写入扩展后还要验证实际加载及可用状态。创作材料提交使用签审通过的正文或文件摘要，角色代办导入沿用预览和用户确认。升级组装器不得改变既有发行内容。

工程工具通过[租约读取接口](../../apps/backend/src/mcp/engineering-tool-lease.ts)只取得当前工具操作与撤销信号。模型代理独占租约表、令牌及撤销控制器。授权时核对任务和工程身份，读完请求体及真正派发前再检验原租约和任务。停止接收新操作后，已派发操作的真实回执仍归原任务。变更时复跑[共享工具](../../apps/backend/tests/integration/pi-shared-tools.test.ts)与[父任务终态](../../apps/backend/tests/integration/engineering-parent.test.ts)用例。

## 4. 设置、权限与回读

### 多个入口修改同一配置

- 列出用户可写、角色可代办和由服务计算的字段。用例校验最终对象，入口按权限解析更窄的输入。角色工具声明、凭据检查、只读或写入分类、系统 Skill 参考和实际执行权限必须一致。
- 对依据旧快照编辑的有序列表，在同一事务中比对读时版本、校验关联项、提交并推进版本。冲突时保留本地编辑，返回可核对的最新版本与影响范围。轮询只能刷新状态，不能自动给旧草稿换版本再提交。
- [工程设置](../../apps/backend/src/mcp/engineering-pool.ts)的 HTTP 写入带 `expectedRevision`。代办读 `engineering_get`，优先用 `engineering_save` 的 `memberPatch` 按 `resourceId` 与 `modelName` 修改单个成员。成员替换和局部修改都需要读时版本。仅调度方式的老调用兼容无版本写入。内部初始化接口不直接暴露给角色。
- 过期请求返回 `ENGINEERING_REVISION_CONFLICT`。移除会改变显式授权的成员时，用户需一并更新相应执行器授权。代办不得借移除成员、变更默认执行器、授权、程序位置或 Shell 权限扩大操作范围。测试同时覆盖旧页面、旧代办和版本相同的两个写者。
- 凭据只交给专用接入流程。回读按白名单返回，避免包含真实程序路径、服务凭据、内部令牌、工作流原图和原始环境。配置变更涉及停机时，沿用既有写入租约和在途调用结算规则。

### 工作流选择与验证

[工作流选择](../../apps/backend/src/scene/workflow-selection.ts)根据设置、当前草稿和用途选定实际输出分支。保存、探测、试画、正式出图复用该选择。路径只在服务内部使用，代办从[工作流目录](../../apps/backend/src/application/role/admin-image-settings.ts)取得受控编号、原图摘要和映射，绑定时重新核对。异步取得工作流后先检查角色配置是否变更，再合并指定槽位。

- 按用途绑定时，人物、背景、参考图各自指定输出和映射。切回旧单图需显式清除 `workflows`。禁止写入一个保存后不起作用的旧图。
- 未指定用途时核查主用途及全部绑定图，指定用途时明确其余未查项。返回服务连通性、每项用途、输出节点、有效分支摘要、缺失节点和未验证输入。摘要使用固定占位输入，便于比对配置，不表示生成的图像字节。
- 未绑定、未检查、校验失败与已验证要分别处理。参考图待上传时无法静态验证的输入可用试画核实。试画不写回正式设置，不产生正式演出。真实出图和取消另行留证。

## 5. 模型协议和工程执行器

### 接入新模型

1. 确定服务商、实际协议、鉴权、能力和费用单位。调度和记账以本次选定的资源及最终路由为准，不靠模型名称猜测供应商。沿用现有连接维护和原任务续用规则。
2. 将原始帧交给[统一的用量解析](../../apps/backend/src/model/stream-usage.ts)和[终态判断](../../apps/backend/src/model/stream-terminal.ts)。每次请求独享状态。累计计数按字段更新，不累加重复帧，不把未上报的用量补成实际消耗。只有明确支持费用字段的厂商才能记实际费用，估算单列。
3. 对话输出与工程代理使用相同的协议样本，比较计数和终态。工程代理旁读，不重写原始流。测试分字节传输、跨帧工具参数、缺失终帧、错误之后的伪计数、缓存、推理、费用以及取消。账本按真实调用只写一次。
4. 核对上下文限制、降级、超时和流中断后的用户反馈。线上联调分开记录模型、路由、版本、权限及实际消耗，不将测试账单样例当作真实扣费。

### 增加第四种工程产品

1. 在 [adapters](../../apps/pi-mcp/src/adapters/) 增加产品目录，提供 `manifest.json` 和 `index.mjs` 的 `run`。目录名与 `id` 一致，声明驱动、产品名、支持协议、会话续用能力和实际安装方式。已有协议和权限范围内无需修改对话、任务、验收或发布代码。
2. [注册器](../../apps/pi-mcp/src/registry.mjs)是运行时校验的唯一实现。开发态宿主引用固定仓库模块，构建把相同文件带入宿主产物。安装发现只读元数据，避免从工作区或外部配置加载实现。新增强制随包交付的产品时同步声明构建必需项和打包检查。
3. 正常运行逐项报告不可用原因，指定产品失效时保留用户选择。构建及打包校验内置文件完整。产品 SDK 延迟到本产品驱动内加载，CLI 使用宿主提供的受控工具桥。驱动禁止自行获取用户个人凭据或绕开指定模型租约。
4. 开发与修订共用[草稿工具](../../apps/pi-mcp/src/workspace/tools.mjs)，只读审查只开放读取。编辑要求能在原文唯一定位、不重叠。回执只报告工作区内相对路径。禁止为了新驱动再造文件边界、测试命令、计费、取消和交付流程。
5. 最小验收包括清单缺失或损坏、SDK 不可用时健康 CLI 仍能执行、模型不兼容、授权变化、原生会话条件、只读复核、跨产品继续、重复回执、取消与超时，以及脱离源码树加载。外部程序真实启动与本地样例要分别标识。

## 6. 执行、存储与迁移

### 只提供这次执行需要的操作

[执行接口](../../apps/backend/src/application/conversation/turn-engine.ts)声明一次决策需要什么。[会话宿主](../../apps/backend/src/application/conversation/turn-host.ts)持有实际存储与事务。[工程工具宿主](../../apps/backend/src/application/conversation/engineering-tool-host.ts)复用同一套工具派发、回执与计量规则。新的执行器需要新操作时，先写行为测试，再给相应接口补一项能力。禁止向执行器透传整个角色库、数据库连接、关闭方法或服务容器。

| 需要的能力 | 维护位置 | 回归重点 |
| --- | --- | --- |
| 模型调用登记、归属、结束和消耗 | [ModelCallStore](../../apps/backend/src/storage/conversation/model-call-store.ts) | 原始响应、实际资源、用量、回滚、部分失败 |
| 内部工具开始、回执、未知补记 | [ToolReceiptStore](../../apps/backend/src/storage/conversation/tool-receipt-store.ts) | 重复结果不重复计费。通过宿主追加事件，房间不写直聊窗口外键 |
| 外部工具调用和结算 | [工具分发](../../apps/backend/src/application/conversation/tool-dispatcher.ts) | 登记后取消、晚到成功、参数冲突、已派发结果不明 |
| 重启恢复和任务归属 | [ExecutionRecoveryStore](../../apps/backend/src/storage/conversation/execution-recovery-store.ts) | 已提交未调度、已领取未回复、连续重启两次和跨房间失效 |
| 消息分段及中断现场读取 | [MessageSegmentReader](../../apps/backend/src/storage/conversation/message-segment-reader.ts) | 原消息归属、窗口隔离、被打断的回复与分段同时回滚 |
| 计划验收 | [任务计划](../../apps/backend/src/storage/conversation/task-plans.ts) | 多次尝试只认最新一次，内部以原执行和回执键核对，外部核对实际结果及补录依据，正文绑定最终签审稿 |

- `ConversationStore` 继续提供兼容入口。只读查询回到对应读取模块，事务协调留在能覆盖全部写入的位置。不要在子模块中绕开原调用者的事件策略或另开事务连接。
- 集合读取先取最新尝试键，再按回执种类批量查询。不得逐步加载全部历史正文。查询优化要测 1、8、16 步、混合回执、同键重试与历史回放，同时检查 `EXPLAIN QUERY PLAN`，避免把循环转成相关全表扫描。执行间不缓存验收结论。
- 保留每角色业务库与 `execution.sqlite` 的职责。变更表、索引或约束时同步更新[业务库版本](../../apps/backend/src/storage/core/schema-business-base.ts)、[升级路径](../../apps/backend/src/storage/core/schema-business-migrations-v2.ts)和[结构校验](../../apps/backend/src/storage/core/schema-business-verify.ts)。版本发布后增加下一版迁移，禁止重写已有版本。检查新建、真实旧结构、重复启动、回滚和迁移包。跨库修改沿用既有提交决定或恢复记录。

### 依赖检查的范围

[架构测试](../../apps/backend/tests/unit/architecture-boundaries.test.ts)同时读取后端和工程子包。解析直接导入、类型表达式、再导出、可静态识别的动态导入与 `require`。运行时图和合并类型后的图都不允许循环、自引用或缺失的本地实现。领域、基础设施、存储、执行器和产品 SDK 分别检查依赖方向。

只改成 `import type` 仍会在合并图中留下依赖。定位失败时，先在报出的文件组里找出用例与共享定义的相互引用，移动定义或给调用方声明所需操作。

`model/`、`mcp/`、`scene/`、`tts/`、`skills/` 不能加载应用层实现。仅保留工程 MCP 和官方 Skill 尚需的纯类型文件对，新增引用、改成值导入或迁出后忘记删登记都会失败。优先将所需的操作定义在使用方。动态选择的适配器和进程通信仍需真实加载或离线协议测试。

## 7. 提交与验收清单

| 时机 | 应验证的内容 |
| --- | --- |
| 开发前 | 指明对应 DL 条款和使用者操作。保存一个在旧实现上能失败的样例，记录原行为和目标行为 |
| 接口或权限改变 | 同步 HTTP、CLI、主角色工具、系统 Skill、桌面实际调用方及旧数据兼容。核对未授权、版本冲突、空值、默认值和脱敏回读 |
| 任务或存储改变 | 核对直聊、自主和房间。保留已派发与未派发两种时序，重复通知、乱序、丢通知、重启、失败后修复各有证据 |
| 提交前 | 在 Node 24 下按本轮目标选择覆盖所需范围的回归。使用临时库和离线样例。修改后复跑受影响项，验收期间冻结输入，不在同一产物目录并行构建 |
| 交付时 | 区分开发自验、独立复验与真实上游。记录版本、用例、数量、失败原因与未覆盖项。当前待办写入状态看板，实施证据追加到对应归档，长期约束只在现行规范维护 |

按[测试与验收规范](./testing.md)选择验证范围。后端改动先用 `node scripts/verify.mjs fast --plan` 核对直接引用、业务入口和架构检查。跨进程及运行时调用依赖[业务映射](../../scripts/verify-backend.mjs)，新增入口时同步补[调度回归](../../scripts/verify.test.mjs)。

- 只验后端时用 Node 24 运行 `npm --prefix apps/backend run accept:offline`，另补仓库文档与卫生检查。全仓交付用 `node scripts/verify.mjs gate`，已包含后端验收。
- 验收脚本自身可用 `node scripts/verify.mjs fast -- acceptance.test.mjs` 测试。集成测试可复用[HTTP 夹具](../../apps/backend/tests/fixtures/fixture-http.ts)，停止、恢复、故障注入和关闭顺序由具体用例控制。

涉及产品发现或分发时另验后端编译产物、Windows 暂存目录及脱仓启动。真实服务联调单独约定账号、调用范围和消耗，禁止把测试凭据和运行日志放入源码。
