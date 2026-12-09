# 297 296 补修独立复验问题修复

2026-11-13。按 [283 第 16 节](./workflow-simplification-independent-review.md#16-296-补修独立复验) 修复在途记忆整理导致删除与全局删除队列一直等待的问题。296 的两项原问题在该轮复验中通过。本文为实现方自验记录，复验仍由独立复核确认。283 第 17 节复验后的补修见 [298](./pending-work-after-deletion-failure-fixes.md)。

## 1. 修复内容

- **统一删除期限**：删除收尾把「已领取的后台调用释放」与「记忆整理队列空闲」放在同一个期限里计算。已启动的整理仍有机会完成；超过期限返回 409 `ROLE_BUSY`，保留角色、活动状态与记忆队列，删除保护与全局删除队列随本次请求结束释放。
- **记忆入口停止接收新任务**：删除收尾期间记忆运行时不再接受新的整理入队；手动整理接口同时返回 409 `ROLE_DELETING`。已开始的整批调用照常结算。
- **超时后可继续使用与重试**：超时后 `isDeleting` 清除，角色可以继续使用整理入口；另一个角色的删除在本次请求结束后立即推进；记忆结算后再删除同一角色成功。
- 删除等待期限支持 `roleDeletionWaitMs` 配置（默认 15 秒），便于离线复验缩短等待。

## 2. 变更文件

- 后端：`bootstrap/app.ts`（统一期限、记忆空闲等待与配置项）、`memory-runtime.ts`（删除期拒绝新入队）、`resource-service.ts`（按角色等待已领取调用，沿用上一轮）。
- 测试：`tests/p18-278-review-fixes.test.ts` 新增「在途记忆整理超过删除期限」用例。

## 3. 验证

| 项目 | 命令／范围 | 结果 |
| --- | --- | --- |
| 后端类型检查 | `npx -y node@24 node_modules/typescript/bin/tsc --noEmit` | 通过 |
| 后端全量测试 | `--import tsx --test --test-concurrency=8 tests/*.test.ts` | 388／388 |
| 后端离线验收 | `npx -y node@24 scripts/accept-offline.mjs` | 21／21 步全绿，`realServiceCalls=0` |
| 渲染端类型检查／构建 | `apps/desktop/renderer` | 通过 |
| 桌面逻辑测试 | `desktop/desk-preview && node --test tests/*.test.cjs` | 115／115 |

验收报告：`apps/backend/test-results/p5-2026-11-13T01-24-23-935Z-f4da032c/summary.json`。

新增用例覆盖：

1. 记忆整理挂起时删除在 500 毫秒期限后返回 409 `ROLE_BUSY`，角色保持停止。
2. 同一时间排队的另一角色删除随后返回 200，不被前一次超时阻塞。
3. 超时后删除保护解除，同角色可以继续提交手动整理；释放记忆后重试删除成功。

## 4. 交接边界

- 本文为实现方自验；保留与清理两条历史路径、真实记忆模型与 Electron 删除入口仍需按 283 第 16 节复验。
- 278 §5 的草稿生图、未保存录音试听、设置导航收敛与 §4 的跨页返回、重连等待原因仍待实施或联调。
