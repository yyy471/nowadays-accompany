# 主角色如何通过对话办理 Nowadays 事务

**三个阶段均已接入。** [官方 Skill](../../../apps/backend/assets/skills/nowadays/SKILL.md) 已补齐原先未说明的 9 个管理工具，按用户目标分章。现行用法见手册和[运行规范](../../specs/role-config-and-activity.md)。前四节保留以 `7db6e78` 为基准的早期评估，第五节记录电脑助手首版。手册漂移自动检查留待后续。

| 桌面主角色直聊 | 可以查询 | 需经本次预览确认 |
| --- | --- | --- |
| [用量与诊断](../../../apps/backend/assets/skills/nowadays/references/records.md) | 用量、动态、记忆整理与手机连接概况 | 配对、扩权仍由用户处理 |
| [群聊](../../../apps/backend/assets/skills/nowadays/references/rooms-stories.md) | 群与成员状态、可选共享书 | 建群、改名、点名、设置或解除共享书 |
| [互动故事](../../../apps/backend/assets/skills/nowadays/references/rooms-stories.md) | 书架、进度、共创状态与试画条件 | 保存最多 500 字的构想、续写一轮、试画封面 |
| [媒体](../../../apps/backend/assets/skills/nowadays/references/media.md) | 素材目录和指定过场图任务 | 按已保存的配置试听或试画，附件随原对话交付 |
| [文件](../../../apps/backend/assets/skills/nowadays/references/workspace.md) | 主角色自己的可见 Markdown 笔记、指定角色所选模块的包内清单 | 正式写盘仍在桌面导出页办理 |

新增写入、共享与生成操作采用[确认办理](../../../apps/backend/assets/skills/nowadays/references/operations.md)。10 分钟内用户须在原窗口紧接着用纯文字回复预览中的“确认办理 XXXXXXXX”。宿主校验本机来源、展示内容、目标状态和版本。拒绝、过期、变更、重启或重复提交均不能凭原码派发。材料导入继续使用“确认导入”。这些操作不提供电脑接管或工作空间外的目录访问。

**建议保留一个官方 `nowadays` 入口。** 用户在主角色对话里说目标，主角色负责查清现状、调用已有功能、核实结果和继续未完成的工作。用户仍能直接使用各个页面。遇到只能由用户操作的环节，主角色先办完可以办的部分，说明还差哪一项、在哪里完成，用户回来后接着核对。

例如“让小夏用现有模型 B 聊天，记忆模型别动，配好就启动”。主角色先确定小夏的编号和原活动状态，检查 B 与当前绑定，只修改对话模型，读回两种绑定，按委托启动并核实状态。没有执行真实试聊时，只报告已绑定、已启动。用户只问“换成 B 有什么影响”时，查影响即可。

**建议先做三件事。** 第一批更新入口、补齐已有工具用法和权限说明，同步修复带参考图的世界书编辑。第二批接入用量、动态、群聊和互动故事等缺失的业务操作。电脑管理单独开发，先验收授权与撤销，再开放第一项本机动作。

## 一、先分清谁能办、在哪办

| 当前环境 | 已有边界 | 手册应怎样引导 |
| --- | --- | --- |
| 桌面主角色直聊 | 权限认持久化主角色席位。可用工具随服务、绑定、任务和对话环境变化 | 作为办理入口。先看当轮工具及参数，按用户目标办事。桌面内的短信渠道与 Android 设备入口要分开判断 |
| 普通角色、外部导出包 | 绑定官方包的普通角色可在合适的对话中用 `material` 制作材料。导出包可离线组装文件 | 可以创作、交付和解释用法。管理动作交给主角色或用户本人 |
| 群聊、角色互聊 | 群聊不挂载平台管理工具和材料工具，部分桌面房间仍可使用托管工程。角色互聊只交付该轮允许的能力 | 管理请求转回主角色直聊。群内不展示私聊、底稿或其他角色的私密记录 |
| Android 短信、手机群聊、GPT Live | 手机回复受授权范围约束，当前没有通用工具派发能力 | 说明桌面办理入口。手机连接、通话或一句“同意”均不产生电脑授权 |
| 自主活动和任务续行 | 部分工具仍可能可用。`app_material` 明确拒绝自主办理 | 只延续原委托。定时唤醒、自动分享和历史记录都不能产生新授权 |

