# 当前状态与待办（2026-12-16）

## 待复核与真机联调焦点

- **直聊事实与目标分离**　以 `f8ce3ef` 为基线，显式试验中让一次提取分别返回现场变化和目标事件，按原话核验归属和进展。本轮三批共 93 轮实测，九组复验中新增目标事件由 0 增至 14 条，均来自用户。50 条固定输入的正例从 1/25 提升到 21/25，负例 25/25 未误记。常规回归 14/14，补修后原文重放 25/25 一致，另一组独立检查 30/31，能力询问是否属于提议仍有分歧。角色主动目标和正文提升尚未证实，后台异步提交待推进。见[事实与目标分离](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-16-事实与目标分离)。

- **直聊演绎与现场提取试验**　前两步已有显式联调入口，桌面默认仍走内联。Gemini 3.8 Flash 演绎、DeepSeek Flash 提取，交付组 25 轮完成，23 轮现场有 18 次得到可用候选，手机不转发。三组匿名换序评阅交付批次为原版 4 票、同模型分工 4 票、DeepSeek 辅助 8 票，8 个剧本有 5 个换序后分歧。主请求变短，目标漏记、当轮越权和跨日推断仍需解决。交接冲突已用固定原文和候选重放验证。累计 175 轮真实对话，常规回归 14/14，主进程独立检查 29/29。见[现场提取试验](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-16-直聊的前台演绎与现场提取试验)。

- **通用角色对话与多阶段流转**　`2d75eeb` 按同窗原文重建表态、行动和结果，按需注入直聊。单卡扩展仍空置，未改角色卡和群聊策略。常规回归 14/14，独立复核 29/29。Vertex 每版 39 组、191 轮，交付版 66 轮有事实块。两名模型评阅者共同偏好新版 15 组、旧版 16 组，持平 2 组，分歧 6 组。另有 16 组固定前文，仅评末轮为 9 比 5，2 组分歧。整体优势尚未证实。13 组阶段序列与基线一致，仍可能在生效前越权或在跳时后补造确认结果。见[角色对话实测与局限](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md)。

- **角色独立浏览器与 MCP 配置（DL-266～268）**　已完成实施与本窗口宿主机独立复核：内置受管 MCP `nowadays-browser`（五工具、独立 Profile、代理与 SSRF 边界、登录窗互斥、运行时休眠回收）及「设置 → MCP」归口与手动命令表单移除。宿主机 `verify.mjs fast` 9/9（后端 1,307 测、渲染器 408 测、`lint:ui` 0 违规）、定向 E2E 3/3（含 `managed-backend-shutdown`）及真实 Chrome 无头五工具冒烟全通过；真实可见登录窗口继承 Cookie、Edge、Fake-IP 代理与真实模型自主浏览待联调。见[专项记录](./archive/09-role-runtime-and-transfer/managed-browser.md)。

