# 角色独立浏览器与 MCP 配置

## 2026-12-14 实施范围

依据 [DL-266～268](../../digital-life-direction-decisions.md) 接入角色浏览器。原先只预留运行目录，MCP 新建和详情都可手填命令。现由资源服务登记内置项并沿用任务授权，内置工具使用 Node 24 WebSocket、CDP 和本机 Chrome 或 Edge。普通 MCP 继续支持 JSON、后台和主角色导入。未增加 npm 依赖。

- [资源配置与窗口协议](../../specs/role-config-and-activity.md)覆盖独立路径、手动登录和运行时回收。[网络约束](../../specs/outbound-network.md)覆盖请求、重定向、地址校验和代理路由。
- [阅读与图片](../../specs/storage-memory-and-autonomy.md)沿用送达证据和工具图片续轮。短编号只对应当前文档可见控件，正文按 UTF-16 偏移续读。页面受阻提示停止重试。敏感操作边界由工具描述、系统 Skill 引导和典型控件拦截共同约束，不能识别任意网站的业务含义。
- [桌面设置](../../specs/frontend-design-system.md)沿用服务目录、详情和紧凑纸笺。清空路径后保存恢复检测。登录按角色刷新，角色级启停仍在角色配置。
- [集成测试](../../../apps/backend/tests/integration/managed-browser.test.ts)使用原生 WebSocket 连接离线 CDP 服务，配合临时角色库、本机页面和脚本模型。[安全测试](../../../apps/backend/tests/unit/browser-security.test.ts)覆盖非公网协议和地址、越界转发、代理隧道、路径与真实子进程树回收。

## 开发自验

Windows、仓库 Node 24.22.2、dev-front 工作区。自验不替代独立复核。

- 首轮后端类型检查发现启动器选项和 HTTP 头部类型不匹配，已修正。夹具初跑暴露节点引用被夹具重建、分页预期忽略段落边界和异步关闭等待条件错误，修正后专项目标 8/8 通过。
- Electron 首轮 `e2e-2026-12-14T12-29-51-820Z-3c85b264` 通过 3/5。内置项使目录不再为空，真实后端用例改验默认关闭与管理入口。设置工作区用例补齐 Enter 输入事件的回车字符。按编号复跑 `e2e-2026-12-14T12-31-32-246Z-9d29a2be` 通过 2/2。该用例用模拟后端覆盖昼夜 1440×840、1280×800、720×540 操作横向可达、键盘打开路径纸笺、保存与清空、登录互斥和恢复。
- 实施中 `verify.mjs fast` 运行 `2026-12-14T12-34-43-492Z-c65e9908` 9/9，后端 1,306 测、渲染器 408 测。其后追加进程树和断连保护。
- 额外使用独立临时目录做本机 Chrome 无头冒烟。已发现程序、连接 CDP 并收到下载禁令确认，后续 GPU 子进程访问被拒，页面崩溃。禁用 GPU 的测试仍失败，临时目录可释放。证据在 `test-results/browser-smoke-debug2.log`、`test-results/browser-chrome-cpu.log`。未关闭浏览器沙箱。Chrome 完整网页操作、真实可见窗口关窗继承 Cookie、Edge、macOS/Linux、真实代理与真实模型仍需联调。

## 冻结代码后的离线验收

基于 `f29dde791bd1a6e4e785cf38bd6fea698e36319f` 的工作区，运行 `node scripts/verify.mjs gate`。报告 `test-results/verify/runs/2026-12-14T12-44-39-563Z-fb366530.json`，278.3 秒，12 步通过 11 步。

| 验证 | 结果 |
| --- | --- |
| 后端离线验收 | `p5-2026-12-14T12-40-11-307Z-e17ab5ee` 21/21，正式测试 1,307/1,307，包含依赖方向、值图和含类型图无环，真实服务调用 0 |
| 桌面与工程 | 渲染器 check、test 408/408、build 通过，lint:ui 0 违规 0 提示。桌面壳 51/51、跨端 5/5、Pi 28/28、调度 27/27、评测工具 8/8 |
| Electron | `e2e-2026-12-14T12-42-23-882Z-5bab401b` 36/37。设置工作区、自动重读、绑定恢复、设置复核、真实后端工作流五项均通过 |
| 失败项复跑 | `node scripts/verify.mjs e2e --failed e2e-2026-12-14T12-42-23-882Z-5bab401b`，报告 `e2e-2026-12-14T12-44-50-421Z-be518d4e`，0/1，18.7 秒 |

两轮 `managed-backend-shutdown` 的活动退出及重启取证通过，模拟后端挂起时由桌面调用 Windows `taskkill /T /F` 返回拒绝访问，未产生所需的 `backend_taskkill_complete`。保留原断言，完整门禁未通过。新增浏览器启动器的真实 Node 子孙进程回收测试走独占 Job，已单独通过。尚需在允许桌面强退的 Windows 环境复验及独立复核。

## 2026-12-14 宿主机独立复核

本窗口在正常宿主机环境逐文件审阅新增与改动的前后端代码、安全边界（本机代理连接层防 DNS 重绑定 SSRF、可执行文件魔数与防链接校验、CDP 下载禁令、隔离世界短编号交互与可见登录窗口互斥）及 MCP 页面精简结果，未发现阻断性缺陷。

- **常规与离线验证**：`node scripts/check-docs.mjs` 通过（核心 20 份、归档 182 份，0 错 0 警）；`node scripts/verify.mjs fast` 9/9 通过（报告 `2026-12-14T12-50-01-549Z-695dc780.json`，含后端类型检查、1,307/1,307 后端正式测试与架构边界、渲染器 `check`/`lint:ui` 0 违规/408 测与桌面壳测试；仓库卫生 0 错，保留 2 项既有体积警告及 `settings-workspace.e2e.cjs` 100.2 KB 提示）。
- **宿主机 Electron 定向复核**：`node scripts/verify.mjs e2e --filter settings-workspace --filter managed-backend-shutdown --filter workflow-real-backend-chain` 3/3 全通过（报告 `2026-12-14T12-53-32-483Z-90b45062.json`），其中沙箱内受阻的 `managed-backend-shutdown.e2e.cjs` 在宿主机正常通过（14.8s）。
- **宿主机真实 Chrome 无头冒烟**：脱离沙箱后使用本机 `C:\Program Files\Google\Chrome\Application\chrome.exe` 连接临时本地测试页，完整跑通 `browser_open` → `browser_read`（提取 `@e1`/`@e2`）→ `browser_act`（输入与点击更新 DOM）→ `browser_screenshot`（返回 `1258×702` PNG）→ `browser_tabs` → `app.close()` 干净释放进程树与临时目录。
- **仍待真实联调项**：可见登录窗口跨会话 Cookie 继承、Edge、macOS/Linux、Fake-IP/分流代理环境下的公网解析策略以及真实多模态模型自主浏览。
