# Nowadays

Nowadays 是单用户桌面数字生命应用。每个角色拥有独立身份、记忆、日记和工作空间，更新设定后仍保留已有经历。按产品设计，每个角色与用户共用唯一的直接对话窗口，现场与手机分渠道展示，共享对话上下文和长期记忆。各渠道的实现与验收进度见[当前状态看板](./docs/STATUS.md)。

角色可以从对话与活动中整理经历、追溯原始证据，也可以安排后续行动、使用工具并主动分享。桌面端采用 Electron 与 React，本地 TypeScript 后端提供 HTTP API、SSE 和 CLI。

## 快速开始

在仓库根目录打开 PowerShell，使用 Node.js 24 和 npm。首次安装时，分别为后端、渲染器和桌面壳安装依赖。

```powershell
npm --prefix apps/backend ci
npm --prefix apps/desktop/renderer ci
npm --prefix apps/desktop ci
npm --prefix apps/desktop start
```

桌面启动命令会构建渲染器并启动 Electron，由桌面壳管理本地后端。单独调试后端时，在仓库根目录运行以下命令，服务监听 `127.0.0.1:3210`。模型、MCP、Skill 与 CLI 的配置见[后端使用说明](./apps/backend/README.md)。

```powershell
npm --prefix apps/backend run dev -- --app-root ./.nowadays --port 3210
```

## 开发入口

| 目的 | 入口 |
| --- | --- |
| 修改后端或桌面端 | `apps/backend/` 放置后端代码、样例与测试，`apps/desktop/` 包含桌面壳和 `renderer/`。按[协作指南](./AGENTS.md)选择对应验证命令。 |
| 运行仓库自检 | 根目录执行 `npm run verify:fast` 按改动验证，`npm run verify:gate` 运行完整离线门禁。 |
| 查找产品决定、现行规范或历史证据 | 从[文档导航](./docs/README.md)按主题进入。 |
