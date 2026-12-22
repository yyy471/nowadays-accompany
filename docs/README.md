# 新主线文档导航

> **阅读原则**：**产品需求**看 [产品决策](./digital-life-direction-decisions.md)，**当前状态与待办**看 [`STATUS.md`](./STATUS.md)，**现行规范与契约**看 [`specs/`](./specs/README.md)，**过程与复核记录**按专项归入 [历史索引](./archive/README.md)。
> **维护约定**：同专项的后续多轮复核与补修在同一文档内按小节追加，不再每轮新建编号文件；长期规范并入 `specs/`，历史记录登记至归档目录索引，改动后运行 `node scripts/check-docs.mjs`。

## 按场景直达入口

| 入口分类 | 关心的问题 | 先看哪里 | 说明 |
| --- | --- | --- | --- |
| **测试与验收** | 改动后跑哪些测试，怎样复跑、核对覆盖和交付 | [测试与验收规范](./specs/testing.md) | 选测、分层、门禁、报告及清理 |
| **互动故事** | 追更、分叉、跨卷、绘影与选书 | [产品决定](./digital-life-direction-decisions.md#互动故事前端首版) · [开发与验收](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md) · [桌面接入与实测](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md#正式接入与自验) · [离线试阅说明](./archive/05-model-settings-and-dialogue/interactive-story-mode-backend-design.md#独立试阅与正式接入) · [早期视觉提案](./design/digital-life/story-cinema/visual-design.md) · [早期样片](./design/digital-life/story-cinema/index.html) | 从「更多 → 扩展」进入，交付范围见 DL-316 |
| **后端开发** | 新能力写在哪一层，如何保护原任务、回执和存储 | [后端开发规范](./specs/backend-development.md) | 开发、复核和回归入口 |
| **用户与 Agent 手册** | 换设备如何迁移、怎样制作仅设定角色包 | [手册目录](./handbook/README.md) · [角色导入与导出](./handbook/role-import-export.md) · [角色设定材料制作](./handbook/role-materials.md) | 标准目录、实际操作和可运行样包 |
| **开发接入** | 如何登记导出模块、预览目录与确认写出 | [角色文件接入说明](./specs/role-materials.md) | 桌面及后端 |
| **工具与技能** | 如何导入本地 MCP、测试连接和选择技能包 | [MCP 与 Skill 导入](./specs/role-config-and-activity.md#本地-mcp-与-skill-导入) | 全局添加后按角色启用 |
| **官方系统 Skill** | 如何保留原稿、制作多阶段角色卡与世界书、由主角色代办配置 | [使用手册](../apps/backend/assets/skills/nowadays/SKILL.md) · [详细设计与实施](./archive/09-role-runtime-and-transfer/nowadays-system-skill-design.md) | DL-250～255 |
| **RP 对话** | 角色何时主动查证、履约、切换阶段，怎样验收工具调用后的文风 | [阶段补判与角色主动行动开发方案](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#12-阶段补判与角色主动行动开发方案) · [只读查证合并](./archive/05-model-settings-and-dialogue/dialogue-context-staged-cards-and-presets-plan.md#1211-只读查证合并) | DL-236、DL-241 |
| **聊天文生图** | 哪些提示词固定，换装、同框和场景如何随剧情变化 | [文生图提示词与配置](./specs/tts-and-image-services.md#33-comfyui-工作流按节点类型打补丁与运行时回退策略) | 包含设置页试画与正式出图 |
| **受托管工程 MCP** | 如何启用 Pi、Codex 和 Claude，配置模型、审查和发布草稿 | [工程服务契约](./specs/role-config-and-activity.md#36-受托管工程-mcpdl-195) · [统一接入与验收记录](./archive/09-role-runtime-and-transfer/external-engineering-agents.md) | DL-195、DL-201、DL-258 |
| **后端热扩展** | 主角色如何写入、升级与停用扩展 | [后端热扩展契约](./specs/role-config-and-activity.md#35-后端热扩展dl-184dl-188) | 工具、事件、KV、进程生命周期与[桌面沙箱槽位](./specs/frontend-design-system.md#扩展槽位dl-188) |
| **模型服务** | 如何配置模型服务商、获取目录或选择预置 | [服务商入口与模型候选](./specs/role-config-and-activity.md#231-模型服务商与候选来源) | 六个专用适配与 Gemini 两种入口的地址、鉴权和资料来源 |
| **连不上模型** | 对话总是超时、要不要走代理、连接等多久 | [模型出站网络与代理规范](./specs/outbound-network.md) | 三档策略（跟随/手动/直连）与 30 秒连接上限；设置在本机 → 网络代理 |
| **项目** | 做什么、边界是什么、现在做到哪、下一步做什么 | [产品决策](./digital-life-direction-decisions.md) · [当前状态看板](./STATUS.md) | 决策文件收录已确认需求。`STATUS.md` 维护当前总表、待办与通过基线。 |
| **开发** | 环境怎么起、接口/状态/报错怎么写、设计规范是什么 | [现行规范总览](./specs/README.md) · [前端设计规范](./specs/frontend-design-system.md) · [后端使用说明](../apps/backend/README.md) · [美术资产生成指南](../apps/desktop/ART-GENERATION-GUIDE.md) | 汇总 `specs/` 活规范、[`tokens.json`](./design/character-studio/tokens.json) 与当前仍生效的契约章节；桌面端开发必读前端设计规范 |
| **修复与验收** | 怎么复现、影响什么、改了什么、独立复验到了哪 | [当前待推进事项（Backlog）](./STATUS.md#当前待办) · [验收基线与命令](./STATUS.md#验收基线与命令) · [历史专项](./archive/README.md) | 复现、实施、自验与独立复验按专项追加在同一组文档内；查更早记录请查阅[归档专项索引](./archive/README.md) |

## 目录结构

```text
docs/
  README.md                               # 本文件：三类入口导航、领域与归档入口
  STATUS.md                               # 当前状态看板、待办事项（Backlog）与验收基线
  digital-life-direction-decisions.md # 产品方向与持续决策记录（DL-01 ~ DL-258）
  handbook/                               # 面向用户与 Agent 的项目接入与操作手册
  specs/                                  # 现行长期开发规范与契约入口
  design/                                 # 设计令牌源文件（tokens.json）与原始参考底稿
  archive/                                # 历史阶段与专项记录（按领域登记至 archive/README.md）
```

> **设计资产与参考底稿**：[`design/character-studio/tokens.json`](./design/character-studio/tokens.json) 是桌面 `--nd-*` 令牌唯一源文件（由 `apps/desktop/scripts/generate-character-theme.mjs` 生成 CSS，勿移动路径）；[`frontend-polish-plan.md`](./design/character-studio/frontend-polish-plan.md) 与 [`frontend-refinement-v2-plan.md`](./design/character-studio/frontend-refinement-v2-plan.md) 分别为桌面前端首轮与二期（`DL-194`～`DL-199`）四阶段视觉交互交付规范；[用户参考底稿](./design/digital-life/langgraph-roleplay-engine-v2.reference.md) 为历史参考材料，原样归档，未整体采纳。本地共玩对局设计草案的路径为 `design/coplay-arena/DESIGN.md`，尚未入库。

> [角色运行时开发方案](./design/digital-life/roleplay-runtime-plan.md)为待评审的架构草案，包含单聊、多阶段、外部预设兼容、自主活动与日记的五阶段路线和验收方式；[RP 全链路优化详细开发方案](./design/digital-life/rp-full-chain-development-plan.md)为面向日常对话、多模态演出、对话外生活与群聊的分阶段详细开发与验收清单（含 `DL-269`～`DL-271`）。

## 常用专项

[对话与过场图](./specs/conversation-performance-and-scene-images.md) · [存储、记忆与自主执行](./specs/storage-memory-and-autonomy.md)。其他领域先查[现行规范](./specs/README.md)，实施与复核证据按领域查[归档专项索引](./archive/README.md)。

## 归档专项索引（`docs/archive/`）

[浏览全部历史文档](./archive/README.md)

## 分支约定与旧版参考

- `master`：数字生命新主线主开发分支（已合入 P5 及早期开发基线）。
- `dev-front`：当前桌面前端重构与前后端联合推进工作分支。
- `dev`：旧版项目代码、设计时间线与历史验收记录只读归档（不直接构成新主线的兼容要求或验收证据）。
- `codex/p0-runtime-spike`：早期运行时技术小样分支（原型目录已退役，按需只读查阅）。