- **架构审视修复（DL-265）**　单房恢复、导演范围、计量补记、工程终态、扩展持久化、历史分页、检查点、进程与网络隔离已通过主进程离线复核。完整门禁 12/12，后端正式测试 1,299/1,299，Electron 37/37。真实服务、长期实库容量与安装包升级另验。[实施与复核](./archive/09-role-runtime-and-transfer/backend-architecture-review.md#11-架构故障修复与跨层复核)

- **工具图片与角色外置运行时**：已完成开发与本窗口独立离线复核（工具图片受管存储/脱敏/四协议续轮与降级、角色停机/删除/退出的常驻运行时释放及 `browser/`、`tool-images/` 迁移隔离）。独立复跑 `verify.mjs fast` 6/6（1,282 测、架构边界、文档 0 错 0 警）、后端离线验收 21/21、Pi 子包 28/28 全通过；具体外置能力与真实模型/真实进程联调待后续推进。[实施与复核](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#11-工具图片与角色外置运行时)
- **稳定性、体验收敛与沉浸感三阶段（DL-262～264）**：已完成三批实施与本窗口离线复核（凭据/工作空间/PDF/代理边界、重试引用/群聊导演/CSV 分页/短信隐私/连接与托管重启、手机群聊体验/工程池编辑/扩展卸载/记忆重整/安全笔记/V58 待反思、按日经历与日记串联/书房昼夜环境音/托盘来信通知）。宿主机离线门禁后端 21/21（1,266 测）、Pi 28/28、渲染器 404 测与 `check` 全过、`managed-backend-shutdown` 宿主机通过；待前台亮屏补跑 `cross-page-share,dl206-stage-frame` 同次全绿，并实机核对真实输入法、Windows 通知中心、环境音听感与便携安装包。[实施与验证记录](./archive/02-desktop-ui-and-relations/experience-refinements.md)
- **模型与工作流接入（DL-259）**：已接入四阶段改造与角色工作流选择（开发自验；本机 ComfyUI 可解析 4/5 份，嵌套子图需导出 API JSON）。待独立复核与真实服务联调（账号权限、费用、云端试听试画、ComfyUI 实际出图与取消）。[接入记录](./archive/05-model-settings-and-dialogue/model-and-workflow-integration.md)
- **官方系统 Skill（DL-250～255）**：已接入主角色与设置页、七类卡多轮精修试演与跨段续行（离线自验）。待真实模型复测主角色流程，以及外部接入、安装包移机与应用端独立复核。[使用手册](../apps/backend/assets/skills/nowadays/SKILL.md) · [设计与实测](./archive/09-role-runtime-and-transfer/nowadays-system-skill-design.md)
- **任务编排（DL-256）**：真实模型对照与人工盲评待单独留证。[任务记录](./archive/09-role-runtime-and-transfer/agent-task-orchestration.md#9-实施接口与验证)

## 最近完成（已归档）

- **架构与工程**：后端依赖治理与第二轮四批改造（DL-260、DL-261）已复核，0 反向值引用与 0 循环，按[后端开发规范](./specs/backend-development.md)维护；外部工程 Agent（Pi / Codex CLI / Claude Code CLI，DL-258）与统一任务编排（DL-256、DL-257）已复核，长上下文压缩与安装包环境另验。[架构记录](./archive/09-role-runtime-and-transfer/backend-architecture-review.md) · [外部工程](./archive/09-role-runtime-and-transfer/external-engineering-agents.md)
- **材料交换与对话底座**：桌面设计系统前四阶段（DL-249）、多入口统一导入导出与按用途导入（DL-243、DL-244）、世界书统一导入与地点句段换场（DL-242）、只读查证合并及阶段补判/主动查证（DL-236、DL-241）均已离线或主进程验收。[设计规范](./specs/frontend-design-system.md) · [导入手册](./handbook/role-import-export.md) · [地点换场](./archive/05-model-settings-and-dialogue/worldbook-location-backgrounds.md#五2026-12-09-实施与离线复核) · [阶段与查证](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并)

## 当前待办

### 可离线复核或核查记录

| 专项 | 下一步与验收边界 |
| --- | --- |
| 导入与条件字段（DL-209、DL-243～244、DL-249） | 分层识别、预览与大衣柜中断恢复已隔离自验；待独立复核批次恢复、系统选址、长报错及代理切换。[专项记录](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#92-导入入口与条件字段) |
| 第五阶段全页优化（DL-147、DL-219～220、DL-249） | 启动选角、首页与其余 12 区域（配置、衣柜、对话、工程、设置、昼夜反向、Windows 居中）已自验；待独立复核。[设计系统记录](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#十二个区域的改版与复验) |
| 表情语气、微动作与 AVG 剧场（DL-247～248） | 单人/群聊微动作、双布局剧场、原位回复与点名已自验；待独立复核与真实音色试听。[演出记录](./archive/03-appearance-and-performance/avg-dual-layout-development-plan.md#九表情语气与立绘微动作) |
| 群聊房间与受话人（DL-246） | 导演、演员、窄窗舞台与受话人接话已离线门禁自验；待独立复核。[房间验收](./archive/05-model-settings-and-dialogue/group-chat-director-development-plan.md#六实施与离线验收) |
| 现场台词与双角色盲读 | 纸面旁白与配角署名已做 Vertex 三轮盲读自评；待独立复核。[样本与评语](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1212-现场台词归属与双角色盲读) |
| 世界书与预设独立标签（DL-245） | 目录直选、草稿同步与宽窄布局已自验；待独立复核。[实施与自验](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#10-dl-245-世界书与对话预设标签) |
| 桌面附件与手机渠道（DL-232～233） | 补齐桌面附件操作 E2E，逐项核查第二阶段短信、通知与照片。[工作包](./archive/05-model-settings-and-dialogue/conversation-attachments-and-phone.md) |
| 对话诊断与出站代理（DL-209、DL-234） | 独立复核分阶段诊断/单次补答及三档代理、绕过名单与 30 秒上限。[诊断](./archive/05-model-settings-and-dialogue/vertex-scene-failure-investigation.md) · [代理规范](./specs/outbound-network.md) |
| 桌面既有功能独立复验清单 | 依次补齐 [DL-211](./digital-life-direction-decisions.md#dl-211-角色配置标签切换时随机预览主页立绘)～[215](./digital-life-direction-decisions.md#dl-215-过场图可展开为大画面)、[DL-218](./digital-life-direction-decisions.md#dl-218-历史时间轴配当天完整对话流与搜索命中清单)～[221](./digital-life-direction-decisions.md#dl-221-明暗主题斜向风扫与首页天气细节)、[DL-227](./digital-life-direction-decisions.md#dl-227-角色级独立世界书-json-导入不限条数与清单弹窗交互补充修订-dl-182)、[DL-231](./digital-life-direction-decisions.md#dl-231-动态结构化行为投影与全行动覆盖补充-dl-208dl-224dl-225)、[服饰与过场图（DL-206、228～230）](./archive/04-role-settings-and-media/role-image-anchor-adaptation.md)及[411 工作流与性能](./archive/07-documentation/post-remediation-targeted-review.md)的独立复核留证。 |

### 需真实服务、用户数据或指定机器

| 专项 | 下一步与验收边界 |
| --- | --- |
| Windows 交付 | 无 Node 干净 Windows 实测便携 EXE 首启、`<2s` 目标与数据目录迁移策略。[脱仓复验](./archive/07-documentation/project-audit-and-remediation-backlog.md#deliv-01-实施与离线验证2026-11-27) |
| RP 质量、记忆与账本 | 用 Vertex Gemini 3.8 Flash 对照首句等待与表现；核对 DL-223～225 长期记忆/反思/日记、场景账本纠正与低推理档缺料编造。[长期样本](./archive/09-role-runtime-and-transfer/long-dialogue-quality.md) · [账本记录](./archive/05-model-settings-and-dialogue/scene-ledger-and-dialogue-stability.md) |
| 语音、过场图、动态与扩展 | 补多语种长句语音与多模态串联；复验过场图锚点/并发/取消；实库测动态耗时；真模型联调扩展长任务。[语音规范](./specs/tts-and-image-services.md) · [服饰锚点](./archive/04-role-settings-and-media/role-image-anchor-adaptation.md) · [动态迁移](./archive/02-desktop-ui-and-relations/feed-v2-migration.md) |

### 桌面完成后推进

- 远程 Streamable HTTP MCP（DL-115）与角色本体修订（DL-148）。

## 验收基线与命令

- 三阶段对话（DL-223、DL-239）已独立验收，云端缓存命中待单独留证。[验收范围](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#11-rp-组合与桌面独立验收)
- 测试选测、慢用例报告与复跑按[测试规范](./specs/testing.md)与[仓库治理记录](./archive/07-documentation/repo-optimization-execution-record.md#11-慢测试治理与验证报告)执行。
- 历史记录按主题查[归档目录](./archive/README.md)；较早专项可查[整理前交接快照](./archive/07-documentation/status-before-document-cleanup.md)。