[席位判断](../../../apps/backend/src/domain/admin-seat.ts) · [按环境装配工具](../../../apps/backend/src/application/conversation/agent-tools.ts) · [手机回复](../../../apps/backend/src/application/conversation/mobile-reply.ts) · [手机群聊](../../../apps/backend/src/application/conversation/room-handlers.ts) · [通话](../../../apps/backend/src/application/mobile/mobile-live-context.ts)

首次登记会绑定官方包，升级保留用户的停用或解绑选择。管理工具按席位装配，`material` 和 `app_material` 还依赖官方来源等条件。缺包时说明缺失部分，不自动重绑，不把同名第三方包当成官方来源。授权规则必须由宿主执行，即使模型没读 Skill 也要生效。见[官方包登记](../../../apps/backend/src/skills/official-skill.ts)和[主角色提示](../../../apps/backend/src/application/conversation/roleplay/context/identity.ts)。

### 在主角色直聊里如何决定下一步

- 用户明确委托且范围清楚时，查清目标后办理普通角色的配置和启停。主角色可改自己的自主额度、已有语音开关、过场图设置和世界书。不要把改语音开关扩大成更换音源。
- 查询本机配置、真实探测、保存设置、发送数据分别判断。查型号可能访问服务，测试模型可能计费，探测本地 stdio MCP 会启动程序。仅询问用法时不做这些操作。遇到删除、整表覆盖或扩大分发范围，先说明影响，取得针对该范围的明确委托。
- 主角色自己的核心设定、预设、绑定、启停和正在使用的服务连接交给用户。当前没有通用的对话删角工具。遇到 `SELF_MODIFICATION_VIA_SETTINGS_ONLY` 或 `CREDENTIALS_VIA_SETTINGS_ONLY`，说明已完成项、准确入口和剩余字段，不索取密钥。需要用户操作时保留原任务，返回后重新查状态。

## 二、现有文件逐项处理

| 文件 | 更新、删除或移出 | 应保留或补充 |
| --- | --- | --- |
| [SKILL.md](../../../apps/backend/assets/skills/nowadays/SKILL.md) | 将“创作与设置”改成“对话办理与创作”。移出首页的逐张写卡细则，删去“委托办理就直接检查、测试、保存、绑定”的笼统指令 | 首页只讲意图区分、执行边界、按需查阅和结果核实。普通陪伴继续按人设回应，创作仍要走原有审稿流程 |
| [connections.md](../../../apps/backend/assets/skills/nowadays/references/connections.md) | 删除“设置 → MCP”“角色配置 → 扩展”和默认写常逛笔记的要求。不要从脱敏回执重建完整连接配置 | 全局为「设置 → 工具与技能 → MCP / 技能」，单角色为「角色配置 → MCP / Skill」。角色浏览器在前者检查程序，后者添加或登录。全局登记、绑定、实际工具发现、真实调用分别核对 |
| [settings.md](../../../apps/backend/assets/skills/nowadays/references/settings.md) | 角色配置拆出 MCP、Skill 和配置检查。把工程与扩展移到单独章节。删去可以从工程设置查到所有作业和租约的暗示 | 补充角色启停、消息与任务、日记、单项绑定、预设思考等级和唤醒。区分对话模型、独立记忆模型和全局记忆搜索。普通角色 `preset_save` 排除了 `writing`，文风选择留给界面 |
| [apply.md](../../../apps/backend/assets/skills/nowadays/references/apply.md) | 将“设置 → 角色状态”更新为「设置 → 角色管理 → 导入角色」。区分离线文件导入、已发行作品应用、已有草稿和包含历史的角色迁移 | 保留原窗口预览、用户下一轮确认、冲突处理、过期重验和 `status` 查询。普通角色部分写入会临时停机并恢复，不能一律手动停机。全局连接维护另核对 `resumeRoles`，默认不自动恢复 |
| [formats.md](../../../apps/backend/assets/skills/nowadays/references/formats.md) | 删除“设置 → Skill → 官方手册与导出 → 已发行作品” | 作品从「设置 → 角色管理 → 已发行作品」或交付消息「查看整套作品」取回。技能包从「设置 → 工具与技能 → 技能 → 官方技能手册」导出。随包制作支持卡和书，不能据此承诺整套历史迁移 |
| [worldbook.md](../../../apps/backend/assets/skills/nowadays/references/worldbook.md) | 修正“无地点就用 v1”。条目含 `place` 或 `visuals` 任一字段就要用 v2。明确单次命中样例的验证范围 | 补 `channels`、`activation`、匹配与排除、延迟、持续、冷却、递归、视觉版本和权限。发行检查默认按现场首轮，手机和跨轮规则另测。区分作者私密内容、已知设定和角色亲历 |
| [media.md](../../../apps/backend/assets/skills/nowadays/references/media.md) | 将 ComfyUI 专用流程与兼容 OpenAI 的云端生图区分。全局入口为「设置 → 模型服务」，角色入口为「角色配置 → 模型 → 语音 / 生图」 | 补角色画风、参考图与当前版本、仅查看 / 允许本机 / 允许本机和云端、实际试画或试听的入口。区分保存、探测、生成及交付。用户选择了图片不代表同意发给云服务 |
| [character/routing.md](../../../apps/backend/assets/skills/nowadays/references/character/routing.md) | 去掉“现场带全套示例”的无条件承诺。选用独立文风时可能只提取人物反应线索 | 保留七类创作、精修与试演、书店样例和离线脚本。关系发展型的作者原稿与保留说明原样保留，不改校验摘要 |

