# 405 仓库结构重组与验证提速执行记录

- 日期：2026-11-22
- 分支：`codex/repo-cleanup-and-restructure`
- 依据：[仓库优化方案](./repo-optimization-plan.md)
- 范围：运行时与产物止血、分层验证与并发、Monorepo 目录迁移（Wave 1～6）、6 条仓库护栏与冷热终验
- 结论：**离线范围全量通过**（§1～§6 为实施方离线自验；§7 为只读独立复核结论及 B1～B4 补正与终验复跑）。完整门禁 `verify:gate` **9／9**（冷跑 **130.9 s**，热跑 **125.1 s / 125.8 s** ≤ 140 s）、`verify:unit` **9／9**（热跑 **40.5 s / 39.4 s** ≤ 60 s）、`verify:fast`（热跑 **1.3 s / 1.4 s**，单域 `fast model` **3.3 s / 3.0 s** ≤ 25 s）、后端 **551／551**（69 个测试文件）、离线验收 **21／21**（84.8 s / 85.1 s ≤ 95 s，`delivery-tests` 5／5，`sourceUnchanged=true`，`realServiceCalls=0`，单次运行目录 **1.00 MiB** < 5 MB）、渲染器单测 **132／132**、桌面壳单测 **13／13**、跨端集成 **3／3**、Electron E2E **15／15**（40.3 s / 40.7 s ≤ 65 s，孤儿进程 0）、文档巡检 0 错误 0 警告、仓库卫生 6 条规则 0 错误、仓库总占用 **1.081 GiB（1.161 GB）**（`.git/` **181.58 MiB**）。

## 1. 与方案的差异与修正

执行前复核发现方案中的部分事实与操作假设不成立，按下述方式修正，未按原文机械照做：

1. **验收轮转的误删风险**：`p5-*` 不能按通配符整体轮转，`p5-gap-audit` 等审计目录会被误删。改为严格匹配 `^p5-\d{4}-…-[0-9a-f]{8}$`，并扫描 `docs/**/*.md`、根 `README.md`、`AGENTS.md` 中全部 run 引用做保护，不只看 `STATUS.md`。
2. **Git 瘦身备份**：仅备份 ref 文本无法恢复已 prune 的对象。改为先创建并 `git bundle verify` 全引用备份，再删除本地 `refs/codex/turn-diffs/*` 并 `gc`；不动正常分支 reflog。
3. **测试收尾不能盲改**：多处 `app.close()` 是重启用例的中段动作。只修真实的最终收尾泄漏，并为 `p2-03-memory-query` 补 `try/finally`；未确认处保持原样。
4. **E2E 提速顺序**：渲染器构建必须先于 E2E；`--only` 不得输出全量通过结论；`verify.mjs fast` 遇到后端共享底层改动或根基础设施改动时自动升级为全量后端单测，仅改文档或非运行时文件则只执行 `docs` 与 `hygiene`。
5. **JS/声明配对实际为 23 组**（另有独立 `bridge.d.ts` 与无配对的 `conversation/fixtures.js`），不是方案中的 24 组。
6. **测试基线**：后端迁移前为 68 个测试文件、551 条用例；E2E 改为显式清单 + 数量守卫，不依赖 glob 推断覆盖面。

## 2. 实际落地

