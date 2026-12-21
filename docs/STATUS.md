# 当前状态与待办（2026-12-20）

## 待复核与真机联调焦点

- **[RP 优化](./design/digital-life/rp-full-chain-development-plan.md)**　Phase 1～7 离线已独立复核（库 V69/V2/V5，默认 A）。[单人直聊收尾](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-19-直聊阶段完成依据与时间回查)六卡实测交付 33/33，阶段检查点 20/21，重开一致 15/15，完整门禁 12/12。两位评审共同指出 2 处补造经历，精确报时仍不稳。全链路真实盲评、TTS 与 ComfyUI 联调待做。

- **直聊连续性**　跨日改口可修正承诺，空白期仍有补造。[经历与时间对照](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-16-直聊经历与时间连续性)

- **阶段生效**　触发轮沿用原卡，后续最多等 8 秒。新消息使证据过期时提前重判。[原阶段对照](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-16-多阶段角色卡的边界与生效)

- **直聊后台异步提取**　桌面默认内联，显式 `deferred` 支持有序补写和重启恢复，崩溃后可能再次计费。[异步提取与实测](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-16-直聊后台异步提取)

- **直聊事实与目标分离**　`ed3dd52` 将现场事实与七种目标事件拆开，按原话核实发言人、步骤与阶段证据。固定样本正例 1/25 → 21/25，负例 25/25 未误记。能力问句仍保守处理，角色主动目标与文风收益待验证。见[事实与目标分离](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-16-事实与目标分离)。