入口依据见[设置导航](../../../apps/desktop/renderer/src/components/config/settings-shared.tsx)、[角色管理](../../../apps/desktop/renderer/src/components/config/RoleStatusSection.tsx)、[官方手册入口](../../../apps/desktop/renderer/src/components/config/ServiceParts.tsx)和[浏览器设置](../../../apps/desktop/renderer/src/components/config/BrowserSettings.tsx)。格式与权限依据见[独立书解析](../../../apps/backend/src/domain/portable-worldbook.ts)、[世界书触发](../../../apps/backend/src/domain/worldbook.ts)、[视觉授权](../../../apps/backend/src/domain/visual-library.ts)、[角色卡编译](../../../apps/backend/src/application/role/role-card-compiler.ts)和[官方包构建](../../../apps/backend/scripts/build-skill.mjs)。

## 三、补上已有能力的办理方法

按[管理工具](../../../apps/backend/src/application/role/admin-tools.ts)、[对话工具](../../../apps/backend/src/application/conversation/agent-tools.ts)和[材料工具](../../../apps/backend/src/application/conversation/material-tool.ts)统计，基础管理工具 27 个，扩展宿主可加 7 个，另有角色互聊和材料应用，共 36 个不同的 `app_*` 名称。包内 Markdown 提到 27 个。下面是遗漏的 9 个，按用户目的归类。这个数字仅衡量名称覆盖，不能代表每轮权限或功能完成率。

| 用户意图 | 当前工具 | 应补的决策 |
| --- | --- | --- |
| “暂停小夏”“只改昵称” | `app_role_activity`、`app_role_update` | 只操作普通角色。停机要看到 `stopped`。纯文本设定不能用截断摘要回写，多阶段卡改正文走材料预览 |
| “把这套配置完整替换掉” | `app_role_bindings_set`、`app_role_worldbooks_set` | 整表替换前读完整列表与版本，展示将消失的项。改单项优先 `app_bindings_patch` 或 `app_worldbook_patch`，不要为删除一个绑定清空其他项 |
| “问问小夏对这件事怎么看” | `app_role_chat_start` | 确认收件人和可转述范围。按话题发起有界互聊，区分已发起和对方实际回复。建群、冒充用户发言、委托其他角色操作电脑都不在此范围 |
| “删掉不用的服务” | `app_resource_delete` | 先区分角色解绑、全局停用和删除。查占用、活跃任务和受影响角色，删除须明确目标和影响。只要求停用 MCP 或 Skill 时用 `app_resource_toggle`，不要删除 |
| “修复、重载或删除扩展” | `app_extension_upsert`、`app_extension_toggle`、`app_extension_delete` | 写完整版本会热加载。先读现版和分发范围，优先停用或重载。删除会清掉专属存储。工程草稿的审查、修订与发布仍按原流程分开 |

### 建议新增的按需章节

