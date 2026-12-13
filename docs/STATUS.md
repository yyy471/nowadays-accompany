# 当前状态与待办（2026-12-13）

## 模型接入待复核

[模型与工作流接入（DL-259）](./archive/05-model-settings-and-dialogue/model-and-workflow-integration.md)已接入四阶段改造和角色工作流选择。当前为开发自验。本机 ComfyUI 只读检查可解析 5 份中的 4 份，含嵌套子图的一份需先导出 API JSON。待独立复核和真实服务联调，重点是厂商账号权限、实际费用、云端试听与试画、ComfyUI 实际出图和取消。

## 最近完成

[后端依赖治理（DL-261）](./archive/09-role-runtime-and-transfer/backend-architecture-review.md#10-依赖方向与类型循环治理dl-261)四批已复核，9 条反向值引用与 7 组含类型循环均已消除，完整离线门禁 21/21。后续按[后端开发规范](./specs/backend-development.md)维护依赖检查。

[后端第二轮四批改造（DL-260）](./archive/09-role-runtime-and-transfer/backend-architecture-review.md)已修复父任务结束后工程继续调用、失败稿换轮可发布两项 P0。主进程复核了终态补查、配置冲突、工作流用途、模型计量、执行器加载和计划查询。后端完整离线门禁通过。后续新增能力和调整边界请先看[后端开发规范](./specs/backend-development.md)。

[外部工程 Agent 统一接入（DL-258）](./archive/09-role-runtime-and-transfer/external-engineering-agents.md)已接入 Pi、Codex CLI 与 Claude Code CLI。主进程复核了同一 DeepSeek 官方型号的三种协议、六轮编写与审查、失败保护、Windows 脱仓和后台进度。长上下文压缩、真实模型编程质量对比和安装包分发环境另验。

[任务编排](./archive/09-role-runtime-and-transfer/agent-task-orchestration.md)与[后端架构](./archive/09-role-runtime-and-transfer/backend-architecture-review.md)（DL-256、DL-257）已接入直聊、自主活动、群聊与工程回执。可按需分步核验、独立试用并交付签审原文。正式制卡保留专用审稿。主进程复核了导入恢复、配置维护、模型终态和对话计算。Pi Core 只做隔离对照，角色决策沿用自研循环。

桌面设计系统前四阶段（DL-249）已接入增量检查、共享选值和候选输入、可运行布局样例与基础动效。主进程独立复核 50 项定向单测、8 个 Electron 专项及样例三种尺寸的昼夜表现。第五阶段从首页开始逐页优化。[现行规范](./specs/frontend-design-system.md) · [专项记录](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md)

世界书编辑页已合并为一个导入入口。预览后默认直接新增到角色书库；也可先加入编辑草稿。主进程离线复核了未保存改名与导入一起保存或放弃、同名书替换、规则停用提示与角色隔离。[操作手册](./handbook/role-import-export.md#选择导入目标和材料) · [验收记录](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#91-世界书编辑页统一导入)

DL-244 已接入按用途导入材料。阶段页可从整卡或阶段目录选取阶段追加；世界书和预设可从同一散件目录分别挑选，外观页可读取标准包、独立服饰和立绘素材目录。主进程离线复核了温言 5 个阶段与补入第六阶段，并用真实 Electron 核对局部导入和原整卡流程。[操作手册](./handbook/role-import-export.md#选择导入目标和材料) · [专项验收](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#9-dl-244-按用途导入)

角色卡与角色包共用阶段预览，可按阶段查看设定、对白、流转条件与开场白。[操作手册](./handbook/role-import-export.md#选择导入目标和材料)

DL-243 已接入统一导出及多入口导入。新建角色、角色状态、世界书和预设窗口可读取同一材料包。主进程通过真实 HTTP 复核八个模块导入后再导出、并发冲突与失败回滚，通过 Electron 核对各入口、取消及单文件预设入库。[操作手册](./handbook/role-import-export.md) · [专项验收](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#8-dl-243-多入口导入专项)

现场对话已接入世界书地点背景（DL-242）。主进程用本地 HTTP 验证提及、抵达、多次换场及专属图回读，Electron 验证图片与句段首帧同步、手机和回看冻结、切窗及坏图回退。冻结源码后端离线验收 21/21，测试 1,077/1,077；本次按用户选择仅做离线复核。[实施与验收](./archive/05-model-settings-and-dialogue/worldbook-location-backgrounds.md#五2026-12-09-实施与离线复核)

只读查证已合并到角色现有的记忆与历史查询。主进程离线复核了原话、后续更正及当前已知世界书在一次回执内的归属，也核对了千叶诗织与温言 9 个阶段、45 条现场示例的完整内容和顺序。[只读查证合并](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并)

阶段补判（DL-236）与主动查证、按本次约定行动（DL-241）已通过主进程独立验收。两张原卡用配置的 Vertex Gemini 3.8 Flash 重做两次阶段情景，共 22 轮，另测了跨检索查证、按约行动、回执丢失后查证和重生成防重。桌面核对了短信与现场互认来源、立绘逐句切换和点读台词。文风记录包含 37 篇正式回复盲读、4 篇同事实回执措辞对照及冻结版本 12 篇复测。[阶段验收](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#127-阶段切换的实现与独立验收2026-12-09) · [文风实测](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#129-正式回复的文风盲读与耗时2026-12-09)

## 当前待办

官方系统 Skill（DL-250～255）已接入主角色与设置页。七类卡已接入逐卡退修、整卡复核与试演，关系型加入升阶正反例抽测。已离线自验跨段续行和交付。待用真实模型复测正式主角色流程，关注关系型职业带入、动作复读和秘密型提前泄露。外部接入、安装包移机与应用端独立复核待验。[使用手册](../apps/backend/assets/skills/nowadays/SKILL.md) · [设计、实施与实测](./archive/09-role-runtime-and-transfer/nowadays-system-skill-design.md)

DL-256 的真实模型对照与人工盲评待单独留证，离线复核范围见[任务记录](./archive/09-role-runtime-and-transfer/agent-task-orchestration.md#9-实施接口与验证)。

### 可离线复核或核查记录

| 专项 | 下一步与验收边界 |
| --- | --- |
| 导入与条件字段（DL-209、DL-243～244、DL-249） | 角色、世界书、预设、外观与 Skill 各用一个入口支持文件、目录和拖放。P0～P3 已统一分层识别和材料预览，旧衣柜可停止并按套恢复。隔离 Electron 实测中断后续入，合计 19 套、231 张差分。待独立复核批次恢复、系统选址、长报错及代理切换。[专项记录](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#92-导入入口与条件字段) |
| 第五阶段其余页面（DL-249） | 已按[原复核清单](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#十二个区域的体验复核)调整 12 个区域，重排角色配置、历史与动态。角色左页统一为透明底胸像，右页衣柜分开服饰资料、主页图和差分。对话首屏原位显示，消息短暂淡入，历史面板保持正文宽度。设置固定分区，工程并排显示调度与执行器。昼夜切换支持中途反向，Windows 导入按屏幕工作区和缩放居中。待独立复核。[对话、工程与设置](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#对话过渡与设置工作区) · [服饰专项](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#角色配置与服饰编辑) · [改版与复验](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#十二个区域的改版与复验) |
| 第五阶段启动与选角（DL-147、DL-219、DL-249） | 启动首帧显示书徽，选角用同一张立绘连续取景。三角色离线样例从服务就绪到入口显现的中位耗时由 1118ms 降至 458ms。实施方已自验昼夜、窄窗和快速换人，待独立复核。[专项记录](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#五第五阶段启动与选角) |
| 第五阶段首页（DL-220、DL-249） | 已优化引导开合、对话入口、角色名和立绘异常、选角返回与动效。实施方离线自验 34 项单测、4 个 Electron 专项及 5 档窗口昼夜布局，用户已完成人工复核。待独立技术复核。[首页记录](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#四第五阶段首页) |
| 表情与语气、立绘微动作 | 已接入单人和群聊现场。五种动作、减少动效、服饰保存、旧台词合成和预置升级已通过实施方离线专项。完整门禁复跑 11/11，后端 1,107/1,107，Electron 35/35。待独立复核与真实音色试听。[演出记录](./archive/03-appearance-and-performance/avg-dual-layout-development-plan.md#九表情语气与立绘微动作) |
| 群聊房间与多人 AVG | 导演、演员和窄窗舞台已接通受话人及接续原话。实施方完整离线门禁 11/11、后端 21/21（1,103 个测试）、Electron 35/35，待独立复核。[房间基础验收](./archive/05-model-settings-and-dialogue/group-chat-director-development-plan.md#六实施与离线验收) · [受话人与接话](./archive/05-model-settings-and-dialogue/group-chat-director-development-plan.md#七受话人与接续原话) |
| AVG 剧场画面 | 单人和群聊已共用昼夜对白框与原位回复栏。群聊补齐点名反馈，整理房间清单、创建、书页与弹窗。实施方已实拍宽窄窗并自验，待独立复核。[剧场布局与原位回复](./archive/03-appearance-and-performance/avg-dual-layout-development-plan.md#十剧场布局与原位回复) |
| 世界书与预设标签 | DL-245 已接入角色配置并通过实施方 Electron 自验。预设详情在右页居中，世界书和预设均直接选择目录并自动读取，原生选择期间页头按钮保持稳定。待独立复核三级路径、目录导入、草稿与同步，以及世界书的宽窄布局。[实施与自验](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#10-dl-245-世界书与对话预设标签) |
| 桌面附件 | 第一阶段附件链路已有真实模型样本，补桌面附件操作 E2E。[工作包第一阶段](./archive/05-model-settings-and-dialogue/conversation-attachments-and-phone.md) |
| 手机渠道 | 对照第二阶段逐项核查短信、通知与照片；三阶段卡已验过双渠道记忆来源。[工作包](./archive/05-model-settings-and-dialogue/conversation-attachments-and-phone.md) |
| 对话诊断与补答 | DL-234 分阶段诊断和单次补答待独立复核。[诊断](./archive/05-model-settings-and-dialogue/vertex-scene-failure-investigation.md) |
| 出站代理 | 独立复核三档代理、绕过名单及 30 秒连接上限。[出站网络规范](./specs/outbound-network.md) |
| 角色、对话与关系页 | 依次核对选装前立绘、角色配置预览、故事对白、关系经历来源与过场图展开的独立复验记录。[DL-211](./digital-life-direction-decisions.md#dl-211-角色配置标签切换时随机预览主页立绘)～[DL-215](./digital-life-direction-decisions.md#dl-215-过场图可展开为大画面) |
| 历史页 | 独立复核日期定位、当天完整对话与搜索命中回到原句。[DL-218](./digital-life-direction-decisions.md#dl-218-历史时间轴配当天完整对话流与搜索命中清单) |
| 主页与主题 | 核对返回选角、折角信笺、动效设置及昼夜风扫的独立复验。[DL-219](./digital-life-direction-decisions.md#dl-219-主页面无框扉页改版与返回选角页过渡)～[DL-221](./digital-life-direction-decisions.md#dl-221-明暗主题斜向风扫与首页天气细节) |
| 世界书 | 独立验证单本取消条目数上限、JSON 导入导出以及仍生效的角色与单轮注入边界。[DL-227](./digital-life-direction-decisions.md#dl-227-角色级独立世界书-json-导入不限条数与清单弹窗交互补充修订-dl-182) |
| 动态投影 | 核对结构化行动投影的独立复验。[DL-231](./digital-life-direction-decisions.md#dl-231-动态结构化行为投影与全行动覆盖补充-dl-208dl-224dl-225) |
| 工作流与性能 | 独立复核删除超时清理、设置页冲突处理及首次配置与对话恢复。原 411 专项的 16 项已通过实施方离线门禁，独立复核需另行留证。[定向复核](./archive/07-documentation/post-remediation-targeted-review.md) · [删除与维护](./archive/06-workflow-simplification/remaining-deletion-maintenance.md) |
| 服饰与过场图 | 对照 DL-206、228～230 核查各项独立复验范围。[服饰锚点](./archive/04-role-settings-and-media/role-image-anchor-adaptation.md) |

### 需真实服务、用户数据或指定机器

| 专项 | 下一步与验收边界 |
| --- | --- |
| Windows 交付 | 已通过 Windows 离线脱仓独立复验；在无 Node 的干净 Windows 上实测便携 EXE 首启、核对 <2 秒目标及数据目录迁移策略。夏澄三个开发包已独立复核，交付依赖本项。[脱仓独立复验](./archive/07-documentation/project-audit-and-remediation-backlog.md#deliv-01-实施与离线验证2026-11-27) |
| RP 调用质量 | 后续功能优化齐备后，用两张原卡和已配置的 Vertex Gemini 3.8 Flash 统一对照首句等待、事实准确性和角色表现。[只读查证合并](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并) |
| 记忆与日记 | DL-223～225 的长期记忆、反思和日记需按专项核对真实模型范围。低推理档在世界书缺资料时仍有编造；继续比较跨角色成长、重复动作与时间错位。[长期对话样本](./archive/09-role-runtime-and-transfer/long-dialogue-quality.md) |
| 语音 | 补真实多语种长句及多模态串联。[语音接入规范](./specs/tts-and-image-services.md) |
| 场景账本 | 用真实模型复验账本格式反馈和下一轮纠正，记录回复与快照。[账本实施与复核记录](./archive/05-model-settings-and-dialogue/scene-ledger-and-dialogue-stability.md) |
| 过场图实测 | 复验服饰和第一人称机位、视觉锚点提炼、长等待取消及并发／大小边界。[服饰锚点](./archive/04-role-settings-and-media/role-image-anchor-adaptation.md) |
| 动态页性能 | 在实际用户库记录刷新耗时。[已有离线复验](./archive/02-desktop-ui-and-relations/feed-v2-migration.md) |
| 扩展长任务 | 使用真实模型联调扩展长任务。[定向复核](./archive/07-documentation/post-remediation-targeted-review.md) |

### 桌面完成后推进

| 专项 | 下一步与验收边界 |
| --- | --- |
| 后续能力 | 桌面完成后推进远程 Streamable HTTP MCP（DL-115）和角色本体修订（DL-148）。 |

## 验收基线与命令

三阶段对话方案已通过独立验收。上下文周期按 DL-223，缓存与工具布局按 DL-239。Vertex 实测范围包括预设、世界书、阶段推进、立绘及双渠道记忆来源。真实云端缓存命中仍需单独留证。[验收范围](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#11-rp-组合与桌面独立验收)

只读查证合并后的冻结源码通过后端离线验收 21/21 项、测试 1,071/1,071。全仓门禁并行与串行各跑一次，均为 10/11，Electron 均为 29/33，失败用例见[本次记录](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并)。上次全绿为合并前的[第 12 节基线](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1210-最终版本复测与门禁2026-12-09)。运行命令见[仓库协作指南](../AGENTS.md)。

## 历史交接

[归档目录](./archive/README.md)按主题查找证据。接续较早专项时，可在[整理前交接快照](./archive/07-documentation/status-before-document-cleanup.md)查当时的待复核项，再核对专项后续记录。
