# 测试与验收规范

适用于 Nowadays 的功能开发、缺陷修复、测试维护和离线交付。**先确定要证明的行为，再选能覆盖它的最小验证范围。** 同一份代码、配置和依赖下，已由上层入口执行的检查无需重复运行。独立复核另跑并单独留证。

## 1. 选择验证入口

从仓库根目录执行。按[快速开始](../../README.md#快速开始)准备 Node 24，分别安装后端、Pi、渲染器和桌面壳依赖。后端原生依赖使用 Node 24 ABI。PowerShell 可用 `$env:Path = (Resolve-Path .tools/node-v24).Path + ';' + $env:Path` 切换到仓库运行时。

| 本轮目标 | 命令 | 可以确认的范围 |
| --- | --- | --- |
| 看本轮会跑什么 | `node scripts/verify.mjs fast --plan` | 选测原因、步骤和文件。预览不执行测试 |
| 开发自验 | `node scripts/verify.mjs fast` | 文档、仓库卫生及按改动选中的检查。普通文档或无差异时通常只有前两项 |
| 反复修改后再验 | `node scripts/verify.mjs fast --since-pass` | 对比上次通过的本地输入，按差异选测 |
| 常规回归 | `node scripts/verify.mjs unit` | 仓库与调度、后端类型和正式测试、验收脚本测试、离线评测工具、Pi、桌面壳、渲染器检查与测试、构建和跨端集成 |
| 验证桌面窗口 | `node scripts/verify.mjs e2e --filter settings-workspace` | 准备 Skill 和渲染器产物，启动真实 Electron。省略筛选运行全部窗口用例 |
| 全仓离线交付 | `node scripts/verify.mjs gate` | 覆盖常规回归、后端完整离线验收和全套 Electron。后端类型与正式测试由离线验收执行一次 |
| 单独验收后端 | `npm --prefix apps/backend run accept:offline` | 类型、正式测试、交付回归、真实进程重启与业务矩阵。仓库检查和受影响的跨包验证另补 |
| Windows 交付 | `npm --prefix apps/desktop run package:win` | 准备暂存、脱仓冒烟、构建并打包。复核已有暂存用 `npm --prefix apps/desktop run test:packaged` |

`fast` 不含渲染器构建、后端业务矩阵或 Electron。`unit` 不含后端进程验收矩阵及 Electron。离线门禁的结论不涵盖真实云服务、便携包分发或干净 Windows 环境。交付前按变更范围补足这些验证，并说明未覆盖项。

例如，修复窗口焦点时，开发中用 `fast` 检查相关包，再用 `e2e --filter` 验证实际操作。若已准备交付，可直接跑 `gate`，它已覆盖 `unit` 和全套窗口测试。

## 2. 选测与增量基线

默认 `fast` 比较 HEAD 和工作区，包含已暂存、未暂存和未跟踪的非忽略文件。提交后若工作区已干净，用 `--base` 指定变更前的提交。先预览，再去掉 `--plan` 执行。

```powershell
# 查看与指定提交的差异及选测范围
node scripts/verify.mjs changed --base HEAD~1
node scripts/verify.mjs fast --base HEAD~1 --plan

# 聚焦一个或多个仓库相对路径，取关联测试的并集
node scripts/verify.mjs fast --file apps/backend/src/model/protocols.ts --plan

# 只按测试文件名筛选。多个关键词取并集
node scripts/verify.mjs fast -- model-protocols architecture-boundaries

# 查询 Electron 清单。合并多个专项只构建一次
node scripts/verify.mjs e2e --list
node scripts/verify.mjs e2e --filter token-usage --filter settings-media-sheet
```

- `--base`、`--file`、`--since-pass`、文件名筛选互斥。指定文件和文件名筛选只验证所选范围。路径错误、关键词无匹配或 Git 基准无效时，先纠正输入。
- 后端合并被改测试、直接导入、业务回归与架构检查。共享存储、权限、公共装配、共享夹具、删除或未知输入按[后端选测规则](../../scripts/verify-backend.mjs)扩大范围。跨包、运行时注册和间接调用需核对[实际计划](../../scripts/verify-plan.mjs)，漏选时补映射及[调度回归](../../scripts/verify.test.mjs)。
- 渲染器源码与测试通过相对路径引用的后端模块也属于前端输入。快速选测追踪值、类型、转导出与间接引用，命中时增加 `renderer-check` 和 `renderer-tests`。需验证打包产物时另用 `unit` 或 `gate`。
- `test-results/verify/last-pass.json` 保存 Git 可见文件的相对路径与内容摘要、运行环境和安装依赖摘要，排除后端私有凭据目录。仅 `unit`、`gate`、`fast --since-pass` 所选步骤全部通过且前后输入一致时更新。
- 首次使用、基线缺失或损坏、选测逻辑、运行环境或安装依赖摘要变化时，增量检查扩大为全部快速测试。预览、普通 `fast`、指定文件、单独 Electron、失败或验证中改动输入均不推进基线。验收时冻结输入，同一产物目录避免并行构建。

## 3. 新增测试放在哪里

每条测试说明触发条件和可观察结果。缺陷修复先保留能在旧实现上复现问题的样例。优先在最接近故障的层级覆盖输入组合，跨层用例只补该层独有的风险。

| 风险或行为 | 首选位置 | 重点断言 |
| --- | --- | --- |
| 纯函数、状态规则、依赖边界 | `apps/backend/tests/unit/*.test.ts` | 正常、边界、拒绝路径和稳定错误码 |
| HTTP、CLI、存储与多服务协作 | `apps/backend/tests/integration/*.test.ts` | 对外响应、实际写入、隔离及失败后的状态 |
| 强杀、重启、双写、真实子进程 | `apps/backend/tests/acceptance/` | 恢复前后的记录、计量、幂等和进程回收。将矩阵及预期编号或数量登记到[离线入口](../../apps/backend/scripts/verify/accept-offline.mjs) |
| Pi、评测与交付脚本 | `apps/pi-mcp/test/`、`apps/backend/scripts/eval/`、`apps/backend/scripts/verify/` | 工具边界、取消、进程树、报告校验。检查脚本是否被交付入口实际收集 |
| 渲染器、桌面壳、跨端数据 | `apps/desktop/renderer/tests/`、`apps/desktop/tests/unit/`、`apps/desktop/tests/integration/` | 状态转换、桥接契约、原生边界及跨端映射 |
| 窗口行为、焦点、布局、动画 | `apps/desktop/tests/e2e/*.e2e.cjs` | 在[清单](../../apps/desktop/tests/helpers/run-e2e.cjs)注册。核对用户可见结果、键盘和焦点、窄窗、昼夜及减少动效 |
| Windows 脱仓与运行时 | `apps/desktop/tests/packaging/` | 仓外路径启动、包内运行时、暂存完整性及失败阻断 |
| 选测、报告、产物清理 | `scripts/*.test.mjs` | 预览无副作用、失败传播、未执行项、基线保护和清理边界 |

例如，后台工具的结果晚于任务结束时，在后端验收中核对只落库一次、计量一次和任务未复活。若窗口还会收到状态更新，桌面端只补用户可见状态与操作限制。无需在每一层重新构造全部故障组合。

修改 CSS、TSX 或设计令牌后须覆盖渲染器 `check`、`test`、`build`。改动[令牌源](../design/character-studio/tokens.json)后先执行 `npm --prefix apps/desktop/renderer run tokens`。新页面按[前端设计规范](./frontend-design-system.md)复核 1440×840、1280×800 和 720×540 的昼夜布局。后端跨入口与恢复要求见[提交与验收清单](./backend-development.md#7-提交与验收清单)。

## 4. 隔离、时序与精简

1. 自动化只用离线模型、本机工具样例和独立临时库。HTTP 服务绑定回环地址与动态端口。每个用例拥有自己的状态、目录、连接和进程，异常退出也要关闭和回收。凭据、真实用户数据及原始运行日志不得进入提交。
2. 复用[会话夹具](../../apps/backend/tests/fixtures/conversation-fixture.ts)、[HTTP 夹具](../../apps/backend/tests/fixtures/fixture-http.ts)和[窗口会话](../../apps/desktop/tests/helpers/config-session.cjs)。公共夹具负责准备与清理。故障注入、停机顺序、重启和核心断言保留在用例中。
3. 先注册观察，再触发操作。等实际就绪、事件、落库或空闲，设置有界超时并保留诊断。模拟时钟只推进被测计时器。进程退出、真实恢复、动画帧及用户可感知时限仍要实测。
4. 只并行互相隔离的场景。保留 Pi 串行、Electron 冷启动计时、串行链和独占窗口的约束。调整并发前后核对相同输入、执行清单、失败项和墙钟时间。子项累计时间可能因并行而大于墙钟时间。
5. 合并或删除前逐项列出原场景、独有断言和接替用例。保留权限拒绝、取消、超时、重复计量、事务回滚和崩溃恢复等独有边界。核对变更前后测试标题、场景编号及失败保护。禁止以降低门限、放宽断言、扩充历史基线或自动重试换取通过。

## 5. 失败处理与复跑

先查看 `node scripts/verify.mjs report`，区分失败、因前置条件失败而未执行、定向通过和整套通过。保留首轮日志和运行编号，定位到具体断言和执行阶段。修复后复跑受影响项。若要给出整套通过结论，须有对应版本的完整成功记录。

- **后端**　查 `test-results/backend-acceptance/<运行编号>/summary.json`、步骤日志和业务报告。用 `npm --prefix apps/backend run accept:offline -- --list` 查步骤，用 `npm --prefix apps/backend run accept:offline -- --only p4-boundaries,p5-background` 复现。定向检查查看 `selectedPassed`。完整验收还需确认 `passed=true`、`complete=true`、`partial=false`、源码一致、场景收齐和真实服务调用为零。
- **Electron**　查 `test-results/desktop-e2e/<运行编号>/gates.json` 和每项日志。若有 `diagnostic`，先看失败阶段、窗口可见性、焦点和截图。用 `node scripts/verify.mjs e2e --failed <运行编号>` 按原精确名称复跑，保留同脚本模式和调度顺序。复跑报告通过 `retryOf` 指回原轮，完整验收还需确认 `passed=true`、`complete=true`、`partial=false` 和 `entryStable=true`。
- **疑似偶发失败**　先比对输入摘要、选中清单、并发配置和原始错误。保留失败及通过两份证据。单次复跑成功不能排除时序问题。

## 6. 报告、清理与交付

根入口实际执行后在 `test-results/verify/runs/` 写入本轮 JSON 摘要。用 `node scripts/verify.mjs report --json` 读取结构化结果。报告最多查看最近 20 份，展示近期记录、最新一轮及其中最近一次完整门禁的详情。预览、列清单和查报告不新增运行记录。

同名提示只表示同组标题重复。波动提示只比较输入稳定、范围和用例清单一致且统计收齐的记录，排除失败项复跑及同名歧义。普通 `fast` 和指定文件选测省略全仓输入摘要。没有波动提示也可能是可比较样本不足。

- 运行日志与截图放在 `test-results/`。Electron 各轮证据保存在本轮 `artifacts/`，直接执行脚本的 `manual/artifacts/` 会重复使用。归档用行内代码标出本机运行编号和仓库相对路径。仓库内的文档链接只指向已入库文件，保证新检出的副本也能通过检查。
- 后端和 Electron 完整、定向成功记录各默认保留最近 5 份。失败、运行中、被引用或无法识别的记录受保护。设置 `ACCEPT_KEEP_RUNS=0` 或 `E2E_KEEP_RUNS=0` 可关闭对应自动轮转。
- 用 `node scripts/clean-artifacts.mjs --test-results --dry-run --json` 预览候选和保留原因。确认范围后将 `--dry-run` 换为 `--apply --expect <digest>`，清单变化时重新预览。仅清独立 npm 缓存用 `--cache-only`，历史目录另选 `--legacy`。详见[产物保留逻辑](../../scripts/artifact-policy.mjs)。

交付记录可直接复用下表。自验、独立复核、真实服务联调分别留证。独立复核通过后方可宣称完成。当前进展写入[状态看板](../STATUS.md)，实施、补修和复验追加到[同一专项归档](../archive/README.md)。

| 记录项 | 填写内容 |
| --- | --- |
| 验证对象 | 版本或输入摘要、改动范围、环境和并发设置 |
| 验证范围 | 命令、选中依据、实际执行项、未覆盖场景 |
| 验证结果 | 通过与总数、失败和未执行项、墙钟耗时、证据路径 |
| 修复复验 | 原失败编号、原因、保留的断言、复跑及最终门禁编号 |
| 结论边界 | 自验或独立复核、真实服务调用与消耗、剩余风险 |