- **[群聊席位与自主经历](./archive/05-model-settings-and-dialogue/roleplay-quality-evaluation.md#2026-12-19-群聊席位与自主经历)**　群聊按当时的受话人复核，阶段切换当轮生效。独处与分享分开记账。单卡扩展仍空置。完整回归 12/12，Vertex 对照中接话对象和阶段首答改善，文风无稳定增益。

- **远程 Streamable HTTP MCP（DL-76、DL-115、DL-274）**　已完成独立代码评审补修与离线复核：后端离线验收 21/21（含全量单测与 `review-typecheck`）、架构/`outboundFetch` 守卫、渲染器 `check`/454 测/`build` 及 4 项 Electron 设置 E2E 全通过；待真实第三方远程 MCP 联调。

- **角色独立浏览器与 MCP 配置（DL-266～268）**　已完成实施与宿主机独立复核：内置受管 MCP `nowadays-browser` 与「设置 → MCP」归口。宿主机 `verify.mjs fast` 9/9、定向 E2E 3/3 及 Chrome 无头冒烟通过；可见登录窗继承 Cookie、Edge、Fake-IP 代理与真实模型自主浏览待联调。见[专项记录](./archive/09-role-runtime-and-transfer/managed-browser.md)。

- **架构审视修复（DL-265）**　单房恢复、导演范围、计量补记、工程终态、扩展持久化、历史分页、检查点、进程与网络隔离已通过主进程离线复核。完整门禁 12/12，后端正式测试 1,299/1,299，Electron 37/37。真实服务、长期实库容量与安装包升级另验。[实施与复核](./archive/09-role-runtime-and-transfer/backend-architecture-review.md#11-架构故障修复与跨层复核)

- **工具图片与角色外置运行时**：已完成开发与本窗口独立离线复核（工具图片受管存储/脱敏/四协议续轮与降级、角色停机/删除/退出的常驻运行时释放及 `browser/`、`tool-images/` 迁移隔离）。独立复跑 `verify.mjs fast` 6/6（1,282 测、架构边界、文档 0 错 0 警）、后端离线验收 21/21、Pi 子包 28/28 全通过；具体外置能力与真实模型/真实进程联调待后续推进。[实施与复核](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#11-工具图片与角色外置运行时)
- **[稳定性、体验收敛与沉浸感（DL-262～264）](./archive/02-desktop-ui-and-relations/experience-refinements.md)**　三阶段已离线复核。[桌面上手体验逐页复核](./archive/02-desktop-ui-and-relations/experience-refinements.md#2026-12-20-桌面上手体验逐页复核)覆盖 53 项。完整离线门禁 12/12，Electron 39/39，含同轮 `cross-page-share` 和 `dl206-stage-frame`。待实机核对真实输入法、Windows 通知中心、环境音听感与便携安装包。
- **[模型与工作流接入](./archive/05-model-settings-and-dialogue/model-and-workflow-integration.md)（DL-259）**　四阶段及角色工作流选择已自验。OpenAI Responses 材料工具修复通过合成消息实测，待桌面重试与独立复核。ComfyUI 可解析 4/5 份，嵌套子图需导出 API JSON。账号权限、费用、云端试听试画、ComfyUI 出图与取消待联调。
- **官方系统 Skill（DL-250～255）**：已接入主角色与设置页、七类卡多轮精修试演与跨段续行（离线自验）。待真实模型复测主角色流程，以及外部接入、安装包移机与应用端独立复核。[使用手册](../apps/backend/assets/skills/nowadays/SKILL.md) · [设计与实测](./archive/09-role-runtime-and-transfer/nowadays-system-skill-design.md)
- **任务编排（DL-256）**：真实模型对照与人工盲评待单独留证。[任务记录](./archive/09-role-runtime-and-transfer/agent-task-orchestration.md#9-实施接口与验证)

## 最近完成（已归档）

- **架构与工程**：后端依赖治理与第二轮四批改造（DL-260、DL-261）已复核，0 反向值引用与 0 循环，按[后端开发规范](./specs/backend-development.md)维护；外部工程 Agent（Pi / Codex CLI / Claude Code CLI，DL-258）与统一任务编排（DL-256、DL-257）已复核，长上下文压缩与安装包环境另验。[架构记录](./archive/09-role-runtime-and-transfer/backend-architecture-review.md) · [外部工程](./archive/09-role-runtime-and-transfer/external-engineering-agents.md)
- **材料交换与对话底座**：桌面设计系统前四阶段（DL-249）、多入口统一导入导出与按用途导入（DL-243、DL-244）、世界书统一导入与地点句段换场（DL-242）、只读查证合并及阶段补判/主动查证（DL-236、DL-241）均已离线或主进程验收。[设计规范](./specs/frontend-design-system.md) · [导入手册](./handbook/role-import-export.md) · [地点换场](./archive/05-model-settings-and-dialogue/worldbook-location-backgrounds.md#五2026-12-09-实施与离线复核) · [阶段与查证](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并)

## 当前待办

### 可离线复核或核查记录

| 专项 | 下一步与验收边界 |
| --- | --- |
| 用户资料（DL-276～279） | 专项自验通过，待独立复核。 |
| 互动故事 / 导演剧集（DL-280～285） | 后端架构、双引擎评审结论与独立 16:9 生图路线已登记归档，待按 P0～P7 拆解实施；**前端页面与选厅交互原型尚未定稿（须摆脱本体手账风格约束重新设计）**。[后端架构设计](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md) |
| 导入与条件字段（DL-209、DL-243～244、DL-249） | 分层识别、预览与大衣柜中断恢复已隔离自验；待独立复核批次恢复、系统选址、长报错及代理切换。[专项记录](./archive/09-role-runtime-and-transfer/role-runtime-and-transfer.md#92-导入入口与条件字段) |
| 第五阶段全页优化（DL-147、DL-219～220、DL-249） | 启动选角、首页与其余 12 区域（配置、衣柜、对话、工程、设置、昼夜反向、Windows 居中）已自验；待独立复核。[设计系统记录](./archive/02-desktop-ui-and-relations/desktop-design-system-rollout.md#十二个区域的改版与复验) |
| 表情语气、微动作与 AVG 剧场（DL-247～248） | 单人/群聊微动作、双布局剧场、原位回复与点名已自验；待独立复核与真实音色试听。[演出记录](./archive/03-appearance-and-performance/avg-dual-layout-development-plan.md#九表情语气与立绘微动作) |
| 群聊房间与受话人（DL-246） | 导演、演员、窄窗舞台与受话人接话已离线门禁自验；待独立复核。[房间验收](./archive/05-model-settings-and-dialogue/group-chat-director-development-plan.md#六实施与离线验收) |
| 现场台词与双角色盲读 | 纸面旁白与配角署名已做 Vertex 三轮盲读自评，独立复核及第 12.12 节样本同步待办。[此前的文风对照](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#129-正式回复的文风盲读与耗时2026-12-09) |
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

- 角色本体修订（DL-148）。

## 验收基线与命令

- 三阶段对话（DL-223、DL-239）已独立验收，云端缓存命中待单独留证。[验收范围](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#11-rp-组合与桌面独立验收)
- 测试选测、慢用例报告与复跑按[测试规范](./specs/testing.md)与[仓库治理记录](./archive/07-documentation/repo-optimization-execution-record.md#11-慢测试治理与验证报告)执行。
- 历史记录按主题查[归档目录](./archive/README.md)；较早专项可查[整理前交接快照](./archive/07-documentation/status-before-document-cleanup.md)。
