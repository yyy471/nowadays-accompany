# 新主线文档导航

从[开发指南](../AGENTS.md)和相关代码开始。按改动查[后端架构](./specs/backend-development.md)或[前端设计](./specs/frontend-design-system.md)。
需要具体例子时再看[后端实现参考](./specs/backend-reference.md)、[前端组件与页面参考](./specs/frontend-reference.md)。下表用于查找专项资料。

## 按场景直达入口

| 入口分类 | 关心的问题 | 按需查阅 | 说明 |
| --- | --- | --- | --- |
| **测试与验收** | 改动后跑哪些测试，怎样复跑、核对覆盖和交付 | [测试与验收规范](./specs/testing.md) | 选测、分层、门禁、报告及清理 |
| **互动故事** | 追更、分叉、跨卷、绘影与选书 | [开发与验收](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md) · [桌面接入与实测](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md#正式接入与自验) · [离线试阅说明](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md#独立试阅与正式接入) · [早期视觉提案](./design/digital-life/story-cinema/visual-design.md) · [早期样片](./design/digital-life/story-cinema/index.html) | 从「更多 → 扩展」进入。[首版决策记录](./digital-life-direction-decisions.md#互动故事前端首版)含早期交付方案 DL-316 |
| **陪伴与故事输入** | 自由输入、分段、心理可见性和辅助模型开关放在哪里 | [输入交互设计](./design/digital-life/player-input-interaction.md) | 设计提案，含计费提示与验收条件 |
| **设置、扩展与动态** | 怎样添加服务、连接手机、配置角色浏览器和阅读动态 | [页面改版方案](./design/character-studio/settings-and-feed-plan.md) · [桌面交互排查](./design/character-studio/interaction-audit.md) | 新入口速查、三批实现和离线验收范围 |
| **Android 端** | 手机如何绑定电脑、参与单聊和群聊、与角色通话 | [Android 端总方案](./design/digital-life/android-companion-plan.md) · [界面确认稿 V1](../../accompany-app/docs/android-ui-v1.md) | 界面确认稿位于同级 Android 工程。先完成局域网配对和首条单聊，再接群聊、图片与 GPT Live，最后验收外出直连 |
| **后端开发** | 新能力写在哪一层，如何保护原任务、回执和存储 | [后端开发规范](./specs/backend-development.md) | 开发、复核和回归入口 |
| **用户与 Agent 手册** | 换设备如何迁移、怎样制作仅设定角色包 | [手册目录](./handbook/README.md) · [角色导入与导出](./handbook/role-import-export.md) · [角色设定材料制作](./handbook/role-materials.md) | 标准目录、实际操作和可运行样包 |
| **开发接入** | 如何登记导出模块、预览目录与确认写出 | [角色文件接入说明](./specs/role-materials.md) | 桌面及后端 |
| **工具与技能** | 如何导入本地 MCP、测试连接和选择技能包 | [MCP 与 Skill 导入](./specs/role-config-and-activity.md#本地-mcp-与-skill-导入) | 全局添加后按角色启用 |
| **官方系统 Skill** | 主角色能代办什么、怎样确认操作、如何制作角色卡与世界书 | [使用手册](../apps/backend/assets/skills/nowadays/SKILL.md) · [电脑助手](../apps/backend/assets/skills/nowadays/references/pc.md) · [对话办理范围与授权](./design/digital-life/main-role-skill-plan.md) · [原设计与实施](./archive/09-role-runtime-and-transfer/nowadays-system-skill-design.md) | 桌面直聊支持按角色开启电脑助手，命令行另行开启 |
| **RP 对话** | 角色何时主动查证、履约、切换阶段，怎样验收工具调用后的文风 | [阶段补判与角色主动行动开发方案](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#12-阶段补判与角色主动行动开发方案) · [只读查证合并](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并) | DL-236、DL-241 |
| **聊天文生图** | 哪些提示词固定，换装、同框和场景如何随剧情变化 | [文生图提示词与配置](./specs/tts-and-image-services.md#33-comfyui-工作流按节点类型打补丁与运行时回退策略) | 包含设置页试画与正式出图 |
| **受托管工程 MCP** | 如何启用 Pi、Codex 和 Claude，配置模型、审查和发布草稿 | [工程服务契约](./specs/role-config-and-activity.md#36-受托管工程-mcpdl-195) · [统一接入与验收记录](./archive/09-role-runtime-and-transfer/external-engineering-agents.md) | DL-195、DL-201、DL-258 |
| **后端热扩展** | 主角色如何写入、升级与停用扩展 | [后端热扩展契约](./specs/role-config-and-activity.md#35-后端热扩展dl-184dl-188) | 工具、事件、KV、进程生命周期与[桌面沙箱槽位](./specs/frontend-design-system.md#扩展槽位dl-188) |
| **模型服务** | 如何配置模型服务商、获取目录或选择预置 | [服务商入口与模型候选](./specs/role-config-and-activity.md#231-模型服务商与候选来源) | 六个专用适配与 Gemini 两种入口的地址、鉴权和资料来源 |
| **思考等级** | 如何给角色、执笔和独立导演选择档位 | [档位与接口对照](./specs/model-reasoning.md) | 目录同步、具体型号、预算和回归 |
| **连不上模型** | 对话总是超时、要不要走代理、连接等多久 | [模型出站网络与代理规范](./specs/outbound-network.md) | 三档策略（跟随/手动/直连）与 30 秒连接上限；设置在本机 → 网络代理 |
| **历史与进度** | 追溯当时的设计动机、核对项目进度 | [历史产品决策](./digital-life-direction-decisions.md) · [状态看板](./STATUS.md) | 保留 DL 编号和阶段记录，日常开发无需登记。 |
| **开发** | 环境、接口与设计资料 | [规范与参考](./specs/README.md) · [后端使用说明](../apps/backend/README.md) · [美术资产生成指南](../apps/desktop/ART-GENERATION-GUIDE.md) | 按任务选择相关章节。 |
| **修复与验收** | 查阅已知问题和复核结果 | [当前待办](./STATUS.md#当前待办) · [验收基线与命令](./STATUS.md#验收基线与命令) · [历史专项](./archive/README.md) | 需要追溯时按专项检索。 |

## 目录结构

```text
docs/
  README.md                               # 本文件：三类入口导航、领域与归档入口
  STATUS.md                               # 当前状态看板、待办事项（Backlog）与验收基线
  digital-life-direction-decisions.md     # 历史产品决策（按原 DL 编号查阅）
  handbook/                               # 面向用户与 Agent 的项目接入与操作手册
  specs/                                  # 前后端核心规范与按需参考
  design/                                 # 设计令牌源文件（tokens.json）与原始参考底稿
  archive/                                # 历史阶段与专项记录（按领域登记至 archive/README.md）
```

> **设计资产与参考底稿**：[`design/character-studio/tokens.json`](./design/character-studio/tokens.json) 是桌面 `--nd-*` 令牌唯一源文件（由 `apps/desktop/scripts/generate-character-theme.mjs` 生成 CSS，勿移动路径）；[`frontend-polish-plan.md`](./design/character-studio/frontend-polish-plan.md) 与 [`frontend-refinement-v2-plan.md`](./design/character-studio/frontend-refinement-v2-plan.md) 分别为桌面前端首轮与二期（`DL-194`～`DL-199`）四阶段视觉交互历史方案；[用户参考底稿](./design/digital-life/langgraph-roleplay-engine-v2.reference.md) 为历史参考材料，原样归档，未整体采纳。

> [角色运行时开发方案](./design/digital-life/roleplay-runtime-plan.md)为待评审的架构草案，包含单聊、多阶段、外部预设兼容、自主活动与日记的五阶段路线和验收方式；[RP 全链路优化详细开发方案](./design/digital-life/rp-full-chain-development-plan.md)为面向日常对话、多模态演出、对话外生活与群聊的分阶段详细开发与验收清单（含 `DL-269`～`DL-271`）。

## 常用专项

[对话与过场图](./specs/conversation-performance-and-scene-images.md) · [存储、记忆与自主执行](./specs/storage-memory-and-autonomy.md)。更多资料见[规范与参考](./specs/README.md)，实施与复核证据按领域查[归档专项索引](./archive/README.md)。

## 归档专项索引（`docs/archive/`）

[浏览全部历史文档](./archive/README.md)

## 分支约定与旧版参考

- `master`：数字生命新主线主开发分支（已合入 P5 及早期开发基线）。
- `dev-front`：当前桌面前端重构与前后端联合推进工作分支。
- `dev`：旧版项目代码、设计时间线与历史验收记录只读归档（不直接构成新主线的兼容要求或验收证据）。
- `codex/p0-runtime-spike`：早期运行时技术小样分支（原型目录已退役，按需只读查阅）。
