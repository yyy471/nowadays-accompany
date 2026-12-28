# 测试与验收指南

先确定这次改动可能破坏什么，再选能观察到结果的最小验证范围。相同输入已覆盖的检查无需重复。日常改动可以定向自验，重大重构、发布和明确要求的独立复核按风险扩大范围。

## 1. 选择验证入口

从仓库根目录执行，使用[快速开始](../../README.md#快速开始)中的 Node 24 与各包独立依赖。PowerShell 可用 `$env:Path = (Resolve-Path .tools/node-v24).Path + ';' + $env:Path`。

| 场景 | 命令 | 验证范围 |
| --- | --- | --- |
| 日常开发 | `node scripts/verify.mjs fast --plan` | 预览原因与文件，去掉 `--plan` 执行。含文档、仓库卫生和关联检查，不构建渲染器或运行 Electron |
| 连续修改 | `node scripts/verify.mjs fast --since-pass` | 比较上次通过的本地输入 |
| 模块回归 | `node scripts/verify.mjs fast --file apps/backend/src/model/protocols.ts` | 可重复传 `--file`，联合验证受影响模块 |
| 真实窗口 | `node scripts/verify.mjs e2e --filter settings-workspace` | 构建并启动 Electron。用 `--list` 查清单，重复传 `--filter` 仅构建一次 |
| 跨包回归 | `node scripts/verify.mjs unit` | 调度、类型、正式测试、评测工具、Pi、桌面壳、渲染器检查与构建、跨端集成 |
| 后端完整离线验收 | `npm --prefix apps/backend run accept:offline` | 含真实进程重启与业务矩阵 |
| 手机原生 IPv6 直连 | `npm --prefix apps/backend run accept:ipv6` | 仅用本机 IPv4 和 IPv6 回环。检查数字 Host、证书、签名、挑战隔离和解绑。系统拒绝连接 `::1` 时会失败 |
| 全仓离线验收 | `node scripts/verify.mjs gate` | 覆盖常规回归、后端完整离线验收与全套 Electron |
| Windows 交付 | `npm --prefix apps/desktop run package:win` | 暂存、脱仓冒烟、构建与打包。已有暂存可用 `npm --prefix apps/desktop run test:packaged` |

局部样式先验证相关布局、交互和样式检查。改动[令牌源](../design/character-studio/tokens.json)后先执行 `npm --prefix apps/desktop/renderer run tokens`。涉及打包、加载或窗口行为再验证构建或对应 E2E。离线结果不覆盖真实云服务、便携包分发或干净 Windows 环境。

交付手机外出直连时，另跑原生 IPv6 专项并记录具体系统。离线门禁覆盖双地址绑定、来源过滤与通过 IPv4 回环验证 IPv6 证书的完整 HTTPS 会话。它不能替代原生 IPv6 实连。某系统限制 IPv6 时，可在独立测试系统用同一版代码复验，原系统仍应单列结果。实际家庭入站按[Android 端总方案](../design/digital-life/android-companion-plan.md)在真机验证。

## 2. 选测与增量基线

默认 `fast` 对比 HEAD 与工作区，含暂存、未暂存和非忽略的未跟踪文件。已提交的改动可用 `fast --base HEAD~1 --plan`。只按测试文件名筛选用 `fast -- model-protocols architecture-boundaries`，多个关键词取并集。`--base`、`--file`、`--since-pass`、文件名筛选互斥。

- [后端选测](../../scripts/verify-backend.mjs)合并被改测试、依赖、业务回归与架构检查。已覆盖的对话核心入口还会沿夹具与源码回溯，公共启动装配处由业务映射补足。共享写入、权限、公共装配、删除或未知输入从严处理。跨进程及动态注册需核对[计划](../../scripts/verify-plan.mjs)，发现缺口时补映射和[调度回归](../../scripts/verify.test.mjs)。
- 已映射的局部 CSS 保留渲染器检查和相关逻辑测试。计算样式、遮挡、焦点和键盘操作在真实窗口核对。共享主题、混合渲染器源码改动或命中跨包依赖时扩大验证。
- `test-results/verify/last-pass.json` 记录 Git 可见文件、运行环境和安装依赖的摘要。仅 `unit`、`gate`、`fast --since-pass` 全部通过且前后输入一致时更新。首次使用、基线失效、选测逻辑、环境或依赖变化会扩大为全套快速检查。预览、失败、普通 `fast` 和单独 E2E 不推进基线。

## 3. 新增测试放在哪里

已有用例能证明行为时直接复用。新风险优先在离故障最近的层级覆盖，跨层只补独有风险。修复缺陷时尽量让用例能在旧实现上复现问题。

| 验证目标 | 首选位置与观察点 |
| --- | --- |
| 纯函数、状态与架构边界 | `apps/backend/tests/unit/` 核对输出、拒绝路径和依赖方向 |
| HTTP、CLI、存储协作 | `apps/backend/tests/integration/` 核对对外结果、真实写入、隔离和失败状态 |
| 重启、双写、子进程 | `apps/backend/tests/acceptance/` 核对恢复、幂等、计量和回收，矩阵接入[离线入口](../../apps/backend/scripts/verify/accept-offline.mjs) |
| Pi、评测和交付 | `apps/pi-mcp/test/`、`apps/backend/scripts/{eval,verify}/` 核对工具边界、取消和报告 |
| 前端状态与桥接 | `apps/desktop/renderer/tests/`、`apps/desktop/tests/{unit,integration}/` 核对状态转换、原生边界和跨端映射 |
| 窗口功能 | `apps/desktop/tests/e2e/` 的脚本在[清单](../../apps/desktop/tests/helpers/run-e2e.cjs)注册，按影响检查键盘、焦点、窄窗、昼夜和减少动效 |
| 安装包与测试工具 | `apps/desktop/tests/packaging/` 验证脱仓运行，`scripts/*.test.mjs` 验证选测、失败传播、报告和清理 |

## 4. 隔离、时序与精简

- 自动化使用离线模型、回环动态端口和独立临时库。复用[会话](../../apps/backend/tests/fixtures/conversation-fixture.ts)、[HTTP](../../apps/backend/tests/fixtures/fixture-http.ts)和[窗口](../../apps/desktop/tests/helpers/config-session.cjs)夹具。异常退出也要回收连接、进程和目录。
- 先注册观察，再触发操作。等待就绪事件或可观察结果，设置超时与诊断。真实恢复、进程退出和可感知时限保留实测。只并行隔离的用例，同一目录避免并发构建。
- 用行为断言代替无关的类名、源码片段和文件位置。可合并重复场景、移除已退役需求的测试。保留仍有效的权限拒绝、取消、超时、重复计量、回滚和恢复等独有保障。禁止为通过检查降低门限、扩大历史基线或自动重试。

## 5. 失败处理与复跑

用 `node scripts/verify.mjs report` 查首轮日志、失败步骤和未执行项。修复后复跑受影响范围。疑似偶发失败时比对输入、清单、并发和原始错误，保留失败与成功两份证据。

- 后端查 `test-results/backend-acceptance/<运行编号>/summary.json`。用 `npm --prefix apps/backend run accept:offline -- --list` 查步骤，`--only p4-boundaries,p5-background` 定向复现。
- Electron 查 `test-results/desktop-e2e/<运行编号>/gates.json`、诊断和截图。用 `node scripts/verify.mjs e2e --failed <运行编号>` 复跑原失败项，报告用 `retryOf` 指向原轮。
- 定向通过只证明所选范围。确认整套通过需有对应版本的完整成功记录，核对 `passed`、`complete`、`partial`、输入稳定性和场景清单。

## 6. 报告、清理与交付

日常交付简述验证范围、结果和未覆盖项即可。需要独立复核或真实联调时分开说明。日志与截图放在 `test-results/`，不提交凭据、用户数据和原始运行日志。

根入口执行后在 `test-results/verify/runs/` 写摘要，用 `node scripts/verify.mjs report --json` 查询最近 20 份。后端与 Electron 完整、定向成功记录各默认保留最近 5 份。失败、运行中、被引用或无法识别的记录受保护。`ACCEPT_KEEP_RUNS=0` 或 `E2E_KEEP_RUNS=0` 可关闭对应自动轮转。

清理前执行 `node scripts/clean-artifacts.mjs --test-results --dry-run --json` 核对候选与保留原因。确认范围后将 `--dry-run` 换为 `--apply --expect <digest>`，清单变化时重新预览。详见[产物保留逻辑](../../scripts/artifact-policy.mjs)。
