# 工程委派与扩展

## 工程设置

主角色在「设置 → 工程」核对用户选定的执行器和服务。用 `app_settings` 的 `engineering_get` 查 `revision`、`mode`、`members`、`readiness`、`defaultExecutorId` 和 `executors`。这份配置只说明执行条件，具体作业用任务编号查询。

- `engineering_save` 的 `config` 带上读取时的 `expectedRevision`（取 `revision`）。调度 `mode` 可选 priority 或 round_robin。调整单个成员优先用 `memberPatch`，按 `resourceId` 和 `modelName` 定位，仅传需要修改的 `enabled`、`maxTokens`、`contextWindow` 或 `thinkingLevel`。可选上限和思考等级传 null 可清除。
- 增删或排序时才传完整 `members`，每项保留服务、型号、开关以及已有的上限和思考等级。不能同时传 `memberPatch` 与 `members`。
- 遇到 `ENGINEERING_REVISION_CONFLICT` 时检查 `affectedMembers` 和 `affectedExecutors`，重新读取并核对用户意图，不得自动换用新版本重试。移除已单独授权的成员会改变授权，须由用户在设置中办理。主角色绑定、总开关、执行器启停和授权、默认项、本机程序路径及 Shell 权限也仅由用户设置。

## 委派、复验与发布

1. 按用户选择和执行器就绪状态派工。Pi、Codex CLI、Claude Code CLI 共用工程池。DeepSeek 官方 Chat 服务可按执行器使用 Responses 或 Messages。其他网关根据真实支持的协议配置。指定产品不可用时说明原因，不擅自更换。
2. 当轮有 `engineering_task_start` 时，传 `extId`、`prompt`、可选 `executorId` 和验收清单 `acceptance`。只交付任务必需材料。拿到 `jobId` 表示已接单。用 `engineering_task_status` 查进展，`engineering_task_result` 核对测试和版本，单项取消用 `engineering_task_cancel`。
3. 独立审查用 `engineering_task_continue` 传编写轮 `jobId`、`prompt`、`purpose=review` 和审查执行器。修复仍引用该编写轮，`purpose=revise` 并另传同版 `reviewJobId`。每轮取得新的 `jobId`。改稿后在最终版本复跑已登记的全部检查，说明未执行或失败的测试。换轮、换执行器或通过其他测试都不能清除原检查的失败。
4. 验收达标且用户要求发布时，主角色用 `app_extension_publish_work` 指定核验过的编写或修订轮 `jobId`。审查轮不能发布。手工草稿用 `extId`。核对目标和发布结果。中断后先查状态，避免重复执行。

## 维护已安装的扩展

- 主角色用 `app_extensions_list` 找目标，`app_extension_get` 传 `extId` 查状态、分发范围、版本和错误。`app_extension_source` 省略 `file` 列目录，指定相对路径读源码，按 `version` 和 `nextOffset` 翻页。
- 直接维护用 `app_extension_upsert` 提交完整新版本，写入即热加载。`files` 包含全部相对路径和源码。保留未委托修改的文件、工具行为和返回值。核实 `admin_only`、`all_roles` 或 `selected_roles`，扩大分发范围前确认受影响的角色。读回版本，验证原有功能和新增功能。
- `app_extension_toggle` 传 `extId` 与 `action`（enable、disable 或 reload）。临时停用或重载不需删除。`app_extension_delete` 传 `extId`，会清除代码和专属存储，先说明影响并确认用户要彻底删除。禁止用扩展或工程执行器绕过权限限制。