- **办理与恢复**。区分问用法、查现状、给方案和执行。先解析目标与范围，再查状态和修订，只做明确委托的变更。多步工作可用 `task_control` 的 `inspect`、`plan`、`pause`、`review`。记下已成功步骤、任务和待确认项。结果未知先查原回执与实际状态，有证据再用 `tool_reconcile`，不盲目重发。
- **对话、记忆与自主活动**。用 `history_lookup`、`memory_query` 查本人经历。`app_role_records_query` 按目标取消息、任务、记忆、日记、额度或唤醒。只读委托所需范围，跨角色引述保留来源和时间。区分自己的 `memory_write` 与替别人触发整理。说明一次唤醒、桌面提醒、主动分享的差异，`scheduled` 不代表 `delivered`。
- **文件与浏览器**。区分当前窗口附件、角色工作空间和用户电脑。用 `attachment_inspect`、`view_image` 查附件，`deliver_file` 交付已保存的工作空间文件。工作空间读写、浏览器和外部 MCP 按实际注册选择。浏览器探测可只返回工具清单，不能证明已启动或已登录。保留用户亲自登录和支付、账号安全限制。
- **工程与扩展**。移入现有工程流程，补充直接维护和工程草稿两条路径。核实就绪、执行器、任务归属、版本与验收结果。通过 `jobId` 查具体工程，不以接单代替完成。发布和扩大分发范围分别核对用户意图。
- **功能导航与电脑授权**。按下两节提供准确入口。未接通的能力只讲当前能做的部分，不能把计划中的工具写成可调用接口。

### 可直接采用的简介草案

> 用户希望在 Nowadays 里查状态、办事、排错、制作角色卡或世界书，或询问如何使用某项功能时读取。按当前身份和工具完成可办部分，核对结果。涉及用户电脑时先说明需要的范围和授权，未获授权不访问。普通陪伴和剧情对话无需读取。

同步调整主角色的常驻提示。当前提示已经有“系统委托请先读此包”，具体流程却主要提示制卡。建议常驻部分只保留来源、身份、权限与结果核实，提醒主角色在管理委托下读取对应章节。仅在制卡任务里强调逐卡审稿，保留关系发展型作者轮的完整原稿。桌面手册和导出包共用这份内容，每章应标明适用身份。

## 四、更新前的后端缺口与接入顺序

下表是建议的开发顺序。现有桌面接口可作为业务实现依据，主角色只能调用宿主明确交付的工具。新工具复用应用服务、身份检查、版本校验和回执，避免开放任意 HTTP、SQL 或通用脚本入口。

| 顺序与模块 | 今天能做什么 | 下一步开放给主角色的最小能力 |
| --- | --- | --- |
| 优先修复世界书编辑 | 无视觉资料的条目可局部编辑。含视觉参考的书存在下述失败 | 修复文本局部修改，保留图像、版本及授权，排除用文字补丁改授权的可能 |
| 先做查询与排障 | 可读角色任务与部分用量。全局用量、动态、记忆整理进度、资源调用异常分散在「设置 → 用量」「更多 → 动态」「关系」 | 分角色、时间和任务读取脱敏汇总、失败原因、是否可重试与对应页面。查费用无需读取聊天正文 |
| 对话、群聊与关系 | 可查指定窗口、发起角色互聊。「对话 → 群聊」另有建群、点名、历史与共享世界书 | 先查获准房间和参与者，再支持创建、改名、点名、选择共享书。跨房间读取、发送或更改受众需单独核对，保留房间知情范围 |
| 互动故事、文风与场记 | 「更多 → 扩展 → 互动故事」有独立作品、企划和生成任务。`storycraft` 由故事创作流程使用。角色预设的 `story` 模式只影响对话 | 先查书架、作品进度和失败任务，再做草稿、续写与试画。分别核对作品、版本、用户锁定原文、费用和提交意图，避免把故事当角色材料导入 |
| 外观、语音与绘影 | 能查改部分角色参数、探测服务和查看自身衣柜。素材管理、实际试听与试画有独立页面 | 补选定角色的素材目录、预览、试用与任务结果。上传、云端使用、覆盖和删除分别确认，结果要能定位到实际产物 |
| 文件、迁移与本机偏好 | 可交付已有材料，桌面另有工作空间笔记、迁移、主题与通知 | 先做工作空间内检索、指定文件导出预览和定位设置项。涉及对话、日记等历史的迁移明确勾选范围。工作空间外的目录按下一节单独授权 |
| 手机与用户专属设置 | 「设置 → 手机连接」管理设备、授权和通话。「我的资料」、主角色核心设定和绑定、凭据、全局媒体连接、工程执行器授权与 Shell 由用户控制 | 主角色可解释、定位、等待用户办理后核对公开状态。建议只加脱敏诊断。配对、扩权、凭据与高权限开关继续由用户本人操作 |