> *注：本节与[第 3 节](#3-验证结果)记录的是首轮 Wave 1～3 完成时的快照；Wave 4～6 与 P3 落成后的最终结构、护栏、commit 与冷热实测以[第 6 节](#6-首轮独立复核补修p2-wave-46-与-p3-完整收口2026-11-22实施方离线自验)与[第 7 节](#7-终验独立复核与-b1b4-补正记录2026-11-22)为准。*

### 2.1 运行时与产物

- 本地 Node 24 运行时迁至 `.tools/node-v24/`（忽略入库），`backend-paths.cjs` 开发态从仓库 `.tools` 解析，打包态仍用 `resources/node-runtime`。
- `scripts/repo-paths.mjs` 统一路径，验收脚本、清理脚本、验证入口均不再依赖 `cwd`。
- `process-smoke` 的 `appRoot` 改为系统临时目录，成功后才清理；失败保留现场并写入报告。
- `scripts/clean-artifacts.mjs`：默认 dry-run，`--apply` 才删除；保护 Git 跟踪文件与文档引用的 run，禁止越出仓库与触碰运行时目录。

### 2.2 分层验证（首轮 Wave 1～3 实测）

| 入口 | 内容 | 迁移后实测 |
| --- | --- | --- |
| `node scripts/verify.mjs fast` | 按改动域映射的定向检查 | 约 14 s |
| `node scripts/verify.mjs unit` | 文档 + 卫生 + 后端类型/全量单测 + 渲染器检查/构建 + 桌面单测 + 跨端集成 | 8／8，约 88 s |
| `node scripts/verify.mjs gate` | 渲染器检查/构建 → 离线验收／桌面单测／文档／卫生 → 全部 E2E | 8／8，196 s |
| `node scripts/verify.mjs e2e` | 构建 + 15 条 Electron E2E | 15／15，61 s |

- 离线验收按阶段并发：类型检查与交付回归、全量单测、进程冒烟与业务矩阵；`--only` 明确标记为部分运行，不触发轮转。
- 桌面 E2E 由 `tests/helpers/run-e2e.cjs` 调度：显式清单、独立临时目录、超时清进程树、共享会话与精确动画用例串行、其余并发。

### 2.3 目录结构（首轮 Wave 1～3 快照）

```text
apps/
  backend/            # 原 backend/：后端源码、测试、验收脚本、reviews/
  desktop/            # 原 desktop/desk-preview/ 扁平迁入
    electron/         # main / preload / backend-paths
    renderer/         # React + Vite
    tests/            # unit / e2e / integration / live / helpers
    scripts/          # 令牌生成与样式检查
docs/                 # 原 devDoc/
tools/art-pipeline/   # 原 desktop/desk-preview/tools/
scripts/              # 仓库级验证、清理、文档与卫生工具
```

- 退役并删除：`prototypes/`（含残留 p0 数据）、旧书桌 8 个死文件及 2 条对应单测、`.archify` 中已跟踪的生成页。
- `models-picker`、`feed-integration`、`live/*` 等跨端导入路径已按新层级修正；E2E 根目录多算一层的问题在首轮 E2E 全失败后定位并修复。
- 文档链接由 `scripts/rewrite-doc-links.mjs` 精确映射后重写；历史运行产物已轮转的 6 处报告链接改为代码路径并标注“历史运行产物已轮转”。

### 2.4 仓库护栏（首轮基础版；全量 6 条规则见 §6.5）

`scripts/check-repo-hygiene.mjs` 首轮接入 `verify` 时的基础规则：

- 退役根目录回流（`backend/`、`desktop/`、`devDoc/`、`prototypes/`）；
- 被跟踪的 `node_modules/`、`dist/`、`test-results/`、`release/`、日志与编译缓存；
- 新增 `renderer/src/**` 的 `.js + .d.ts` 配对（首轮登记 23 组基线，已于 §6.2 归零）；
- 代码、现行规范、`STATUS.md`、根说明中的旧路径硬编码（`docs/archive/` 保留历史路径）；
- `.packaging*` 本地残留只告警，不阻断。

## 3. 验证结果（首轮 Wave 1～3）

| 项目 | 结果 |
| --- | --- |
| `verify gate` | 8／8 通过，196.2 s |
| 后端类型检查 | 通过 |
| 后端正式单测 | 551／551，76.1 s |
| 离线验收 | 21／21，128.3 s |
| 桌面单测 | 145／145 |
| Electron E2E | 15／15，60.6 s |
| 渲染器检查 | 令牌最新、28 个 CSS 违规 0、`tsc --noEmit` 通过 |
| 文档巡检 | 错误 0、警告 0 |
| 仓库卫生 | 错误 0、警告 2（锁定的 `.packaging*` 残留） |

首轮迁移后单次验收产物已从 GB 级降到 MB 级，清理临时目录与旧轮转释放约 3.91 GiB；`apps/backend/test-results/` 当时暂留约 1.7 GiB，随后已在 Phase A 瘦身清理（再释约 4.67 GiB）并在 Wave 6 并入根目录 `test-results/backend-acceptance/`（另注：`STATUS.md` 早前记载的 2026-11-18～21 历史 `p5-2026-11-*` 批跑目录多已轮转清理，当前保留的主要为 `p1-*`～`p5-gap*`、`310-*`、`400-*`～`402-*`、`review-*` 等具名审查目录及 2026-11-22 最新 `p5-*` 批次）。

## 4. 首轮阶段暂缓项（前两项已于第 6 节完成，第 3 项仍保留为本地占用告警）

> 注：本节保留首轮阶段（Wave 1～3）时的暂缓说明；第 1、2 项已随用户确认在下方[第 6 节](#6-首轮独立复核补修p2-wave-46-与-p3-完整收口2026-11-22实施方离线自验)全量落地并清空基线，第 3 项 `.packaging/` 与 `.packaging-28948/` 因外部系统进程占用尚未删除，仍在卫生巡检中保留非阻断告警。

1. **23 组 `.js/.d.ts` + 1 份无配对 `.js` 合并为 `.ts`（P2-Wave 4）**：首轮暂缓，已于 §6.2 全部合并为 `.ts` 并将 `JS_DTS_BASELINE` 清零。
2. **`application/`、`storage/` 二级分包与 `tests/` 前缀重命名（P2-Wave 5／6）**：首轮暂缓，已于 §6.3～§6.4 按业务域完成二级分包与测试/脚本分层重命名。
3. **`.packaging/`、`.packaging-28948/` 删除**：`app.asar` 被外部系统进程占用，`clean-artifacts.mjs` 自动识别占用并跳过；已被 `.gitignore` 忽略（共约 3.8 MB），卫生巡检记为非阻断告警，可在重启或解除占用后手动删除。

## 5. 后续建议

- 每次改动先跑 `node scripts/verify.mjs fast`，提交前跑 `unit`，合并前跑 `gate`。
- `check-repo-hygiene.mjs` 的 `JS_DTS_BASELINE` 已归零，任何新增 `.js + .d.ts` 配对或 `p\d+-`/`202\d{5}-` 后端测试前缀均会直接阻断门禁。

---

## 6. 首轮独立复核补修、P2 Wave 4～6 与 P3 完整收口（2026-11-22，实施方离线自验）

经首轮独立复核并由用户确认，本分支继续按 Phase A → Phase E 一次性完成首轮复核问题补修、先前暂缓的 P2-Wave 4／5／6 以及 P3 全部 6 条卫生护栏。

### 6.1 Phase A：首轮独立复核问题补修（`bc42816`）

1. **磁盘残留与审查目录瘦身（`scripts/clean-artifacts.mjs`）**：
   - 在保护被文档引用的历史 `p5-*` 与审查目录 JSON/`.log` 证据的前提下，支持清理受保护目录内部的 `tmp/`、临时 SQLite 库、音频/大图与嵌套冗余产物，并清理无引用的 `test-results/*` 历史目录，额外释放约 **4.67 GiB**。
   - 对被系统进程锁定的 `.packaging*` 捕获 `EBUSY`/`EPERM` 明确打印跳过原因，不中断整体清理。
2. **E2E 稳定性、路径助手与门禁补漏**：
   - `apps/desktop/tests/e2e/settings-v6-behavior.e2e.cjs` 与 `tests/helpers/run-e2e.cjs`（默认 3 并发 + 用例通过后清理 `caseDir/tmp` + LPT 入池顺序）消除了并发截图与过渡耗时抖动。
   - 15 条 `apps/desktop/tests/e2e/*.e2e.cjs` 与 4 条 `tests/live/*` 全部接入 `tests/helpers/paths.cjs`。
   - `scripts/verify.mjs` 补齐 `fast` 关键字过滤（`-- <keyword...>`）、后端共享层（`bootstrap`/`storage`/`application`/`http`/`domain`/`security` 等）或根基础设施改动自动升级全量（纯文档等非运行时改动仅跑 `docs` + `hygiene`）及 `unit` 必跑 `feed-integration`。
   - `scripts/check-docs.mjs` 使用 `LEGACY_REMOVED_TARGETS` 精确路径白名单，并保留限定仅对 `docs/archive/` 生效的 `LEGACY_REMOVED_PREFIXES = ["prototypes/"]`；`scripts/rewrite-doc-links.mjs` 保证幂等重写。

### 6.2 Phase B（P2-Wave 4）：前端 TS 统一、ESM/CJS 单测分治与样式收敛（`2be894f`）

1. **消灭全部 `.js + .d.ts` 配对**：将 `apps/desktop/renderer/src/` 下全部 **23 组 `.js + .d.ts`** 及无配对的 `conversation/fixtures.js` 合并为严格 `.ts`（保留独立环境声明 `bridge.d.ts`；`lib/token-usage.ts` 保持纯可擦除 TS 类型且零外部运行时导入，兼容 Node 24 原生直跑），清理 32 处 `.js` 相对导入后缀，`check-repo-hygiene.mjs` 中 `JS_DTS_BASELINE` 归零。
2. **页面与样式目录收敛**：`Relations.tsx` 迁入 `apps/desktop/renderer/src/pages/Relations.tsx`；`ui/relationship-journal*.css`、`relations/memory-correction.css`、`studio-overrides.css` 共 5 份样式按 `main.tsx` 原层叠顺序迁入 `apps/desktop/renderer/src/styles/`（28 个 CSS 零违规，豁免保持 387）。
3. **ESM 与 CJS 单测分治**：18 个前端纯逻辑单测（132 条用例）迁入 `apps/desktop/renderer/tests/*.test.ts`（ESM + `tsx`），桌面壳/令牌/打包 3 个单测（13 条用例）保留在 `apps/desktop/tests/unit/*.test.cjs`（CJS），跨端 `feed-integration.test.ts`（3 条用例）位于 `apps/desktop/tests/integration/`，全部接入 `scripts/verify.mjs`。

### 6.3 Phase C（P2-Wave 5）：后端 `application/` 与 `storage/` 业务域二级分包（`f6b8190`）

1. **`apps/backend/src/application/`（42 文件 → 6 个子域）**：
   - `conversation/`（9）、`memory/`（4）、`role/`（7）、`transfer/`（7）、`media/`（9）、`resources/`（6）。
2. **`apps/backend/src/storage/`（23 文件 → 5 个子域）**：
   - `core/`（7）、`conversation/`（4）、`memory/`（2）、`role/`（3）、`media/`（7）。
3. 同步更新全部相对导入、动态内联脚本导入与全树文档链接，零业务语义改动。

### 6.4 Phase D（P2-Wave 6）：后端测试/验收/脚本规范化、LPT 调度与产物收口（`4a6e982`）

1. **`apps/backend/tests/` 分层与去前缀重命名**：
   - `tests/fixtures/`（**5 个文件**：`config-write.ts`、`conversation-fixture.ts`、`legacy-role-fixture.ts`、`web-reading-source.mjs`、`zh-memory.json`）；
   - `tests/unit/`（16 个单测文件）与 `tests/integration/`（53 个集成测试文件，含将原 133 KB 单文件 `workflow-simplification-fixes.test.ts` 在第 21/22 条测试边界无损拆分为 `workflow-simplification-fixes.test.ts` [21 条] 与 `workflow-recovery-fixes.test.ts` [12 条]，合计 **69 个正式测试文件、551 条用例**），彻底淘汰 `p1～p27` 流水号前缀；
   - `tests/acceptance/`：原 `reviews/` 下 16 个受门禁纳管脚本去掉 `202611xx-p*-` 日期与阶段前缀迁入 `tests/acceptance/*.acceptance.ts`；2 个真实模型诊断脚本迁入 `scripts/eval/{real-model-diagnostics,real-model-smoke}.ts`；7 个早期一次性探针（`20261103-p1-*`、`20261103-p2-04-*`、`20261104-p2-04-r01-review`、`20261104-p2-06-fix-review`，对应历史阶段验收结论均已纳入 P1/P2/P5 正式回归，未在本节单列逐条映射）移除并登记至 `check-docs.mjs` `LEGACY_REMOVED_TARGETS`，删除空的 `apps/backend/reviews/`。
2. **`apps/backend/scripts/` 拆分与 LPT 递归测试执行器**：
   - 拆分为 `scripts/verify/`（**6 个文件**：`accept-offline.mjs`、`acceptance-lib.mjs`、`acceptance.test.mjs`、`fs-guard.mjs`、`process-smoke.ts`、`run-tests.mjs`）与 `scripts/eval/`（**21 个文件**：19 个原 `scripts/` 脚本 + 2 个从 `reviews/` 迁入的真实模型诊断脚本）。
   - 新增 `run-tests.mjs` 与 `collectBackendTestFiles(..., { order: "lpt" })`：使用 Node 24 `node:test` 编程式 `run()` 按文件体积降序（LPT）调度进程池（规避 `node --test` CLI 内部按字母序重排导致的重文件长尾），并强制校验 `MIN_BACKEND_TEST_FILES = 69` 与 `MIN_BACKEND_TESTS = 551`。
   - `accept-offline.mjs` Stage C 非隔离验收池按历史耗时降序（LPT）入池（默认 6 并发，`p4-boundaries` 保持独立通道），输出统一收口至根 `test-results/backend-acceptance/`，原 `apps/backend/test-results/` 历史证据目录整体归并后移除。

### 6.5 Phase E（P3）：6 条仓库卫生护栏、方案归档与冷热三连跑终验（`941c968`，实施方离线自验）

1. **`scripts/check-repo-hygiene.mjs` 全量 6 条规则**：
   - `hygiene/root-allowlist`（Error）：已跟踪顶层目录仅允许 `apps`、`docs`、`scripts`、`tools`；
   - `hygiene/no-js-dts-pairs`（Error）：`apps/desktop/renderer/src/` 禁止 `.js + .d.ts` 配对（基线 0）；
   - `hygiene/test-naming`（Error）：`apps/backend/tests/` 禁止 `p\d+-` 或 `202\d{5}-` 文件名前缀；
   - `hygiene/no-legacy-refs`（Error）：代码、脚本与现行文档禁止残留 `prototypes/p0/.runtime`、`desk-preview`、`devDoc/`、`prototypes/` 硬编码（同步清理 `ART-GENERATION-GUIDE.md`、`electron/main.cjs` 与 `electron-executable.test.cjs` 中 4 处残留字面量）；
   - `hygiene/no-large-tracked-blobs`（Error）：禁止跟踪非资产白名单目录的 `> 2 MB` 文件；
   - `hygiene/file-size-budget`（Warning）：对 `> 100 KB` 的已跟踪源码单文件输出温和告警（当前 4 个文件告警，0 错误）。
2. **冷跑 1 次 + 热跑 2 次全链路实测（Node 24.22.2，离线模型与本地工具样例）**：
   > *说明：下述 3 轮门禁实测执行于 `gitHead = 4a6e982` + Phase E 文档/护栏未提交工作区改动（`apps/backend/` 源码与 `4a6e982` 完全一致；工作区改动随后提交为 `941c968`，提交后 `.git/` 实测 `181.58 MiB`）。*

| 验证轮次 / 指标 | 目标阈值 | 冷跑（清 `tsbuildinfo` + `compile-cache`） | 热跑第 1 轮 | 热跑第 2 轮 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `npm run verify:fast`（当前工作区改动 / `-- model` 单域） | ≤ 25 s | — | **1.3 s**（4/4）／**3.3 s**（6/6） | **1.4 s**（4/4）／**3.0 s**（6/6） | 通过 |
| `npm run verify:unit`（9 项全量单测与构建） | ≤ 60 s | — | **40.5 s**（后端 37.9 s） | **39.4 s**（后端 36.7 s） | 通过（9／9） |
| `npm run verify:gate`（9 项全量门禁，含 21 步验收 + 15 E2E） | ≤ 140 s | **130.9 s** | **125.1 s** | **125.8 s** | 通过（9／9） |
| └─ `accept-offline.mjs`（21／21 步） | ≤ 95 s | **89.9 s** | **84.8 s** | **85.1 s** | 通过（21／21） |
| └─ `desktop-e2e`（`run-e2e.cjs`，15／15 条） | ≤ 65 s | **40.9 s** | **40.3 s** | **40.7 s** | 通过（15／15） |

3. **终验硬指标核对表（实施方自验，离线范围）**：

| 验收维度 | 目标要求 | 实测结果 | 证据位置 |
| --- | --- | --- | --- |
| 仓库磁盘总占用 | ≤ 1.2 GB | **1.081 GiB（1.161 GB）** | 根目录全树实测 |
| `.git/` 体积与对象完整性 | ≤ 200 MB，`git fsck --full` 0 错误 | **181.48 MiB**（`941c968` 提交前）／**181.58 MiB**（`941c968` 提交后），`git fsck --full` 退出码 0 | `.git/` |
| 单次 `accept-offline` 产物大小与纯净度 | < 5 MB，`sourceUnchanged: true`，`realServiceCalls: 0`，`tmpRemoved: true` | 每个 run 运行目录 **1.00 MiB**（3 次均 `sourceUnchanged: true`、`realServiceCalls: 0`、`tmpRemoved: true`） | `test-results/backend-acceptance/p5-2026-11-22T05-27-17-893Z-828049f8`、`p5-2026-11-22T05-37-59-894Z-83abe7a1`、`p5-2026-11-22T05-45-19-258Z-e913a791` |
| 后端正式测试与交付自检 | 551／551（0 跳过/删减），交付单测全过 | 69 个测试文件 **551／551** 通过；`delivery-tests` **5／5** 通过 | `apps/backend/scripts/verify/run-tests.mjs`、`acceptance.test.mjs` |
| 后端评测辅助单测（独立脚本） | 通过 | **8／8** 通过（需 `--import tsx`，初版未接入主链，已于 §7.3 正式接入 `verify.mjs`） | `apps/backend/scripts/eval/*.test.mjs` |
| 桌面渲染器、桌面壳与跨端集成单测 | 0 跳过/删减 | 渲染器 ESM 单测（18 文件）**132／132**、桌面壳 CJS 单测（3 文件）**13／13**、跨端 `feed-integration` **3／3** | `apps/desktop/renderer/tests/`、`apps/desktop/tests/{unit,integration}/` |
| 桌面 Electron E2E 与孤儿进程 | 15／15 全过，0 孤儿 `electron.exe` | 连续 3 轮 **15／15** 全部通过（`complete: true`、`entryStable: true`），跑后 `electron.exe` 进程数 **0** | `test-results/desktop-e2e/e2e-2026-11-22T05-46-44-330Z-dc49c13a/gates.json` |
| 样式门禁、文档巡检与仓库卫生护栏 | 0 违规 / 0 错误 | `lint:styles` 28 个 CSS **0 违规**（豁免 387 ≤ 387）；`check-docs.mjs` 核心 13 份 + 归档 156 份 **0 错误、0 警告**；`check-repo-hygiene.mjs` 706 个跟踪文件、0 组 JS/声明配对、**0 错误**（6 条温和告警） | `scripts/check-docs.mjs`、`scripts/check-repo-hygiene.mjs` |

---

## 7. 终验独立复核与 B1～B4 补正记录（2026-11-22）

### 7.1 只读独立复核结论（`2f4fdd04-91a6-419d-89ec-e2e209ca6b3c`，针对 `941c968`）

独立只读复核逐项核验了目录结构（Wave 1～6）、6 条卫生护栏、红线（`workflow-simplification-fixes` + `workflow-recovery-fixes` 33 条用例及 286 行 `assert` 零删减、0 `skip`/`todo`/`only`、`git diff bc42816..HEAD -- apps/backend/src` 仅 8 行类型路径变更且零业务/默认值改动、`background-tools.acceptance.ts` 仅调整测试注入 `WAIT_MS`/`delays`）、三轮 `summary.json` / `gates.json` 原始报告、真实 `eval/*.test.mjs` 8/8 与 `.git/` `git fsck --full`：

- **功能与结构红线**：**0 项阻塞缺陷**（目录、红线、护栏实现与三轮运行证据实质内容全部成立）。
- **文档与证据真实性待补正项（4 项：`B1～B4`）与非阻塞观察项（11 项：`O1～O11`）**：
  - `B1`：本文 §6.2／§6.4 误写了不存在的 commit 哈希 `655640f`／`3884965`（真实哈希为 `2be894f` 与 `4a6e982`）。
  - `B2`：[conversation-performance-and-scene-images.md](../../specs/conversation-performance-and-scene-images.md)、[role-config-and-activity.md](../../specs/role-config-and-activity.md)、[tts-and-image-services.md](../../specs/tts-and-image-services.md)（及 [frontend-design-system.md](../../specs/frontend-design-system.md) L280 `tests/unit/design-tokens.test.cjs`）代码块与链接标签仍保留旧测试/E2E 命令或 `.js`/`.test.cjs` 显示名。
  - `B3`：[STATUS.md](../../STATUS.md) 历史章节仍引用早已轮转清理且写着 `apps/backend/test-results/` 的 2026-11-18～21 `p5-*` 路径，且下文“保留约 1.7 GiB 全部为引用目录”的表述易引起误解。
  - `B4`：本文 §4 标题写了“已于第 6 节全部完成”，而第 3 项（锁定中的 `.packaging*` 目录）尚未删除，仍作为非阻断告警保留。
  - 主要非阻塞观察项：`O1`（`tokens.json` L9 `"devDoc/..."` 及 `SCAN_ROOTS` 缺 `tools/`/`tokens.json`/`package.json`）、`O2`（`verify:fast` 升级条件措辞）、`O3`（`MIN_DELIVERY_TESTS=3` 低于实际 5 条）、`O4`（`LEGACY_REMOVED_PREFIXES` 仍含针对 `docs/archive/` 的 `prototypes/`）、`O6`/`O7`/`O8`（脏工作区 `gitHead=4a6e982`、`.git/` `181.58 MiB`、`eval` 证据路径、§2.3 目录树重写伪影）、`O9`（`apps/desktop/tests/e2e/` 实有 16 个文件，`relations-review-234.e2e.cjs` 为手动多模式对照脚本，有意未列入 `run-e2e.cjs` 15 条全自动 `SUITE`）。

### 7.2 补正实施与终验复跑（离线范围）

1. **补正与护栏加固**：
   - 修复 `B1～B4` 与 `O1～O4`、`O6～O9`：`docs/design/character-studio/tokens.json` 改用 `docs/specs/frontend-design-system.md` 并重跑 `npm run tokens` 确认 `character-tokens.css` 零漂移；`scripts/check-repo-hygiene.mjs` `SCAN_ROOTS` 纳入 `tools/`、`tokens.json`、`package.json`；`accept-offline.mjs` `MIN_DELIVERY_TESTS` 从 `3` 收紧为 `5`；清理全部 4 份 `docs/specs/` 文件内的过时命令与链接标签；修正 `STATUS.md` 与本文 `405` 中的 commit 哈希、计数（`fixtures/` 5 文件、`scripts/eval/` 21 文件）、运行目录口径说明与历史轮转标注。
   - **明确说明 `O5`/`O9`/`O10`/`O11`**：`O9` 中的 `relations-review-234.e2e.cjs` 为需传参分场景人工对比截图的交互复核脚本（`base`/`many`/`inner`），有意不加入 `run-e2e.cjs` 的 15 条自动化门禁；`O10` 中的 `background-tools.acceptance.ts` `WAIT_MS=1_500` 在 0.3～0.7s 本机 MCP 握手上留有 2x+ 余量且连续全过；`O11` 归档方案 `repo-optimization-plan.md` §3.1 保留原定稿计数口径作为历史基准，实际最终文件数以本记录 §6.4 为准。
2. **补正后实测结果（Node 24.22.2，离线范围）**：
   - `npm run tokens` + `cd apps/desktop/renderer && npm run check`：通过（`character-tokens.css` 同步、28 个 CSS 零违规、豁免 387、`tsc --noEmit` 0 错误）。
   - `node scripts/check-docs.mjs`：核心 13 份 + 归档 156 份，**0 错误、0 警告**；`node scripts/check-repo-hygiene.mjs`（含扩展后的 `SCAN_ROOTS`）：跟踪文件 706 个、0 组 JS/声明配对、**0 错误**（6 条温和告警）。
   - 后端交付与评测单测：`acceptance.test.mjs` **5／5** 通过、`scripts/eval/*.test.mjs`（`--import tsx`）**8／8** 通过。
   - `npm run verify:fast`：因 `accept-offline.mjs` 属于 `apps/backend/scripts/` 改动触发全量后端单测升级，**7／7** 全部通过（墙钟 **49.9 s**，含 551／551 后端单测 49.8 s + 132／132 渲染器单测 0.3 s + 类型/样式/文档/卫生检查）。
   - `npm run verify:gate`：**9／9** 全部通过，总墙钟 **125.7 s**（≤ 140 s）：
     - `accept-offline.mjs`：**84.2 s**（报告内部起止 **83.87 s** ≤ 95 s），**21／21** 步全过（`delivery-tests` **5／5**、`tests` **551／551** / 69 个测试文件、`sourceUnchanged=true`、`realServiceCalls=0`、`tmpRemoved=true`，运行目录 `test-results/backend-acceptance/p5-2026-11-22T11-51-54-373Z-9bc9f8bf/` 体积 **1.00 MiB**）；
     - `desktop-e2e`：**41.6 s**（`gates.json` 起止 **41.49 s** ≤ 65 s），**15／15** 全过（`complete=true`、`entryStable=true`，报告 `test-results/desktop-e2e/e2e-2026-11-22T11-53-18-527Z-92069f61/gates.json`），跑后孤儿 `electron.exe` **0**；
     - 仓库总占用 **1.083 GiB（1.162 GB）**（≤ 1.2 GB），`.git/` **181.58 MiB**（≤ 200 MB），`git fsck --full` 退出码 0。

### 7.3 治理专项三项细节收口（2026-11-22）

针对全面复核指出的 3 项非阻断小尾巴完成收口（本机自验，离线范围）：

1. **散落测试残留与 `.packaging*` 清理（`scripts/clean-artifacts.mjs`）**：
   - 在 `collectReviewBloat()` 增加对 `test-results/` 根及子根下未被文档引用的散落单文件清理规则（保留文档提及的 `p2-02/03/04*.log` 与 `role-style-final-n20.log`）。
   - 执行 `node scripts/clean-artifacts.mjs --apply --keep-runs 5`：清理 **313 个目标**，释放 **16.04 MiB**（此前被占用的 `.packaging/` 与 `.packaging-28948/` 已解除占用并随本轮一并删除，卫生巡检警告由 6 条降至 4 条）。
   - 清理后排除用户本地调试生成的数据目录（`apps/backend/.nowadays-desktop/`，59.78 MiB）仓库占用为 **1.067 GiB（1.146 GB）**（二进制与十进制均 ≤ 1.20 GB；含该本地运行目录为 **1.125 GiB / 1.208 GB**）。
2. **评测脚本单测接入 `verify.mjs` 与头部用法注释修正**：
   - `scripts/verify.mjs` 新增 `backendEvalTests()`，将 `apps/backend/scripts/eval/*.test.mjs`（**8／8**）正式接入 `fast`（含关键字匹配）、`unit`（10/10）与 `gate` 预检并行池。
   - 修正 `apps/backend/scripts/eval/` 下 `role-prompt-ablation.mjs`、`role-world-http-summary.mjs`、`role-world-http.mjs`、`score-role-dialogue.mjs`、`summarize-world-dialogue.mjs`、`verify-role-life-http.mjs` 共 6 处头部注释的脚本/输出路径为新目录结构。
3. **补全本地配置忽略规则**：根 `.gitignore` 增加 `/.claude/`。
4. **验证结果（Node 24.22.2，离线范围）**：
   - `node scripts/check-docs.mjs`：核心 13 份 + 归档 156 份，**0 错误、0 警告**；
   - `node scripts/check-repo-hygiene.mjs`：706 个跟踪文件、0 组 JS/声明配对、**0 错误、4 警告**（仅余 `file-size-budget`）；
   - `npm run verify:fast -- role`：**6／6** 通过（墙钟 **28.3 s**，含 `backend-eval-tests` 8／8 耗时 2.7 s、`backend-tests:7` 54／54 耗时 28.1 s）；
   - `npm run verify:unit`：**10／10** 通过（墙钟 **54.6 s** ≤ 60 s，含 `backend-eval-tests` 8／8、`backend-tests` 551／551 耗时 39.9 s、`renderer-tests` 132／132、`desktop-tests` 13／13、`feed-integration` 3／3）。

## 8. 验证入口与按改动选测

2026-12-14，`dev-front` 基于 `b676323` 的工作区，Windows x64、Node 24.22.2。第一、二阶段实施方离线自验，未做独立复核。使用本地模型和工具样例，两类验收目录的轮转均关闭，未执行历史产物清理。

### 8.1 入口与耗时项

- [调度器](../../../scripts/verify.mjs)和[计划](../../../scripts/verify-plan.mjs)共用一份步骤清单。预览列出选测原因和文件，运行后汇总失败及未执行项。`gate` 的后端 Skill 构建、类型和正式测试由离线验收执行一次。渲染器检查或构建失败时阻断 Electron，多个筛选条件取并集后只构建一次。选择入口见[协作指南](../../../AGENTS.md#环境与验证)。
- [Pi 工作区](../../../apps/pi-mcp/test/workspace.test.mjs)只模拟父进程时钟，保留 29,999 毫秒时真实子进程存活和 30,000 毫秒超时、退出断言。生产时限未变。本轮门禁中此用例 73 毫秒。
- [Windows 脱仓冒烟](../../../apps/desktop/tests/packaging/packaged-backend-smoke.test.cjs)随 `package:win` 在准备暂存后运行。已有暂存复核 1/1，50.6 秒。隔离目录缺暂存时以 `PACKAGED_STAGING_MISSING` 失败。未重打便携包，未验干净 Windows。

### 8.2 选测回放

用当前 156 份后端正式测试对照 `b676323` 的旧规则与[新规则](../../../scripts/verify-backend.mjs)。结果来自静态选择，不推算等比例耗时收益。

| 样本 | 旧规则 | 新规则 |
| --- | --- | --- |
| 324 个后端 TypeScript 源文件逐个模拟修改 | 268 个触发全量 | 157 个触发全量 |
| 语法树另查 784 处正式测试直接引用 | 33 个源文件会漏选直接引用它的测试 | 此样本漏选 0 |
| 最近 30 个第一父链提交中涉及后端源码的 20 个 | 20 个触发全量 | 15 个全量，4 个选 7 份，1 个选 14 份 |

对照本机保留的 5 份历史后端正式测试失败报告，有后端源码修改的 4 份均升级全量，覆盖当时失败的文件。另 1 份没有后端源码修改，日志含临时目录权限错误，工作区快速检查不触发后端。直接引用无法覆盖所有间接调用，跨包和交付仍要按范围验收。

### 8.3 运行记录

- 归档后复验 `fast` 8/8，4.3 秒（本轮改动未命中后端源码）。`npm run verify:fast -- model-protocols` 只选择 1 份后端测试，24/24，含类型检查共 8.7 秒。见 `fast-final.log` 和 `fast-model-protocols.log`。

- 首次完整门禁 11/12，Electron 33/37。沙箱拒绝 Windows 进程树回收，宿主单项复跑通过。另对齐模型草稿的完整回复与识图状态，等立绘微动作、图片解码和主题切换落定再采样，保留位置全等和像素差小于 1% 的断言。相关 5 项合跑 5/5，报告 `partial=true`、`complete=false`。
- 后端离线验收 21/21，正式测试 1,254/1,254，156 份文件只跑一轮。源码一致，临时目录已回收，真实服务调用 0。调度 8/8、评测工具 8/8、渲染器 397/397、桌面壳 50/50、跨端集成 4/4、Pi 28/28。常规回归 `unit` 另核对计划与调度顺序，未重复执行全套。
- 宿主会话复跑 `node scripts/verify.mjs gate` 12/12，墙钟 245.9 秒。渲染器构建一次，Electron 37/37 个不同执行项，`complete=true`、`entryStable=true`。对应后端目录 `p5-2026-12-14T01-32-53-694Z-ce049952`，Electron 目录 `e2e-2026-12-14T01-34-58-804Z-8d6ce5fb`。
- 本机证据保存在 `test-results/verify-flow-20261214/`。选测回放见 `selection-replay.json` 和 `failures-replay.json`，门禁见 `gate.log` 和 `gate-host.log`，Windows 专项见 `packaged.log` 和 `packaged-missing.log`。

## 9. 测试流程复核与清理

2026-12-14，`dev-front` 工作区，基于 `b676323`。本轮为同一实施方的新一轮检查，未做独立复核。自动轮转在本机门禁中关闭，轮转和删除逻辑另用隔离仓库验证。

### 9.1 前两阶段复核

- 原有调度测试 8/8。增加故障样例后，复现了修改验收测试却只启动正式套件、常规回归缺少验收脚本检查，以及后端验收失败仍启动 Electron 的问题。补修后调度测试 9/9，`fast -- acceptance.test.mjs` 只选中对应脚本。抽取 HTTP 夹具前实际运行 `unit` 14/14，96.7 秒。
- 用抽取后的代码重新回放 324 个后端源文件和最近 30 个第一父链提交。直接引用共 776 处，静态检查未发现漏选，157 个源文件会升级全量。20 个含后端源码的提交中 15 个升级全量。间接调用仍靠业务映射及完整门禁验证。

### 9.2 用例与夹具

[HTTP 夹具](../../../apps/backend/tests/fixtures/fixture-http.ts)统一 12 份集成测试的本机服务启动、JSON 请求和错误字段提取。保留配置停机、模拟故障、重启及释放顺序。首次合并时，3 条严格断言发现错误对象多返回了消息字段，原有表单请求也缺原文。修正夹具后类型检查通过。两条同名用例分别标明角色和资源，仍独立覆盖 `role_deletions`、`resource_deletions` 的故障恢复。

修改前和修正后都通过 114/114，逐条核对标题仅两条改名。源代码中 113 处测试注册的选项和回调逐字一致，其中一处按不同故障点多次执行。12 份测试和新增夹具合计净减少 340 行。

### 9.3 产物与保留

- [手工清理](../../../scripts/clean-artifacts.mjs)与后端、Electron 自动轮转共用[保留规则](../../../scripts/artifact-policy.mjs)。4 项隔离仓库测试覆盖两种报告、完整与定向分开保留、文档路径和运行编号、失败与缺件、缓存状态、摘要变化、联接点、越界和 HTML 证据。日常用法见[测试指南](../../specs/testing.md#6-报告清理与交付)。
- 旧预览 8,027 项、14.20 GiB。新预览 18 项，含 12 份历史成功报告和 6 个独立 npm 缓存子目录。只按已核对摘要执行 `--cache-only`，处理 `npm-cache`、`a1-npm-cache`、`phase1b-npm-cache` 下各自的 `_cacache` 和 `_npx`。按删除前文件大小合计 610,141,422 字节，约 581.88 MiB。再次预览缓存候选 0 项。
- 25 份原文档引用文件和 17 份 npm 成功日志在清理前后哈希一致。12 份失败现场、12 份旧成功报告全部保留。未清理无法归类的产物、打包目录或用户数据。

### 9.4 本轮自验

- 后端验收 21/21，正式测试 1,254/1,254。本轮清单 584 份文件复算哈希一致，临时目录已回收，真实服务调用 0。和第 8 节全量报告对照，校正两条改名后，测试标题及重复次数一致。报告目录 `p5-2026-12-14T02-02-38-450Z-3c4e2197`。
- `gate` 当次 11/12，Electron 31/37。取消任务日志显示页面处于隐藏状态且未发出轮询，其他场景在分区切换或焦点交接时超时。为 6 处需要前台交互的脚本共用[窗口准备逻辑](../../../apps/desktop/tests/helpers/config-page-controls.cjs)，导入导出测试单独保持测试窗口的动画和计时。第一次整套复跑 36/37，前述 6 场景均通过，另有服饰测试误取加载占位卡的空文本。等可编辑服饰卡片出现后再查原有穿着断言，未放宽阈值或延长超时。
- 第二次按原并发运行 `node scripts/verify.mjs e2e` 37/37，含准备共 123.8 秒，报告目录 `e2e-2026-12-14T02-11-39-719Z-8e9b7354`。三轮 Electron 的 37 个执行项、并发配置及渲染器入口哈希一致，最终 `complete=true`、`entryStable=true`。仅修正测试，未重跑其余已通过的门禁项。

本机日志在 `test-results/test-slimming-34-20261214/`，含 `unit-review.log`、`http-before.log`、`http-after-fixed.log`、`test-body-check.json`、`selection-replay.json`、`preview.json`、`cache-audit-before.json`、`cache-audit-after.json`、`gate-review.log`、`e2e-foreground.log`、`e2e-final.log` 及 `review-check.json`。

### 9.5 截图路径复核

清理前后对照的 25 份文件在清理时哈希一致。之后多次 Electron 验证仍按原规则写入固定目录，复查 25 份样本时发现 `frontend-refinement-stage4/daylight-boot-1280x800.png` 的哈希变化。检查 `test-results` 中的 PNG、Git 已跟踪 PNG 和该路径历史，未找到清理前同哈希副本。现存文件是后续测试样本，详见[原记录补记](../02-desktop-ui-and-relations/frontend-refinement-v2.md)。

[Electron 调度](../../../apps/desktop/tests/helpers/run-e2e.cjs)改为向用例传递本次运行编号，[测试路径](../../../apps/desktop/tests/helpers/paths.cjs)校验编号后把截图和页面报告与 `gates.json` 放在同一批次。路径补修后，调度与清理测试 14/14。再跑整套 Electron 37/37，报告目录 `e2e-2026-12-14T02-16-48-599Z-a141f08c`。146 份输出含 16 张启动截图，抽查的 56 个旧文件在这轮验证前后哈希均未变。核对记录见 `paths-before.json`、`paths-after.json`、`isolated-artifacts.json` 和 `e2e-output-isolation.log`。

## 10. 增量选测与桌面测试稳定性

2026-12-14，`dev-front` 工作区，基于 `b676323`。记录为实施方自验和复查，未做独立复核。本机日志目录为 `test-results/test-slimming-56-20261214/`。

### 10.1 改动前的完整复查

先跑 `node scripts/verify.mjs gate`，12/12，251.6 秒。后端 `p5-2026-12-14T02-27-09-598Z-2a9b1037` 通过 21/21，复算 584 个输入摘要相符，1,254 条测试标题和上轮一致，真实服务调用 0。Electron `e2e-2026-12-14T02-29-20-441Z-cf58939f` 通过 37/37，入口哈希与上轮一致，生成 146 份输出，抽查 56 份旧证据未变。默认保留规则轮转 2 份后端和 10 份 Electron 历史成功报告，编号见 `baseline-audit.json`。后续各轮关闭轮转。

### 10.2 第五阶段

[增量输入](../../../scripts/verify-inputs.mjs)按实际内容区分修改、删除、改名、未跟踪与撤销，沿用[选测计划](../../../scripts/verify-plan.mjs)与后端业务映射。指定 `apps/backend/src/model/protocols.ts` 实跑 20 份关联文件，153/153，含类型检查 12.4 秒。指定 `apps/desktop/renderer/src/components/model/model-picker.ts` 仅触发仓库和渲染器检查，9.6 秒。单次样例见 `phase5-model.log` 和 `phase5-renderer.log`。

隔离仓库复核了基线丢失、损坏、依赖及选测规则变化、运行中修改、预览、局部检查和失败保护。首次入口测试发现临时仓库遗漏了项目的 `.tools/` 忽略规则，将编译缓存识别为新增文件。对齐临时仓库后调度、清理及窗口辅助测试 21/21，见 `phase56-review-fixed.log`。

### 10.3 第六阶段

9 个脚本复用[窗口会话](../../../apps/desktop/tests/helpers/config-session.cjs)，覆盖设置、启动和工作流，含复用媒体页脚本的设置行为专项。连接、命令、异步等待有界，断开时释放待处理请求。切换分区、纸笺和主题时按页面状态等待，保留动效抽样、延迟探测、像素与焦点断言。未增加自动复跑。

从 `e2e-2026-12-14T02-04-45-796Z-b0816d63` 用 `e2e --failed` 精确复跑 6 个失败项，6/6，含构建 35.7 秒。新报告 `e2e-2026-12-14T02-38-26-952Z-eb5e8ccf` 标明来源、`partial=true`、`complete=false`。另在真实离线窗口注入 80 毫秒不返回的条件，进程按预期以 1 退出。复查 `phase6-probe.log` 及 `test-results/desktop-e2e/manual/artifacts/failures/phase6-probe-20261214/`，获得阶段、焦点、可见性、模型分区与可解码的 1280×800 窗口截图。

### 10.4 并发回归与补修

改动后第一次 `gate` 为 11/12，264.1 秒。后端 `p5-2026-12-14T02-43-34-896Z-92e23b0c` 通过 21/21，Electron `e2e-2026-12-14T02-45-43-068Z-20b11378` 为 33/37。确认没有生成通过基线。原始日志及复算见 `final-gate.log`、`final-audit.json`。

- 冷启动业务已挂载但只采到 1 帧，诊断页在解除数据库占用后等待启动封面消失超时。两条原生启动路径共用测试窗口的后台绘制设置，将采样间隔从 60 毫秒缩至 10 毫秒，保留原生显示、隐藏、托盘、首屏 300 毫秒和动效断言。
- 群聊演出窗口求值超时，先确认窗口可见且获得焦点再开始操作。分享定位超时的现场中，目标消息已显示且焦点在消息卡片。改为跳转前监听焦点交接，只记录带有 `data-located` 和指定消息编号的节点，随后要求该节点仍可见并持有焦点。该项、角色往来和设置行为均复用媒体页的窗口会话。
- 复跑原 4 个失败项 4/4，含构建 24.8 秒，冷启动采样 27 帧，其中翻页 16 帧。记录见 `phase6-repair.log` 和 `e2e-2026-12-14T02-50-12-621Z-ce3410ed`。另检查 12 组入口预览及异常参数，见 `cli-audit.json`。

第二次 `gate` 11/12，250.9 秒。后端 `p5-2026-12-14T02-51-07-698Z-59cc3506` 仍为 21/21。Electron `e2e-2026-12-14T02-53-17-480Z-56a1971d` 为 35/37。诊断、群聊与跨页分享通过。冷启动恢复了翻页采样，但多个进程同时启动时挂载耗时 300.4 毫秒，未达到 300 毫秒以内的要求。媒体页在等待昼夜过渡的两层动画时超时。复算见 `verified-audit.json`。

[调度器](../../../apps/desktop/tests/helpers/run-e2e.cjs)先单独计时首个冷启动会话，收到测量结束信号后释放其他队列，原测试仍占一个槽位并继续验证四个会话。提前退出保留失败并放行其他测试。媒体页在点击前注册逐帧观测，两层同时运行才暂停到 220 毫秒取样。首次复跑两项中，媒体通过、冷启动挂载 239 毫秒，随后发行渠道检查发现本机设置的离线响应缺少代理配置。见 `e2e-2026-12-14T02-56-27-323Z-b45fe228`。补齐代理与向量检索样例，等两组配置读取后再查发行版显示。复跑 2/2，含构建 24.9 秒，挂载 227.8 毫秒，见 `e2e-2026-12-14T02-58-01-126Z-46f10ae3`。调度等测试 22/22。

第三次 `gate` 11/12，248.5 秒。后端 `p5-2026-12-14T02-58-53-868Z-05eb17b1` 通过 21/21。Electron `e2e-2026-12-14T03-01-02-638Z-caca65a6` 通过 36/37，冷启动挂载 235.5 毫秒。1440 像素宽度下，首页引导展开时箭头纵坐标偏差约 0.007 像素。改为在视口切换和按键释放后等字体与控件有限动画落定，每个状态取一次坐标，保留三档宽度下开合前后位置、尺寸严格相等的断言。原失败项复跑 1/1，见 `e2e-2026-12-14T03-04-22-318Z-f13c4324`、`accepted-audit.json` 和 `home-repair.log`。

### 10.5 最终自验

- 完整离线门禁 12/12，264.2 秒。与改动前单次 251.6 秒相比多 12.6 秒。开发中的定向选测可减少等待，未观察到全套提速。调度及辅助测试 22/22，评测工具 8/8、渲染器 397/397、桌面壳 50/50、跨端 4/4、Pi 28/28。
- 后端 `p5-2026-12-14T03-04-53-454Z-7c597515` 通过 21/21，正式测试 1,254/1,254，标题及重复次数和改动前一致。复算 584 项哈希无差异，临时目录已回收，真实服务调用 0。
- Electron `e2e-2026-12-14T03-07-08-411Z-3222e67b` 通过 37/37，入口稳定、完整清单和 37 份日志均已核对。冷启动挂载 186.5 毫秒，首个测试启动 1,153 毫秒后其他进程启动。普通并发池仍为 3，未自动重试。新生成 146 份输出，56 份旧证据哈希未变。
- 代码、测试与相关输入 1,115 个路径记录在本次门禁前后一致。证据见 `delivery-gate.log`、`delivery-before.json`、`delivery-after.json`、`delivery-audit.json`。成功后 `fast --since-pass --plan` 首次预览 0 个变化，见 `delta-empty.log`。只有本轮最终版本的一次完整通过记录，后续持续观察偶发失败。

## 11. 慢测试治理与验证报告

2026-12-14，`dev-front` 工作区，基于 `b676323`。实施方离线自验和复查，待独立复核。各轮关闭后端及 Electron 证据轮转，日志目录为 `test-results/test-slimming-78-20261214/`。

### 11.1 第五、六阶段复查

- 改动前 1,115 个输入路径记录与第 10 节末轮一致。`fast --since-pass --plan` 预览零变化，随后完整门禁 12/12，266.5 秒。后端 `p5-2026-12-14T03-13-49-007Z-f4aa936d` 通过 21/21，1,254 个正式测试标题及重复次数一致，584 个输入摘要复算相符。Electron `e2e-2026-12-14T03-16-07-872Z-69b05185` 通过 37/37。见 `review-audit.json`。
- 仅改验证入口的测试脚本时，[增量选测](../../../scripts/verify-inputs.mjs)只跑仓库与验证脚本检查。生产选测逻辑变化仍扩大为全部快速测试。隔离仓库覆盖了基线损坏、输入变化和失败保护。
- 使用全套报告副本移除一条结果并同步缩小所选数，复现了残缺报告仍能启动失败复跑的问题。[复跑入口](../../../apps/desktop/tests/helpers/run-e2e.cjs)现核对起止时间、完整标记、当轮预期规模、实收数量和入口稳定标记。历史全套和定向报告分别准确选出 4 项和 1 项。见 `review-fixes.log`、`phase8-cli.json`。

### 11.2 第七阶段

- [崩溃恢复验收](../../../apps/backend/tests/acceptance/recovery-remaining.acceptance.ts)仍与其他矩阵隔离。11 个强杀点分批运行，每批最多两个，使用独立进程、工具及应用根目录。全部收尾后再验事务回滚和同库双写。保留原始报告顺序，设 `ACCEPT_REVIEW_CONCURRENCY=1` 可串行对照。两次专项核实了 11 个不同进程、11 个不同根目录和原 14 个验收编号。串行 21.1 秒，两两并行 13.6 秒。
- [后台工具验收](../../../apps/backend/tests/acceptance/background-tools.acceptance.ts)保留 1,500 毫秒前台窗口。慢工具等实际进入后台再返回，晚到结果等调度空闲。四轮逐一核实后台、前台交替，事件与模式一致、结果只保存一次且只计量一次。两轮专项均约 13.4 秒。见 `phase7-probe-audit.json` 与 `phase7-serial-audit.json`。
- 用 6 轮成功记录模拟提前启动两个耗时较长的 Electron 用例，预计只缩短 0.2～1.4 秒，保留原顺序与并发度。见 `phase7-orders.json`。

### 11.3 第八阶段

[验证报告](../../../scripts/verify-report.mjs)逐轮保存范围、原因、结果、墙钟与子项累计时间，按本轮启动事件关联后端和 Electron 报告。运行 `node scripts/verify.mjs report` 或加 `--json` 查看近期记录。当前识别同组同名用例，语义重叠仍需人工判断。只对稳定输入和同一组选测结果提示波动，跳过、缺项、复跑及同名歧义都不作波动依据。

[报告测试](../../../scripts/verify-report.test.mjs)覆盖 Node 24 spec 与 TAP、失败重印、未执行项、破损报告、来源和波动判别。实际用同一临时脚本控制一条测试先失败再通过，确认只提示该项且不复制错误堆栈。见 `phase8-controlled-failure.json`、`review-report-replay.json`。只读命令未增写报告或推进增量基线。

### 11.4 门禁发现与补修

首次门禁 11/12，251.3 秒。后端 `p5-2026-12-14T03-29-39-494Z-3949cc82` 通过 21/21，Electron `e2e-2026-12-14T03-31-41-792Z-fa5efa02` 通过 36/37。报告准确列出 `theme-transition.e2e.cjs`，失败没有更新基线。见 `delivery-audit.json` 和 `delivery-metrics.json`。

[昼夜过渡测试](../../../apps/desktop/tests/e2e/theme-transition.e2e.cjs)切到 720×540 后立即点击，首帧尚未采样过渡已结束。页面在收到窗口尺寸变化时会主动结束羽化。现先确认目标尺寸和像素比连续两帧稳定，再点击计时。首次复跑 `e2e-2026-12-14T03-37-27-066Z-ce31bf8d` 暴露了原生 150% 下模拟 100% 和 125% 的像素比单精度换算尾差。改用单精度比较后，`e2e-2026-12-14T03-38-11-006Z-54496ec1` 复跑 1/1，窄窗昼夜往返分别采到 96、95 帧。原时限、系统边框配色和动画断言均保留。见 `theme-resize-theme.json`。

### 11.5 最终自验

- 再跑 `node scripts/verify.mjs gate`，12/12，墙钟 266.7 秒。根报告 `test-results/verify/runs/2026-12-14T03-43-12-994Z-8826e86d.json` 的 9 组计数与原始结果相符，调度及辅助测试 26/26，后端交付脚本 5/5，评测工具 8/8，桌面壳 50/50，渲染器 397/397，跨端 4/4，Pi 28/28。
- 后端 `p5-2026-12-14T03-38-46-715Z-fbfc3469` 通过 21/21，1,254 个正式测试标题和 81 个验收场景编号与改动前一致。复算 584 份输入摘要无差异，临时目录已回收，真实服务调用 0。
- Electron `e2e-2026-12-14T03-41-01-379Z-c93769d4` 通过 37/37。并发池 3，未重试，渲染器入口哈希与改动前一致。17 组过渡测量均已清理，窄窗两个方向为 503 和 445 毫秒。37 份日志齐全，生成 146 份输出，56 份旧证据摘要一致。
- 完整门禁下，崩溃恢复 22.5 → 14.8 秒，后台工具 18.8 → 15.3 秒。同期后端正式测试 66.7 → 72.4 秒，Electron 127.2 → 131.7 秒，整套 266.5 → 266.7 秒。单轮对照只能说明两个专项耗时下降，整套收益仍待观察。
- 1,117 个相关输入在最终门禁前后一致，紧接着增量预览零变化。见 `verified-gate.log`、`verified-audit.json`、`verified-metrics.json`、`verified-gate-theme.json` 和 `verified-incremental.log`。

### 11.6 测试规范与提交前复查

将选测、用例分层、失败处理及交付证据统一整理到[测试与验收规范](../../specs/testing.md)。核对待提交的 57 个测试相关路径，内容和移除记录与第 11.5 节门禁输入一致。仅导出 Git 暂存文件复查时，发现 29 处本机测试产物链接、一处未入库草稿链接和一处外部工程绝对路径。改为记录证据目录、文件名或外部仓库相对路径，保留原始结果和文档检查规则。复查日志见 `spec-index-final-check-docs.mjs.log` 和 `spec-index-final-check-repo-hygiene.mjs.log`。


