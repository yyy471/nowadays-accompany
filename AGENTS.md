# Nowadays 协作指南

## 接手任务

1. 先看[当前状态与待办](./docs/STATUS.md)，确认任务范围、已有证据和待验证项。
2. 按任务主题或 DL 编号查[产品决策](./docs/digital-life-direction-decisions.md)，按改动领域查[现行规范](./docs/specs/README.md)。修改桌面前端前必读[前端设计规范](./docs/specs/frontend-design-system.md)。
3. 修改后端、工程 MCP 或共用接口前看[后端开发规范](./docs/specs/backend-development.md)，按业务入口追到实际写入和恢复路径。
4. 追溯实施依据或复核结果时，再查[归档索引](./docs/archive/README.md)。原型与参考底稿仅作历史参考。

## 协作与架构边界

- 一次讨论一个决定。用户确认后，用稳定的 `DL-xx` 编号登记；修订既有决定须先确认，再更新正文和变更记录。候选方案、已确认需求与已有实现分别标明。
- 第一版为单用户桌面应用。数据以 Nowadays 为中心，每个角色独立分库，修订设定保留身份与经历。角色与用户共用唯一直接对话窗口，现场和手机分渠道展示，共享上下文与长期记忆。
- 使用自有 TypeScript 节点循环和每角色 `execution.sqlite` 检查点。角色工作空间位于 Nowadays 专用目录，笔记采用 Markdown。记忆、成长、自主活动、日记、预算与桌面接管以对应 DL 条款为准。
- 外部工具统一走 MCP，本地提供读写、目录检索和脚本执行。知识与方法使用按需加载的通用 Agent Skills，Skill 内容与环境由用户负责。模型、MCP、Skill 仅设启停开关；停用阻止新任务使用，已执行的原任务链沿用至结束（DL-71）。
- 用户输入时等待，停止输入 1 秒后退出输入态，不设开关。只有实际发送新消息才中断未完成回复（DL-80～82）。

## 桌面界面改动

- 动手前按[前端设计规范](./docs/specs/frontend-design-system.md)列出用户动作、拟复用的组件、最接近的布局样板和窄窗变化。可在 `apps/desktop/renderer/` 运行 `npm run ui:lab` 查看真实组件与交互。样板未覆盖的行为须说明差异。
- 页面负责业务和排版。固定选值用 `Field` + `Select`，允许手填的候选用 `EditableCombobox`，操作菜单用 `DropdownMenu`。不在页面复制基础控件、覆盖内部皮肤或重写焦点、键盘与退出逻辑。
- 新需求先组合已有组件，再考虑具名变体。通用交互在 `src/ui/` 补齐，随改动更新样例、选用说明和测试。专属场景保留局部构图和演出，遵循动效偏好、取消与清理规则。
- 交付时说明键盘路径、窄窗及昼夜结果、未覆盖项与例外。使用 `npm run lint:ui` 检查新增偏差，不通过放宽检查或扩大历史基线消除报错。

## 环境与验证

`master` 为主开发分支，桌面前端在 `dev-front` 推进。`dev` 用于历史查阅，按需使用 `git show dev:<path>`，避免批量移植旧结构和兼容层。新功能分支默认使用 `codex/` 前缀。

后端使用 Node 24，本地运行时在 `.tools/node-v24/`。后端原生依赖按 Node 24 ABI 构建，后端、桌面端依赖与根目录旧产物须隔离。

测试分层、覆盖要求、增量基线与复跑规则统一见[测试与验收规范](./docs/specs/testing.md)。在仓库根目录按本轮目标选择入口。同一份代码、配置和依赖下，已覆盖的等价检查无需重复执行。

| 时机 | 常用命令 |
| --- | --- |
| 开发中 | `node scripts/verify.mjs fast` 按改动选测。加 `--plan` 预览范围和原因。 |
| 连续开发 | `node scripts/verify.mjs fast --since-pass` 比较上次通过的输入。仅验指定路径用 `fast --file <仓库相对路径>`。 |
| 常规回归 | `node scripts/verify.mjs unit` 覆盖类型、正式测试、跨包回归和渲染器构建。 |
| 完整离线交付 | `node scripts/verify.mjs gate` 覆盖常规回归、后端离线验收和全套 Electron。 |
| 桌面专项 | `node scripts/verify.mjs e2e --list` 列清单。按名称选测用 `e2e --filter <关键词>`，复跑失败项用 `e2e --failed <运行编号>`。定向通过只证明所选范围。 |

只验后端、Windows 交付和前端令牌生成见[验证入口](./docs/specs/testing.md#1-选择验证入口)和[分层要求](./docs/specs/testing.md#3-新增测试放在哪里)。修改 CSS、TSX 或令牌后须覆盖渲染器 check、test、build。修改 [tokens.json](./docs/design/character-studio/tokens.json) 后先在渲染器运行 `npm run tokens`，禁止手改生成的 `ui/character-tokens.css`。

### 测试产物

用 `node scripts/verify.mjs report` 查看选测原因、耗时和结果。失败时保留首轮证据，按[复跑规则](./docs/specs/testing.md#5-失败处理与复跑)复验。清理前执行 `node scripts/clean-artifacts.mjs --test-results --dry-run --json` 核对候选与保留理由，遵循[报告与清理规则](./docs/specs/testing.md#6-报告清理与交付)。

## 实施与交付

- 保持职责清晰、依赖显式，避免模块级可变业务单例。使用中文注释和清晰的英文错误码。Git 提交使用 `feat:`、`fix:`、`docs:`、`chore:` 等前缀及中文说明。
- 自动化测试使用离线模型和本地工具样例。真实服务联调单独留证，区分自验和独立复核，独立复核通过后方可宣称完成。
- 当前进展只更新状态看板。长期规则维护在对应现行规范。同一专项的实施、补修与复验追加到同一份归档并登记索引。新文档以小写英文主题命名，用连字符分词；运行日志写入 `test-results/`。