[应用接口](../../../apps/backend/src/http/routes.ts) · [群聊](../../../apps/backend/src/http/room-routes.ts) · [互动故事](../../../apps/backend/src/http/story-routes.ts) · [故事创作工具](../../../apps/backend/src/application/story/creative-partner.ts) · [外观](../../../apps/backend/src/http/appearance-routes.ts) · [文件与迁移](../../../apps/backend/src/http/role-transfer-workspace-routes.ts) · [手机](../../../apps/backend/src/http/mobile-routes.ts)

**世界书问题已修复。** 旧版把图片引用当成完整图像校验，导致有图时连文字也无法编辑。[文字补丁和整表保存](../../../apps/backend/src/application/role/admin-settings.ts)现省略图片字段，[存储层按原书与条目标识保留图片](../../../apps/backend/src/storage/role/worldbook-store.ts)。[回归用例](../../../apps/backend/tests/integration/admin-delegation.test.ts)覆盖同书与跨书保图、关联授权以及导出再导入的渠道和触发规则。导出副本的图片权限为仅展示。

## 五、电脑助手的简化授权

首版将[电脑助手](../../../apps/backend/assets/skills/nowadays/references/pc.md)做成内置 MCP `nowadays-pc`。用户在目标角色的 MCP 页开启。第一次提醒说明屏幕、键鼠、应用、文件及信息可能交给模型。首次执行 PowerShell 或 CMD 时由桌面原生窗口再确认开启命令行，也可以在设置页提前开启。开启后不再按任务、目录或指令弹窗。两项授权分别保存在本机，关闭电脑控制同时关闭命令行。初始状态均关闭。

[权限服务](../../../apps/backend/src/application/pc/pc-permissions.ts)校验角色和本机直聊，独占派发并响应桌面停止。普通角色与主角色都可以单独启用。群聊、手机、互聊、后台、自主轮和工程代理都拿不到该权限。用户可在操作间隙停止，已经产生的文件改动或外部效果无法自动回滚。

[内置服务](../../../apps/backend/src/mcp/pc/server.ts)通过进程内 MCP 连接调用，无需开放命令端口。工作目录仅是起点。文件工具保护应用数据和其他角色的默认目录，窗口交互仅允许受支持的前台应用。用户开启后的命令行以当前系统用户运行，可以操作工作目录外的资源。独立配置的第三方 MCP、旧本地命令服务和工程 Shell 有自己的权限边界，不随电脑助手开关改变。

## 六、验收和持续更新

- **普通对话**。“讲个故事”不触发管理操作。“调成故事式回复”只调整指定角色预设。“接着写书架上的作品”进入互动故事路径。
- **权限与恢复**。同名普通角色和同名外部 Skill 不能获得主角色席位。群聊和 Android 不暴露平台管理工具。自主唤醒和任务续行不扩大原授权。停用或解绑官方包后不强制恢复。
- **数据完整性**。单项换模型保留其他绑定和用户停止意图。并发版本冲突先重读。视觉世界书改字不丢图。导入超时先查状态。服务可达、任务已排队、制作完成、用户已收到分别验证。
- **电脑操作**。用临时工作区和模拟执行器验证默认关闭、拒绝命令仍可管理文件、授权复用、角色隔离、撤销、接管与停止。已有工程或工具开关不能代替本次授权。
- **防止再过时**。从真实注册表按环境生成测试用能力清单。每项动作标注负责章节、用户专属或不对话开放的原因，检查 `app_settings` 的子动作及参数变化。设置入口跟随桌面导航数据校验。正式构建继续检查原稿摘要、相对链接与单页 8,000 字符限制。用离线对话检查实际派发和最终状态，名称匹配只用于发现漏项。
